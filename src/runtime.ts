import {
  digestOf,
  effectiveInvariants,
  entityFields,
  exact,
  identityFields,
  isIdentifier,
  modelDigest,
  object,
  positive,
  UNSAFE_SUM_CODE,
  validate,
  validText,
} from './model.js';
import type {
  Collection,
  Decision,
  Definition,
  Facts,
  Field,
  Identity,
  Invariants,
  Key,
  Model,
  Need,
  Refusal,
  Row,
  Rule,
  SourceBinding,
  Transition,
} from './model.js';

// The host authenticates the actor, projects readable fields and issues a
// context for one preview. Never deserialize a Grant from an agent request.
type Partner = Readonly<{ via: string; entity_id: number; id: number; revision: string }>;
export type Grant = Identity &
  Readonly<{
    actor: string;
    namespace: string;
    version: number;
    modelDigest: string;
    ruleVersion: string;
    decision: string;
    expiresUs: number;
    references?: readonly Partner[];
  }>;
export type Binding<M extends Model, K extends Key<M>> = Readonly<{ version: string; decide: Rule<M, K> }>;
type RecordKey = Omit<Identity, 'entity_id'> & { readonly entity_id?: number };
export type Evidence = RecordKey & Readonly<{ object: string; via: string | null }>;
export type Trace = Readonly<{
  decision: string;
  modelDigest: string;
  ruleVersion: string;
  evaluatedAtUs: number;
  inputDigest: string;
}>;
type EvaluatedNeed<D> = Definition extends D
  ? Readonly<{ kind: 'need'; code: string; reason: string; missing?: readonly string[]; suppliedBy?: string }>
  : D extends { needs: infer N extends Record<string, Need> }
    ? {
        readonly [C in keyof N & string]: Readonly<{
          kind: 'need';
          code: C;
          reason: string;
          missing: readonly string[];
          suppliedBy: N[C]['suppliedBy'];
        }>;
      }[keyof N & string]
    : Readonly<{ kind: 'need'; code: string; reason: string; missing?: undefined; suppliedBy?: undefined }>;
type EvaluatedDecision<D> = Exclude<Decision<D>, { kind: 'need' }> | EvaluatedNeed<D>;
export type Preview<D> =
  | (EvaluatedDecision<D> &
      Readonly<{
        mode: 'simulation';
        evidence: readonly Evidence[];
        trace: Trace;
        changes?: Readonly<Record<string, number | boolean>>;
      }>)
  | (Refusal &
      Readonly<{
        mode: 'simulation';
        evidence: readonly Evidence[];
        trace: null;
        changes?: undefined;
        missing?: undefined;
        suppliedBy?: undefined;
      }>);
export type SimulationStep<M extends Model, K extends Key<M>> = Readonly<{
  step: number;
  nowUs: number;
  hypothetical: boolean;
  next: Facts<M, K>['subject'] | undefined;
  decision: Preview<M['decisions'][K]>;
}>;
export type Scalar = number | boolean | string | null;
export type FieldDrift = Readonly<{
  field: string;
  predicted: Scalar;
  observed: Scalar;
  delta?: number;
}>;
export type Reconciliation = Readonly<{
  matched: boolean;
  checked: readonly string[];
  drifts: readonly FieldDrift[];
}>;
type Snapshot = RecordKey & Record<string, unknown>;
type Fields = Model['objects'][string];

function failure(
  kind: Refusal['kind'],
  code: string,
): Refusal & { mode: 'simulation'; trace: null; evidence: readonly Evidence[] } {
  return Object.freeze({
    kind,
    code,
    reason: code,
    mode: 'simulation',
    trace: null,
    evidence: Object.freeze([]),
  });
}

function validDate(v: string): boolean {
  return (
    /^\d{4}-\d\d-\d\d$/.test(v) &&
    !v.startsWith('0000') &&
    Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString().slice(0, 10) === v
  );
}
const INSTANT =
  /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/;
function leapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
function daysInMonth(year: number, month: number): number {
  if (month === 2) return leapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}
function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
function civilFromDays(days: number): readonly [number, number, number] {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  return [y + (month <= 2 ? 1 : 0), month, day];
}
const pad = (value: number, width: number) => String(value).padStart(width, '0');
// Reject sub-microsecond input before PostgreSQL has a chance to round it.
// Offsets are explicit, with UTC normalization for comparisons and hashes.
function parseInstant(v: string): { readonly text: string; readonly us: bigint } | undefined {
  const match = INSTANT.exec(v);
  if (!match) return;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = (match[7] ?? '').padEnd(6, '0');
  const fractionUs = Number(fraction);
  const offset = match[8]!;
  let offsetSeconds = 0;
  if (offset !== 'Z') {
    const sign = offset[0] === '+' ? 1 : -1;
    offsetSeconds = sign * (Number(offset.slice(1, 3)) * 3600 + Number(offset.slice(4, 6)) * 60);
  }
  const localSeconds = daysFromCivil(year, month, day) * 86400 + hour * 3600 + minute * 60 + second;
  const utcSeconds = localSeconds - offsetSeconds;
  const utcDays = Math.floor(utcSeconds / 86400);
  const secondsOfDay = utcSeconds - utcDays * 86400;
  const [utcYear, utcMonth, utcDay] = civilFromDays(utcDays);
  if (utcYear < 1 || utcYear > 9999) return;
  const outHour = Math.floor(secondsOfDay / 3600);
  const outMinute = Math.floor((secondsOfDay % 3600) / 60);
  const outSecond = secondsOfDay % 60;
  const text = `${pad(utcYear, 4)}-${pad(utcMonth, 2)}-${pad(utcDay, 2)}T${pad(outHour, 2)}:${pad(outMinute, 2)}:${pad(outSecond, 2)}.${fraction}Z`;
  return { text, us: BigInt(utcSeconds) * 1000000n + BigInt(fractionUs) };
}
function instant(v: string) {
  return parseInstant(v)?.text;
}
export function instantToUs(v: string): number | undefined {
  const parsed = parseInstant(v);
  if (!parsed) return;
  if (parsed.us < BigInt(Number.MIN_SAFE_INTEGER) || parsed.us > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return Number(parsed.us);
}
function scalar(f: Field, v: unknown): unknown {
  if (v === null && f.nullable) return null;
  if ('ref' in f) return positive(v) ? v : undefined;
  switch (f.type) {
    case 'bool':
      return typeof v === 'boolean' ? v : undefined;
    case 'int':
      return Number.isSafeInteger(v) ? (v === 0 ? 0 : v) : undefined;
    case 'text':
      return validText(v) ? v : undefined;
    case 'date':
      return typeof v === 'string' && validDate(v) ? v : undefined;
    case 'instant':
      return typeof v === 'string' ? instant(v) : undefined;
  }
}
function values(fields: Fields, source: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  // A rule must observe the same key order as the canonical declaration,
  // including when callers supply a plain model rather than generated code.
  for (const name of Object.keys(fields).sort()) {
    const value = scalar(fields[name]!, source[name]);
    if (value === undefined) return;
    result[name] = value;
  }
  return Object.freeze(result);
}
function projection(model: Model, d: Definition, type: string): Fields {
  const fields = model.objects[type]!;
  if (!d.select) return fields;
  return Object.fromEntries(d.select[type]!.map((k) => [k, fields[k]!]));
}
function shared(model: Model, type: string) {
  return model.shared?.includes(type) === true;
}
function identity(model: Model, type: string) {
  return shared(model, type) ? identityFields.filter((k) => k !== 'entity_id') : identityFields;
}
function row(model: Model, d: Definition, type: string, source: unknown): Snapshot | undefined {
  const fields = projection(model, d, type);
  if (
    !object(source) ||
    !exact(source, [...identity(model, type), ...Object.keys(fields)]) ||
    !positive(source.tenant_id) ||
    !positive(source.id) ||
    !validText(source.revision) ||
    !source.revision.trim()
  )
    return;
  for (const column of entityFields(model.objects[type]!)) {
    if (Object.hasOwn(fields, column) && !positive(source[column])) return;
  }
  const data = values(fields, source);
  if (!data) return;
  const base = { tenant_id: source.tenant_id, id: source.id, revision: source.revision, ...data };
  if (shared(model, type)) return Object.freeze(base);
  if (positive(source.entity_id)) return Object.freeze({ ...base, entity_id: source.entity_id });
}
// For host adapters before binding SQL parameters. Shape and precision
// only: no ownership, grant, target existence or provenance checks here.
export function normalizeRow<M extends Model, O extends keyof M['objects'] & string>(
  model: M,
  type: O,
  input: unknown,
): Row<M, O> | undefined {
  validate(model);
  if (!Object.hasOwn(model.objects, type)) return;
  return row(model, { on: type }, type, input) as Row<M, O> | undefined;
}
function readPath(source: Record<string, unknown>, path: string): unknown {
  if (Object.hasOwn(source, path)) return source[path];
  if (!path.includes('.')) return undefined;
  let cur: unknown = source;
  for (const part of path.split('.')) {
    if (!object(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}
// Projects an authoritative host record using the model's declared source binding
// into a normalized Praxis row without hand-written field renaming glue.
export function projectBoundRow<M extends Model, O extends keyof M['objects'] & string>(
  model: M,
  objectName: O,
  raw: unknown,
  decisionKey?: Key<M>,
): Row<M, O> | undefined {
  validate(model);
  if (!Object.hasOwn(model.objects, objectName)) throw Error('Unknown object: ' + String(objectName));
  const binding = model.bindings?.[objectName];
  if (!binding) throw Error('No source binding declared for object: ' + String(objectName));
  if (decisionKey !== undefined && !Object.hasOwn(model.decisions, decisionKey))
    throw Error('Unknown decision: ' + String(decisionKey));
  if (!object(raw)) return undefined;
  const asOfVal = readPath(raw, binding.asOf);
  if (
    asOfVal !== undefined &&
    !Number.isSafeInteger(asOfVal) &&
    !(typeof asOfVal === 'string' && instant(asOfVal) !== undefined)
  )
    return undefined;
  const selectedDecision =
    decisionKey !== undefined &&
    model.decisions[decisionKey]?.select &&
    Object.hasOwn(model.decisions[decisionKey]!.select!, objectName)
      ? model.decisions[decisionKey]!
      : ({ on: objectName } as Definition);
  const fields = projection(model, selectedDecision, objectName);
  const candidate: Record<string, unknown> = {
    tenant_id: raw.tenant_id,
    id: raw.id,
    revision: raw.revision,
  };
  if (!shared(model, objectName)) {
    candidate.entity_id = raw.entity_id;
  } else if (Object.hasOwn(raw, 'entity_id') && raw.entity_id !== undefined) {
    return undefined;
  }
  for (const fieldKey of Object.keys(fields)) {
    const sourcePath = binding.fields[fieldKey]!;
    const val = readPath(raw, sourcePath);
    if (val === undefined) return undefined;
    candidate[fieldKey] = val;
  }
  return row(model, selectedDecision, objectName, candidate) as Row<M, O> | undefined;
}
function witness(type: string, record: Snapshot, via: string | null): Evidence {
  const { tenant_id, entity_id, id, revision } = record;
  return Object.freeze({
    object: type,
    via,
    tenant_id,
    ...(entity_id === undefined ? {} : { entity_id }),
    id,
    revision,
  });
}
function permitted(model: Model, key: string, grant: Grant, nowUs: number): boolean {
  if (
    !object(grant) ||
    grant.decision !== key ||
    grant.namespace !== model.namespace ||
    grant.version !== model.version ||
    !positive(grant.entity_id) ||
    !positive(grant.tenant_id) ||
    !positive(grant.id) ||
    !validText(grant.revision) ||
    !grant.revision.trim() ||
    !validText(grant.actor) ||
    !grant.actor.trim() ||
    !validText(grant.ruleVersion) ||
    !grant.ruleVersion.trim() ||
    !Number.isSafeInteger(nowUs) ||
    !positive(grant.expiresUs) ||
    nowUs >= grant.expiresUs
  )
    return false;
  return modelDigest(model) === grant.modelDigest && Object.hasOwn(model.decisions, key);
}

// Returns declared fields of participating types, narrowed by select. It does
// not discover a viewer's permissions or perform field-level authorization.
export function describe<M extends Model, K extends Key<M>>(model: M, key: K, grant: Grant, nowUs: number) {
  if (!permitted(model, key, grant, nowUs)) return undefined;
  const d = model.decisions[key]!;
  const types = new Set([d.on]);
  for (const via of d.via ?? []) {
    const f = model.objects[d.on]![via]!;
    if ('ref' in f) types.add(f.ref);
  }
  for (const spec of Object.values(d.collections ?? {})) {
    types.add(spec.of);
  }
  const identities: Record<string, ReturnType<typeof identity>> = {};
  const objects: Record<string, Fields> = {};
  const positiveIntegers: Record<string, string[]> = {};
  const boundSources: Record<string, SourceBinding> = {};
  for (const t of types) {
    const ids = identity(model, t);
    const fields = projection(model, d, t);
    const scopes = entityFields(model.objects[t]!);
    identities[t] = ids;
    objects[t] = fields;
    positiveIntegers[t] = [
      ...ids.filter((k) => k !== 'revision'),
      ...Object.keys(fields).filter((k) => scopes.has(k) || 'ref' in fields[k]!),
    ];
    const b = model.bindings?.[t];
    if (b) {
      boundSources[t] = {
        source: b.source,
        scope: b.scope,
        asOf: b.asOf,
        fields: Object.fromEntries(Object.keys(fields).map((k) => [k, b.fields[k]!])),
      };
    }
  }
  const invariants = effectiveInvariants(model, d);
  return structuredClone({
    namespace: model.namespace,
    version: model.version,
    decision: key,
    on: d.on,
    via: d.via ?? [],
    ...(d.collections ? { collections: d.collections } : {}),
    identity: identities,
    objects,
    positiveIntegers,
    ...(model.bindings
      ? {
          bindingsDigest: digestOf(model.bindings),
          ...(Object.keys(boundSources).length ? { bindings: boundSources } : {}),
        }
      : {}),
    ...(d.answer ? { answer: d.answer } : {}),
    ...(d.intents ? { intents: d.intents } : {}),
    ...(d.transitions ? { transitions: d.transitions } : {}),
    ...(invariants ? { invariants } : {}),
    ...(d.needs ? { needs: d.needs } : {}),
  });
}

function resolveLinks(
  model: Model,
  d: Definition,
  grant: Grant,
  subject: Snapshot,
  links: Record<string, unknown>,
) {
  const via = d.via ?? [];
  if (!exact(links, via)) return failure('need', 'evidence_set_mismatch');
  const evidence = [witness(d.on, subject, null)];
  const related: Record<string, Snapshot | null> = Object.create(null);
  const key = (type: string, r: Snapshot) => [type, r.entity_id, r.id].join(':');
  const seen = new Map([[key(d.on, subject), subject]]);
  for (const edge of via) {
    const field = model.objects[d.on]![edge]!;
    if (!('ref' in field)) throw Error('Invalid reference');
    const value = links[edge];
    if (subject[edge] === null) {
      if (value !== null) return failure('deny', 'reference_mismatch');
      related[edge] = null;
      continue;
    }
    if (value == null) return failure('need', 'missing_reference');
    const target = row(model, d, field.ref, value);
    if (!target) return failure('deny', 'invalid_reference_shape');
    if (target.tenant_id !== grant.tenant_id || subject[edge] !== target.id)
      return failure('deny', 'reference_mismatch');
    if (target.entity_id !== undefined) {
      const expected = field.entityField ? subject[field.entityField] : grant.entity_id;
      if (target.entity_id !== expected) return failure('deny', 'reference_mismatch');
      if (
        target.entity_id !== grant.entity_id &&
        !(
          Array.isArray(grant.references) &&
          grant.references.some(
            (r: Partner) =>
              r?.via === edge &&
              r.entity_id === target.entity_id &&
              r.id === target.id &&
              r.revision === target.revision,
          )
        )
      )
        return failure('deny', 'reference_not_granted');
    }
    const k = key(field.ref, target);
    const prior = seen.get(k);
    if (prior && Object.keys(prior).some((name) => prior[name] !== target[name]))
      return failure('need', 'conflicting_evidence');
    seen.set(k, target);
    evidence.push(witness(field.ref, target, edge));
    related[edge] = target;
  }
  return { links: Object.freeze(related), evidence, seen };
}

function resolveCollections(
  model: Model,
  d: Definition,
  grant: Grant,
  subject: Snapshot,
  collectionsInput: Record<string, unknown>,
  seen: Map<string, Snapshot>,
  evidence: Evidence[],
) {
  const declared = d.collections!;
  const colKeys = Object.keys(declared).sort();
  if (!exact(collectionsInput, colKeys)) return failure('deny', 'invalid_reference_shape');
  for (const colName of colKeys) {
    const rawCol = collectionsInput[colName];
    if (
      !object(rawCol) ||
      !exact(rawCol, ['complete', 'items']) ||
      typeof rawCol.complete !== 'boolean' ||
      !Array.isArray(rawCol.items)
    )
      return failure('deny', 'invalid_reference_shape');
  }
  const key = (type: string, r: Snapshot) => [type, r.entity_id, r.id].join(':');
  const resolved: Record<string, Collection<Snapshot>> = Object.create(null);
  for (const colName of colKeys) {
    const spec = declared[colName]!;
    const backRef = model.objects[spec.of]![spec.via]!;
    if (!('ref' in backRef)) throw Error('Invalid collection reference');
    const rawCol = collectionsInput[colName] as { complete: boolean; items: unknown[] };
    const items: Snapshot[] = [];
    const seenInCol = new Set<string>();
    for (const rawItem of rawCol.items) {
      const item = row(model, d, spec.of, rawItem);
      if (!item || item[spec.via] !== subject.id) return failure('deny', 'invalid_reference_shape');
      if (item.tenant_id !== grant.tenant_id) return failure('deny', 'reference_mismatch');
      if (subject.entity_id !== undefined) {
        const expectedSubjectEntity = backRef.entityField ? item[backRef.entityField] : item.entity_id;
        if (expectedSubjectEntity !== subject.entity_id) return failure('deny', 'reference_mismatch');
      }
      if (
        item.entity_id !== undefined &&
        item.entity_id !== grant.entity_id &&
        !(
          Array.isArray(grant.references) &&
          grant.references.some(
            (r: Partner) =>
              r?.via === colName &&
              r.entity_id === item.entity_id &&
              r.id === item.id &&
              r.revision === item.revision,
          )
        )
      )
        return failure('deny', 'reference_not_granted');
      const k = key(spec.of, item);
      const prior = seen.get(k);
      if (prior && Object.keys(prior).some((name) => prior[name] !== item[name]))
        return failure('need', 'conflicting_evidence');
      if (seenInCol.has(k)) return failure('deny', 'invalid_reference_shape');
      seen.set(k, item);
      seenInCol.add(k);
      items.push(item);
      evidence.push(witness(spec.of, item, colName));
    }
    resolved[colName] = Object.freeze({
      complete: rawCol.complete,
      items: Object.freeze(items),
    });
  }
  for (const colName of colKeys) {
    if (!resolved[colName]!.complete) return failure('need', 'incomplete_set');
  }
  return { collections: Object.freeze(resolved), evidence: Object.freeze(evidence) };
}

function payload(shape: Fields, v: unknown) {
  if (!object(v) || !exact(v, Object.keys(shape))) return;
  return values(shape, v);
}
// Validate even typed callbacks. JSON fields are data, never dispatch instructions.
function resultOf(d: Definition, r: unknown): Decision<Definition> | undefined {
  if (!object(r) || !validText(r.reason) || !r.reason.trim()) return;
  const { kind, reason } = r;
  if (kind === 'deny' && isIdentifier(r.code) && exact(r, ['kind', 'code', 'reason']))
    return { kind, code: r.code, reason };
  if (kind === 'need' && isIdentifier(r.code) && exact(r, ['kind', 'code', 'reason'])) {
    if (d.needs && !Object.hasOwn(d.needs, r.code)) return;
    return { kind, code: r.code, reason };
  }
  if (kind === 'answer') {
    if (!d.answer && isIdentifier(r.code) && exact(r, ['kind', 'code', 'reason']))
      return { kind, code: r.code, reason };
    if (d.answer && exact(r, ['kind', 'reason', 'value'])) {
      const value = payload(d.answer, r.value);
      if (value) return { kind, reason, value };
    }
  }
  if (
    kind === 'propose' &&
    isIdentifier(r.intent) &&
    d.intents &&
    Object.hasOwn(d.intents, r.intent) &&
    exact(r, ['kind', 'intent', 'params', 'reason'])
  ) {
    const params = payload(d.intents[r.intent]!, r.params);
    // Industrial identifiers may contain colons (D:03). Reject explicit
    // address forms. A host must never route requests from any payload text.
    const address = /^\s*(?:(?:[a-z][a-z0-9+.-]*:)?\/\/|(?:https?|file|data|javascript|mailto|ftp):)/i;
    if (params && !Object.values(params).some((v) => typeof v === 'string' && address.test(v)))
      return { kind, intent: r.intent, params, reason };
  }
}

// Bind a reviewed implementation at the host. No author-supplied code is loaded.
export function preview<M extends Model, K extends Key<M>>(
  model: M,
  key: K,
  grant: Grant,
  nowUs: number,
  input: unknown,
  binding: Binding<NoInfer<M>, NoInfer<K>>,
): Preview<M['decisions'][K]> {
  if (!permitted(model, key, grant, nowUs) || binding.version !== grant.ruleVersion)
    return failure('deny', 'not_authorized');
  const d = model.decisions[key]!;
  const hasCollections = Boolean(d.collections);
  if (
    !object(input) ||
    !exact(input, hasCollections ? ['subject', 'links', 'collections'] : ['subject', 'links']) ||
    !object(input.links) ||
    (hasCollections && !object(input.collections))
  )
    return failure('need', 'invalid_snapshot');
  const subject = row(model, d, d.on, input.subject);
  if (!subject) return failure('deny', 'invalid_subject_shape');
  if (
    subject.tenant_id !== grant.tenant_id ||
    (subject.entity_id !== undefined && subject.entity_id !== grant.entity_id) ||
    subject.id !== grant.id
  )
    return failure('deny', 'subject_mismatch');
  if (subject.revision !== grant.revision) return failure('need', 'stale_revision');
  const linked = resolveLinks(model, d, grant, subject, input.links);
  if ('kind' in linked) return linked;
  let finalEvidence: readonly Evidence[];
  let facts: Record<string, unknown>;
  if (hasCollections) {
    const collected = resolveCollections(
      model,
      d,
      grant,
      subject,
      input.collections as Record<string, unknown>,
      linked.seen,
      linked.evidence,
    );
    if ('kind' in collected) return collected;
    finalEvidence = collected.evidence;
    facts = Object.freeze({ subject, links: linked.links, collections: collected.collections });
  } else {
    finalEvidence = Object.freeze(linked.evidence);
    facts = Object.freeze({ subject, links: linked.links });
  }
  const trace = Object.freeze({
    decision: key,
    modelDigest: grant.modelDigest,
    ruleVersion: binding.version,
    evaluatedAtUs: nowUs,
    inputDigest: digestOf(facts),
  });
  const definition = structuredClone(d);
  const invariants = effectiveInvariants(model, definition);
  let rawDecision: unknown;
  try {
    rawDecision = binding.decide(facts as Facts<M, K>, nowUs);
  } catch (e) {
    if (e instanceof RangeError && (e as RangeError & { code?: string }).code === UNSAFE_SUM_CODE)
      return failure('deny', 'invalid_result');
    throw e;
  }
  const result = resultOf(definition, rawDecision);
  if (!result) return failure('deny', 'invalid_result');
  let needDetails: Readonly<{ missing: readonly string[]; suppliedBy: string }> | undefined;
  if (result.kind === 'need' && definition.needs) {
    const spec = definition.needs[result.code];
    if (!spec) return failure('deny', 'invalid_result');
    needDetails = { missing: Object.freeze([...spec.missing]), suppliedBy: spec.suppliedBy };
  }
  // Derived only from the validated proposal, never from caller-supplied patches.
  let changes: Readonly<Record<string, number | boolean>> | undefined;
  if (result.kind === 'propose') {
    const transition: Readonly<Record<string, Transition>> | undefined = definition.transitions?.[result.intent];
    if (transition) {
      const patch: Record<string, number | boolean> = {};
      for (const [field, spec] of Object.entries(transition)) {
        if (typeof spec === 'string') {
          const value = result.params[spec];
          if (typeof value !== 'number' && typeof value !== 'boolean') return failure('deny', 'invalid_result');
          patch[field] = value;
        } else {
          const param = 'add' in spec ? spec.add : spec.sub;
          const delta = result.params[param];
          const current = subject[field];
          if (typeof delta !== 'number' || typeof current !== 'number') return failure('deny', 'invalid_result');
          const next = 'add' in spec ? current + delta : current - delta;
          if (!Number.isSafeInteger(next)) return failure('deny', 'invalid_result');
          patch[field] = next === 0 ? 0 : next;
        }
      }
      if (!satisfiesInvariants(invariants, subject, patch)) return failure('deny', 'invariant_violated');
      changes = Object.freeze(patch);
    }
  }
  // The closed output validator narrowed the dynamic payload to this declaration.
  return Object.freeze({
    ...result,
    ...(needDetails ?? {}),
    ...(changes ? { changes } : {}),
    mode: 'simulation' as const,
    evidence: finalEvidence,
    trace,
  }) as Preview<M['decisions'][K]>;
}

function satisfiesInvariants(
  invariants: Invariants | undefined,
  before: Snapshot,
  patch: Record<string, number | boolean>,
): boolean {
  if (!invariants) return true;
  const after = (field: string): number => (Object.hasOwn(patch, field) ? patch[field] : before[field]) as number;
  for (const field of invariants.nonNegative ?? []) {
    if (after(field) < 0) return false;
  }
  for (const group of invariants.conserve ?? []) {
    let beforeSum = 0n;
    let afterSum = 0n;
    for (const field of group) {
      beforeSum += BigInt(before[field] as number);
      afterSum += BigInt(after(field));
    }
    if (beforeSum !== afterSum) return false;
  }
  for (const [field, bound] of Object.entries(invariants.bounds ?? {})) {
    const value = after(field);
    if ((bound.min !== undefined && value < bound.min) || (bound.max !== undefined && value > bound.max))
      return false;
  }
  return true;
}

export function simulate<M extends Model, K extends Key<M>>(
  model: M,
  key: K,
  grant: Grant,
  clocksUs: readonly number[],
  input: unknown,
  binding: Binding<NoInfer<M>, NoInfer<K>>,
): readonly SimulationStep<M, K>[] {
  validate(model);
  if (!Array.isArray(clocksUs)) throw Error('Expected an array of evaluation timestamps');
  const d = Object.hasOwn(model.decisions, key) ? model.decisions[key] : undefined;
  let currentSubject: Snapshot | undefined =
    d && object(input) && Object.hasOwn(model.objects, d.on) ? row(model, d, d.on, input.subject) : undefined;
  let currentInput: unknown = input;
  const steps: SimulationStep<M, K>[] = [];
  for (const [i, nowUs] of clocksUs.entries()) {
    const decision = preview(model, key, grant, nowUs, currentInput, binding);
    if (decision.kind === 'propose' && decision.changes && currentSubject && object(input)) {
      currentSubject = Object.freeze({ ...currentSubject, ...decision.changes });
      currentInput =
        'collections' in input
          ? { subject: currentSubject, links: input.links, collections: input.collections }
          : { subject: currentSubject, links: input.links };
    }
    steps.push(
      Object.freeze({
        step: i,
        nowUs,
        hypothetical: i > 0,
        next: currentSubject as Facts<M, K>['subject'] | undefined,
        decision,
      }),
    );
    if (decision.kind !== 'propose') break;
  }
  return Object.freeze(steps);
}

// Compare a predicted post-state against an authoritative observed post-state.
export function reconcile<M extends Model, O extends keyof M['objects'] & string>(
  model: M,
  objectName: O,
  predicted: Readonly<Record<string, unknown>>,
  observed: Readonly<Record<string, unknown>>,
  fields?: readonly (keyof M['objects'][O] & string)[],
): Reconciliation {
  validate(model);
  if (!Object.hasOwn(model.objects, objectName)) throw Error('Unknown object: ' + String(objectName));
  if (!object(predicted) || !object(observed)) throw Error('Expected predicted and observed records');
  const declared = model.objects[objectName]!;
  let checked: string[];
  if (fields === undefined) {
    checked = Object.keys(declared).sort();
  } else {
    if (
      !Array.isArray(fields) ||
      new Set(fields).size !== fields.length ||
      fields.some((k) => typeof k !== 'string' || !Object.hasOwn(declared, k))
    )
      throw Error('Invalid reconciliation fields');
    checked = [...fields];
  }
  const scopes = entityFields(declared);
  const drifts: FieldDrift[] = [];
  for (const field of checked) {
    const def = declared[field]!;
    if (!Object.hasOwn(predicted, field) || !Object.hasOwn(observed, field))
      throw Error('Missing field in reconciliation record: ' + field);
    const p = scalar(def, predicted[field]) as Scalar | undefined;
    const o = scalar(def, observed[field]) as Scalar | undefined;
    if (p === undefined || o === undefined || (scopes.has(field) && (!positive(p) || !positive(o))))
      throw Error('Invalid field value in reconciliation record: ' + field);
    if (p !== o) {
      let delta: number | undefined;
      if ('type' in def && def.type === 'int' && typeof p === 'number' && typeof o === 'number') {
        const diff = BigInt(o) - BigInt(p);
        if (diff >= BigInt(Number.MIN_SAFE_INTEGER) && diff <= BigInt(Number.MAX_SAFE_INTEGER)) {
          const n = Number(diff);
          delta = n === 0 ? 0 : n;
        }
      }
      drifts.push(
        Object.freeze({
          field,
          predicted: p,
          observed: o,
          ...(delta !== undefined ? { delta } : {}),
        }),
      );
    }
  }
  return Object.freeze({
    matched: drifts.length === 0,
    checked: Object.freeze(checked),
    drifts: Object.freeze(drifts),
  });
}
