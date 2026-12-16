import {
  digestOf,
  entityFields,
  exact,
  identityFields,
  isIdentifier,
  modelDigest,
  object,
  positive,
  validate,
} from './model.js';
import type {
  Decision,
  Definition,
  Facts,
  Field,
  Identity,
  Key,
  Model,
  Refusal,
  Row,
  Rule,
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
    expiresMs: number;
    references?: readonly Partner[];
  }>;
export type Binding<M extends Model, K extends Key<M>> = Readonly<{ version: string; decide: Rule<M, K> }>;
type RecordKey = Omit<Identity, 'entity_id'> & { readonly entity_id?: number };
export type Evidence = RecordKey & Readonly<{ object: string; via: string | null }>;
export type Trace = Readonly<{
  decision: string;
  modelDigest: string;
  ruleVersion: string;
  evaluatedAtMs: number;
  inputDigest: string;
}>;
export type Preview<D> = Decision<D> &
  Readonly<{
    mode: 'simulation';
    evidence: readonly Evidence[];
    trace: Trace | null;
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
function validText(v: unknown): v is string {
  return typeof v === 'string' && !/[\uD800-\uDFFF]/u.test(v) && !v.includes('\0');
}
// Reject sub-millisecond input before PostgreSQL has a chance to round it.
// Offsets are explicit, with UTC normalization for comparisons and hashes.
function instant(v: string) {
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(
      v,
    ) ||
    !validDate(v.slice(0, 10))
  )
    return;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return;
  const utc = new Date(ms).toISOString();
  if (validDate(utc.slice(0, 10))) return utc;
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
  const selected = d.select?.[type];
  return selected ? Object.fromEntries(selected.map((k) => [k, fields[k]!])) : fields;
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
function permitted(model: Model, key: string, grant: Grant, nowMs: number): boolean {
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
    !Number.isSafeInteger(nowMs) ||
    !Number.isFinite(new Date(nowMs).getTime()) ||
    !positive(grant.expiresMs) ||
    nowMs >= grant.expiresMs
  )
    return false;
  return modelDigest(model) === grant.modelDigest && Object.hasOwn(model.decisions, key);
}

// Returns declared fields of participating types, narrowed by select. It does
// not discover a viewer's permissions or perform field-level authorization.
export function describe<M extends Model, K extends Key<M>>(model: M, key: K, grant: Grant, nowMs: number) {
  if (!permitted(model, key, grant, nowMs)) return undefined;
  const d = model.decisions[key]!;
  const types = new Set([d.on]);
  for (const via of d.via ?? []) {
    const f = model.objects[d.on]![via]!;
    if ('ref' in f) types.add(f.ref);
  }
  return structuredClone({
    namespace: model.namespace,
    version: model.version,
    decision: key,
    on: d.on,
    via: d.via ?? [],
    identity: Object.fromEntries([...types].map((t) => [t, identity(model, t)])),
    objects: Object.fromEntries([...types].map((t) => [t, projection(model, d, t)])),
    ...(d.answer ? { answer: d.answer } : {}),
    ...(d.intents ? { intents: d.intents } : {}),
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
  return { links: Object.freeze(related), evidence: Object.freeze(evidence) };
}

function payload(shape: Fields, v: unknown) {
  if (!object(v) || !exact(v, Object.keys(shape))) return;
  return values(shape, v);
}
// Validate even typed callbacks. JSON fields are data, never dispatch instructions.
function resultOf(d: Definition, r: unknown): Decision<Definition> | undefined {
  if (!object(r) || !validText(r.reason) || !r.reason.trim()) return;
  const { kind, reason } = r;
  if ((kind === 'deny' || kind === 'need') && isIdentifier(r.code) && exact(r, ['kind', 'code', 'reason']))
    return { kind, code: r.code, reason };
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
  nowMs: number,
  input: unknown,
  binding: Binding<M, K>,
): Preview<M['decisions'][K]> {
  if (!permitted(model, key, grant, nowMs) || binding.version !== grant.ruleVersion)
    return failure('deny', 'not_authorized');
  const d = model.decisions[key]!;
  if (!object(input) || !exact(input, ['subject', 'links']) || !object(input.links))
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
  const facts = Object.freeze({ subject, links: linked.links });
  const trace = Object.freeze({
    decision: key,
    modelDigest: grant.modelDigest,
    ruleVersion: binding.version,
    evaluatedAtMs: nowMs,
    inputDigest: digestOf(facts),
  });
  const result = resultOf(structuredClone(d), binding.decide(facts as Facts<M, K>, nowMs));
  if (!result) return failure('deny', 'invalid_result');
  // The closed output validator narrowed the dynamic payload to this declaration.
  return Object.freeze({
    ...result,
    mode: 'simulation' as const,
    evidence: linked.evidence,
    trace,
  }) as Preview<M['decisions'][K]>;
}
