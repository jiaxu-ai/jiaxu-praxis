import { exact, identityFields, object, positive, validate } from './model.js';
import type { Facts, Field, Identity, Key, Model, Rule } from './model.js';

// Resolved by the host, not by the model or the caller's JSON. This describes
// a single scoped preview. It is not a bearer token or authority to write.
export type Grant = Identity &
  Readonly<{
    actor: string;
    namespace: string;
    version: number;
    decision: string;
    expiresMs: number;
  }>;
type Result =
  | { readonly kind: 'need' | 'deny' | 'answer'; readonly reason: string }
  | { readonly kind: 'propose'; readonly intent: string; readonly reason: string };
// Every witness records both its composite identity and the path used to
// obtain it. Two fields can refer to the same object in different roles.
export type Evidence = Identity & Readonly<{ object: string; via: string | null }>;
export type Preview = Result & {
  readonly evidence: readonly Evidence[];
};
const refuse = (kind: 'need' | 'deny', reason: string): Preview =>
  Object.freeze({ kind, reason, evidence: Object.freeze([]) });

function validField(f: Field, v: unknown) {
  if ('ref' in f) return positive(v);
  if (v === null) return f.nullable === true;
  switch (f.type) {
    case 'bool':
      return typeof v === 'boolean';
    case 'int':
      return typeof v === 'number' && Number.isSafeInteger(v);
    case 'text':
      return typeof v === 'string';
    case 'date':
      return typeof v === 'string' && validDate(v);
    case 'instant':
      return (
        typeof v === 'string' &&
        /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(v) &&
        validDate(v.slice(0, 10)) &&
        Number.isFinite(Date.parse(v))
      );
  }
}

function validDate(v: string) {
  return (
    /^[0-9]{4}-\d\d-\d\d$/.test(v) &&
    !v.startsWith('0000') &&
    Number.isFinite(Date.parse(v)) &&
    new Date(v).toISOString().slice(0, 10) === v
  );
}

function row(
  value: unknown,
  fields: Model['objects'][string],
  grant: Grant,
): value is Identity & Record<string, unknown> {
  return (
    object(value) &&
    exact(value, [...identityFields, ...Object.keys(fields)]) &&
    value.tenant_id === grant.tenant_id &&
    value.entity_id === grant.entity_id &&
    positive(value.id) &&
    typeof value.revision === 'string' &&
    !!value.revision.trim() &&
    Object.entries(fields).every(([key, f]) => validField(f, value[key]))
  );
}
function witness(type: string, value: Identity, via: string | null): Evidence {
  const { tenant_id, entity_id, id, revision } = value;
  return Object.freeze({ object: type, via, tenant_id, entity_id, id, revision });
}

function permitted(model: Model, key: string, grant: Grant, nowMs: number): boolean {
  validate(model);
  if (
    !object(grant) ||
    !Object.hasOwn(model.decisions, key) ||
    grant.decision !== key ||
    grant.namespace !== model.namespace ||
    grant.version !== model.version ||
    !positive(grant.entity_id) ||
    !positive(grant.tenant_id) ||
    !positive(grant.id) ||
    typeof grant.revision !== 'string' ||
    !grant.revision.trim() ||
    typeof grant.actor !== 'string' ||
    !grant.actor.trim() ||
    !Number.isSafeInteger(nowMs) ||
    !Number.isFinite(new Date(nowMs).getTime()) ||
    !positive(grant.expiresMs) ||
    nowMs >= grant.expiresMs
  )
    return false;
  return true;
}

// Public description for one bound decision. It contains no record values,
// implementation functions, routes or lists of unrelated objects.
export function describe<M extends Model, K extends Key<M>>(model: M, key: K, grant: Grant, nowMs: number) {
  if (!permitted(model, key, grant, nowMs)) return undefined;
  const decision = model.decisions[key]!;
  const fields = model.objects[decision.on]!;
  const objects = new Set([decision.on]);
  for (const via of decision.via ?? []) {
    const type = fields[via]!;
    if ('ref' in type) objects.add(type.ref);
  }
  return structuredClone({
    namespace: model.namespace,
    version: model.version,
    decision: key,
    on: decision.on,
    via: decision.via ?? [],
    identity: identityFields,
    objects: Object.fromEntries([...objects].map((o) => [o, model.objects[o]])),
    ...(decision.intent ? { intent: decision.intent } : {}),
  });
}

// Only reviewed, host-owned functions run here. Pass JSON data and an explicit
// clock. A rule receives frozen copies, no database or transport capabilities.
export function preview<M extends Model, K extends Key<M>>(
  model: M,
  key: K,
  grant: Grant,
  nowMs: number,
  input: unknown,
  decide: Rule<M, K>,
): Preview {
  if (!permitted(model, key, grant, nowMs)) return refuse('deny', 'not_authorized');
  const d = model.decisions[key]!;
  if (!object(input) || !exact(input, ['subject', 'links']) || !object(input.links))
    return refuse('need', 'invalid_snapshot');
  const { subject, links } = input;
  const fields = model.objects[d.on]!;
  if (!row(subject, fields, grant) || subject.id !== grant.id) return refuse('deny', 'subject_mismatch');
  if (subject.revision !== grant.revision) return refuse('need', 'stale_revision');
  const edges = d.via ?? [];
  if (!exact(links, edges)) return refuse('need', 'evidence_set_mismatch');
  const evidence = [witness(d.on, subject, null)];
  // row() enforces the same scope and a closed, flat set of primitive fields.
  // Within that scope (object, id) must denote one consistent snapshot.
  const seen = new Map<string, Record<string, unknown>>([[d.on + ':' + subject.id, subject]]);
  const related: Record<string, unknown> = Object.create(null);
  for (const edge of edges) {
    const field = fields[edge]!;
    const target = links[edge];
    if (target == null) return refuse('need', 'missing_reference');
    if (!('ref' in field) || !row(target, model.objects[field.ref]!, grant) || subject[edge] !== target.id)
      return refuse('deny', 'reference_mismatch');
    const identity = field.ref + ':' + target.id;
    const prior = seen.get(identity);
    if (prior && Object.keys(prior).some((k) => prior[k] !== target[k]))
      return refuse('need', 'conflicting_evidence');
    seen.set(identity, target);
    evidence.push(witness(field.ref, target, edge));
    related[edge] = Object.freeze({ ...target });
  }
  const facts = Object.freeze({ subject: Object.freeze({ ...subject }), links: Object.freeze(related) });
  const allowedIntent = d.intent;
  const result: unknown = decide(facts as Facts<M, K>, nowMs);
  if (!object(result) || typeof result.reason !== 'string' || !result.reason.trim())
    return refuse('deny', 'invalid_result');
  const { kind, reason } = result;
  if (
    kind === 'propose' &&
    allowedIntent &&
    allowedIntent === result.intent &&
    exact(result, ['kind', 'intent', 'reason'])
  )
    return Object.freeze({ kind, intent: allowedIntent, reason, evidence: Object.freeze(evidence) });
  if ((kind === 'need' || kind === 'deny' || kind === 'answer') && exact(result, ['kind', 'reason']))
    return Object.freeze({ kind, reason, evidence: Object.freeze(evidence) });
  return refuse('deny', 'invalid_result');
}
