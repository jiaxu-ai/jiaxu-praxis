import { createHash } from 'node:crypto';

export type Primitive = Readonly<{
  type: 'text' | 'int' | 'bool' | 'date' | 'instant';
  nullable?: true;
}>;
export type Field = Primitive | Readonly<{ ref: string; nullable?: true; entityField?: string }>;
type Shape = Readonly<Record<string, Primitive>>;
export type Definition = Readonly<{
  on: string;
  via?: readonly string[];
  select?: Readonly<Record<string, readonly string[]>>;
  answer?: Shape;
  intents?: Readonly<Record<string, Shape>>;
  // Per intent: a projected subject field receives a validated parameter.
  transitions?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}>;
export type Model = Readonly<{
  namespace: string;
  version: number;
  shared?: readonly string[];
  objects: Readonly<Record<string, Readonly<Record<string, Field>>>>;
  decisions: Readonly<Record<string, Definition>>;
}>;

export type Scope = Readonly<{ tenant_id: number; entity_id: number }>;
export type Identity = Scope & Readonly<{ id: number; revision: string }>;
type Nullable<F> = F extends { nullable: true } ? null : never;
type Value<F> = F extends { ref: string } | { type: 'int' }
  ? number
  : F extends { type: 'bool' }
    ? boolean
    : string;
type Values<F> = string extends keyof F
  ? Readonly<Record<string, unknown>>
  : { readonly [K in keyof F]: Value<F[K]> | Nullable<F[K]> };
type Shared<M> = M extends { shared: readonly (infer S)[] } ? S : never;
// A model loaded at runtime has lost literal field and scope information.
export type Row<M extends Model, O extends keyof M['objects']> = string extends keyof M['objects']
  ? Readonly<Record<string, unknown>> & Omit<Identity, 'entity_id'> & { readonly entity_id?: number }
  : (O extends Shared<M> ? Omit<Identity, 'entity_id'> : Identity) & Values<M['objects'][O]>;

export type Key<M extends Model> = keyof M['decisions'] & string;
type Target<M extends Model, K extends Key<M>> = M['decisions'][K]['on'] & keyof M['objects'];
type Via<D> = D extends { via: readonly (infer K extends string)[] } ? K : never;
type Ref<F> = F extends { ref: infer R extends string } ? R : never;
type View<M extends Model, K extends Key<M>, O extends keyof M['objects']> = M['decisions'][K] extends {
  select: infer S;
}
  ? O extends keyof S
    ? Pick<
        Row<M, O>,
        Extract<keyof Row<M, O>, keyof Identity | (S[O] extends readonly (infer F)[] ? F : never)>
      >
    : never
  : Row<M, O>;
type Link<M extends Model, K extends Key<M>, P extends string> = M['objects'][Target<M, K>][P &
  keyof M['objects'][Target<M, K>]];
// Keep the subject and its links together when the host has not yet narrowed a decision key.
export type Facts<M extends Model, K extends Key<M>> =
  K extends Key<M>
    ? Readonly<{
        subject: View<M, K, Target<M, K>>;
        links: {
          readonly [P in Via<M['decisions'][K]>]:
            | View<M, K, Ref<Link<M, K, P>> & keyof M['objects']>
            | Nullable<Link<M, K, P>>;
        };
      }>
    : never;

type Proposal<I> = {
  [P in keyof I & string]: Readonly<{ kind: 'propose'; intent: P; params: Values<I[P]>; reason: string }>;
}[keyof I & string];

export type Refusal = Readonly<{ kind: 'need' | 'deny'; code: string; reason: string }>;
type DeclaredDecision<D> =
  | Refusal
  | (Readonly<{ kind: 'answer'; reason: string }> &
      (D extends { answer: infer A } ? { readonly value: Values<A> } : { readonly code: string }))
  | (D extends { intents: infer I } ? Proposal<I> : never);
export type Decision<D> = Definition extends D
  ? DeclaredDecision<{} | { answer: Shape } | { intents: Record<string, Shape> }>
  : DeclaredDecision<D>;
export type Rule<M extends Model, K extends Key<M>> = (
  facts: Facts<M, K>,
  nowUs: number,
) => Decision<M['decisions'][K]>;

// Scope columns retain their identity constraints even if the projection
// omits the reference that established those constraints.
export function entityFields(fields: Model['objects'][string]): ReadonlySet<string> {
  return new Set(Object.values(fields).flatMap((f) => ('ref' in f && f.entityField ? [f.entityField] : [])));
}

export function object(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}
export function positive(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
export function exact(o: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}
export const identityFields = Object.freeze(['tenant_id', 'entity_id', 'id', 'revision'] as const);
export function isIdentifier(s: unknown): s is string {
  return typeof s === 'string' && /^[a-z][a-z0-9_]*$/.test(s) && !['constructor', 'prototype'].includes(s);
}
function identifier(s: unknown): asserts s is string {
  if (!isIdentifier(s)) throw Error('Invalid or reserved identifier: ' + String(s));
}
function subset(o: Record<string, unknown>, keys: string[]) {
  return Object.keys(o).every((k) => keys.includes(k));
}
function field(f: unknown): f is Field {
  if (!object(f) || ('nullable' in f && f.nullable !== true)) return false;
  if ('ref' in f)
    return (
      subset(f, ['ref', 'entityField', 'nullable']) &&
      isIdentifier(f.ref) &&
      (!('entityField' in f) || isIdentifier(f.entityField))
    );
  return (
    subset(f, ['type', 'nullable']) &&
    typeof f.type === 'string' &&
    ['text', 'int', 'bool', 'date', 'instant'].includes(f.type)
  );
}
function shape(value: unknown) {
  if (!object(value)) throw Error('Expected flat fields');
  for (const [key, f] of Object.entries(value)) {
    identifier(key);
    if (!field(f) || 'ref' in f) throw Error('Invalid output field: ' + key);
  }
}
function names(input: unknown): asserts input is string[] {
  if (!Array.isArray(input) || !input.every(isIdentifier) || new Set(input).size !== input.length)
    throw Error('Expected unique identifiers');
}
function checkDecision(d: unknown, objects: Record<string, unknown>) {
  if (
    !object(d) ||
    !subset(d, ['on', 'via', 'select', 'answer', 'intents', 'transitions']) ||
    !isIdentifier(d.on)
  )
    throw Error('Invalid decision');
  const fields = objects[d.on];
  if (!object(fields)) throw Error('Unknown subject');
  const visible = new Set([d.on]);
  const required = new Set<string>();
  if ('via' in d) {
    names(d.via);
    for (const edge of d.via) {
      const f = fields[edge];
      if (!field(f) || !('ref' in f)) throw Error('Expected reference: ' + d.on + '.' + edge);
      visible.add(f.ref);
      required.add(edge);
      if (f.entityField) required.add(f.entityField);
    }
  }
  if ('select' in d) {
    if (!object(d.select) || !exact(d.select, [...visible]))
      throw Error('Invalid projection: select must name every participating type');
    for (const [type, keys] of Object.entries(d.select)) {
      names(keys);
      const all = objects[type];
      if (
        !object(all) ||
        keys.some((k) => !Object.hasOwn(all, k)) ||
        (type === d.on && [...required].some((k) => !keys.includes(k)))
      )
        throw Error('Invalid projection: ' + type);
      for (const k of keys) {
        const f = all[k];
        if (field(f) && 'ref' in f && f.entityField && !keys.includes(f.entityField))
          throw Error('Projected reference missing its entity field: ' + k);
      }
    }
  }
  if ('answer' in d) {
    shape(d.answer);
    if (!object(d.answer) || !Object.keys(d.answer).length) throw Error('Empty answer shape');
  }
  if ('intents' in d) {
    if (!object(d.intents) || !Object.keys(d.intents).length) throw Error('Expected named intents');
    for (const [name, params] of Object.entries(d.intents)) {
      identifier(name);
      shape(params);
    }
  }
  if ('transitions' in d) {
    if (!object(d.transitions) || !Object.keys(d.transitions).length || !object(d.intents))
      throw Error('Expected transitions on declared intents');
    const scope = entityFields(fields as Model['objects'][string]);
    const projection = object(d.select) ? d.select[d.on] : undefined;
    for (const [intent, changes] of Object.entries(d.transitions)) {
      const params = Object.hasOwn(d.intents, intent) ? d.intents[intent] : undefined;
      if (!object(params) || !object(changes) || !Object.keys(changes).length)
        throw Error('Unknown or empty transition: ' + intent);
      for (const [target, key] of Object.entries(changes)) {
        const f = Object.hasOwn(fields, target) ? fields[target] : undefined;
        const v = isIdentifier(key) && Object.hasOwn(params, key) ? params[key] : undefined;
        if (
          !field(f) ||
          !field(v) ||
          'ref' in f ||
          'ref' in v ||
          f.type !== v.type ||
          f.nullable ||
          v.nullable ||
          scope.has(target) ||
          !['int', 'bool'].includes(f.type) ||
          (Array.isArray(projection) && !projection.includes(target))
        )
          throw Error('Invalid transition field: ' + target);
      }
    }
  }
}

export function validate(value: unknown): asserts value is Model {
  if (
    !object(value) ||
    !subset(value, ['namespace', 'version', 'objects', 'decisions', 'shared']) ||
    !object(value.objects) ||
    !object(value.decisions) ||
    !Object.keys(value.objects).length
  )
    throw Error('Expected a versioned model, objects and decisions');
  if (!positive(value.version)) throw Error('Model version must be a positive safe integer');
  identifier(value.namespace);
  const shared = 'shared' in value ? value.shared : [];
  names(shared);
  for (const name of shared)
    if (!Object.hasOwn(value.objects, name)) throw Error('Unknown shared type: ' + name);
  for (const [type, fields] of Object.entries(value.objects)) {
    identifier(type);
    if (!object(fields)) throw Error('Invalid object: ' + type);
    for (const [key, f] of Object.entries(fields)) {
      identifier(key);
      if (identityFields.some((x) => x === key) || !field(f))
        throw Error('Invalid field: ' + type + '.' + key);
      if (!('ref' in f)) continue;
      if (!Object.hasOwn(value.objects, f.ref)) throw Error('Unknown reference: ' + type + '.' + key);
      if (shared.includes(type) && !shared.includes(f.ref))
        throw Error('Shared object cannot depend on entity data');
      if (f.entityField) {
        const target = fields[f.entityField];
        if (shared.includes(f.ref) || !object(target) || !exact(target, ['type']) || target.type !== 'int')
          throw Error('Expected a required entity field for ' + key);
      }
    }
  }
  for (const [name, d] of Object.entries(value.decisions)) {
    identifier(name);
    checkDecision(d, value.objects);
  }
}

export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (object(v))
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical(v[k])]),
    );
  return v;
}
export function digestOf(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}
export function modelDigest(model: Model): string {
  validate(model);
  return digestOf(model);
}
