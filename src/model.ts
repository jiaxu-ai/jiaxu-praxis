import { createHash } from 'node:crypto';

export type Primitive = Readonly<{
  type: 'text' | 'int' | 'bool' | 'date' | 'instant';
  nullable?: true;
}>;
export type Field = Primitive | Readonly<{ ref: string; nullable?: true; entityField?: string }>;
type Shape = Readonly<Record<string, Primitive>>;
export type Transition = string | Readonly<{ add: string }> | Readonly<{ sub: string }>;
export type Bound = Readonly<{
  min?: number;
  max?: number;
}>;
export type Invariants = Readonly<{
  nonNegative?: readonly string[];
  conserve?: readonly (readonly string[])[];
  bounds?: Readonly<Record<string, Bound>>;
}>;
export type Need = Readonly<{
  missing: readonly string[];
  suppliedBy: string;
}>;
export type CollectionSpec = Readonly<{
  of: string;
  via: string;
}>;
export type Collection<T> = Readonly<{
  complete: boolean;
  items: readonly T[];
}>;
export type SourceBinding = Readonly<{
  source: string;
  scope: 'entity' | 'tenant';
  asOf: string;
  fields: Readonly<Record<string, string>>;
}>;
export type Definition = Readonly<{
  on: string;
  via?: readonly string[];
  collections?: Readonly<Record<string, CollectionSpec>>;
  select?: Readonly<Record<string, readonly string[]>>;
  answer?: Shape;
  intents?: Readonly<Record<string, Shape>>;
  // Per intent: a projected subject field receives a validated parameter or delta.
  transitions?: Readonly<Record<string, Readonly<Record<string, Transition>>>>;
  invariants?: Invariants;
  needs?: Readonly<Record<string, Need>>;
}>;
export type Model = Readonly<{
  namespace: string;
  version: number;
  shared?: readonly string[];
  objects: Readonly<Record<string, Readonly<Record<string, Field>>>>;
  bindings?: Readonly<Record<string, SourceBinding>>;
  invariants?: Readonly<Record<string, Invariants>>;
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
type CollectionsFact<M extends Model, K extends Key<M>> = Definition extends M['decisions'][K]
  ? {
      readonly collections?: Readonly<
        Record<string, Collection<View<M, K, keyof M['objects']>>>
      >;
    }
  : M['decisions'][K] extends {
        collections: infer C extends Readonly<Record<string, CollectionSpec>>;
      }
    ? {
        readonly collections: {
          readonly [P in keyof C]: Collection<View<M, K, C[P]['of'] & keyof M['objects']>>;
        };
      }
    : {};
// Keep the subject and its links together when the host has not yet narrowed a decision key.
export type Facts<M extends Model, K extends Key<M>> =
  K extends Key<M>
    ? Readonly<
        {
          subject: View<M, K, Target<M, K>>;
          links: {
            readonly [P in Via<M['decisions'][K]>]:
              | View<M, K, Ref<Link<M, K, P>> & keyof M['objects']>
              | Nullable<Link<M, K, P>>;
          };
        } & CollectionsFact<M, K>
      >
    : never;

type Proposal<I> = {
  [P in keyof I & string]: Readonly<{ kind: 'propose'; intent: P; params: Values<I[P]>; reason: string }>;
}[keyof I & string];

export type Refusal = Readonly<{ kind: 'need' | 'deny'; code: string; reason: string }>;
type NeedCode<D> = D extends { needs: infer N } ? keyof N & string : string;
type DeclaredDecision<D> =
  | Readonly<{ kind: 'deny'; code: string; reason: string }>
  | Readonly<{ kind: 'need'; code: NeedCode<D>; reason: string }>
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

type IntField<T> = string extends keyof T
  ? string
  : { [K in keyof T & string]: [T[K]] extends [number] ? K : never }[keyof T & string];

export const UNSAFE_SUM_CODE = 'praxis_unsafe_sum';

export function count(collection: Readonly<{ items: readonly unknown[] }>): number {
  return collection.items.length;
}

export function sum<T extends Readonly<Record<string, unknown>>>(
  collection: Readonly<{ items: readonly T[] }>,
  field: IntField<T>,
): number {
  let total = 0;
  for (const item of collection.items) {
    total = total + (item[field] as number);
    if (!Number.isSafeInteger(total)) {
      const err = new RangeError('Collection sum exceeded IEEE 754 safe integer range');
      (err as RangeError & { code?: string }).code = UNSAFE_SUM_CODE;
      throw err;
    }
  }
  return total === 0 ? 0 : total;
}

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
export function validText(v: unknown): v is string {
  return typeof v === 'string' && !/[\uD800-\uDFFF]/u.test(v) && !v.includes('\0');
}
export function isIdentifier(s: unknown): s is string {
  return typeof s === 'string' && /^[a-z][a-z0-9_]*$/.test(s) && !['constructor', 'prototype'].includes(s);
}
export function isDottedPath(s: unknown): s is string {
  return typeof s === 'string' && s.split('.').every(isIdentifier);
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
function checkInvariants(inv: unknown, fields: Record<string, unknown>, projection?: unknown) {
  if (!object(inv) || !subset(inv, ['nonNegative', 'conserve', 'bounds']) || !Object.keys(inv).length)
    throw Error('Invalid invariants');
  const checkField = (k: string) => {
    const f = Object.hasOwn(fields, k) ? fields[k] : undefined;
    if (
      !field(f) ||
      'ref' in f ||
      f.type !== 'int' ||
      f.nullable ||
      (Array.isArray(projection) && !projection.includes(k))
    )
      throw Error('Invalid invariant field: ' + k);
  };
  if ('nonNegative' in inv) {
    names(inv.nonNegative);
    if (!inv.nonNegative.length) throw Error('Expected nonNegative fields');
    for (const k of inv.nonNegative) checkField(k);
  }
  if ('conserve' in inv) {
    if (!Array.isArray(inv.conserve) || !inv.conserve.length) throw Error('Expected conserve field groups');
    for (const group of inv.conserve) {
      names(group);
      if (group.length < 2) throw Error('Conserve invariant requires at least two fields');
      for (const k of group) checkField(k);
    }
  }
  if ('bounds' in inv) {
    if (!object(inv.bounds) || !Object.keys(inv.bounds).length) throw Error('Expected field bounds');
    for (const [k, b] of Object.entries(inv.bounds)) {
      identifier(k);
      checkField(k);
      if (!object(b) || !subset(b, ['min', 'max']) || (!('min' in b) && !('max' in b)))
        throw Error('Invalid bound for field: ' + k);
      if ('min' in b && !Number.isSafeInteger(b.min)) throw Error('Invalid min bound for field: ' + k);
      if ('max' in b && !Number.isSafeInteger(b.max)) throw Error('Invalid max bound for field: ' + k);
      if ('min' in b && 'max' in b && (b.min as number) > (b.max as number))
        throw Error('Incompatible bounds for field: ' + k);
    }
  }
}
function mergeBounds(
  a?: Readonly<Record<string, Bound>>,
  b?: Readonly<Record<string, Bound>>,
): Readonly<Record<string, Bound>> | undefined {
  if (!a && !b) return undefined;
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  if (!keys.length) return undefined;
  const merged: Record<string, Bound> = {};
  for (const k of keys) {
    const ba = a?.[k];
    const bb = b?.[k];
    const min =
      ba?.min !== undefined && bb?.min !== undefined ? Math.max(ba.min, bb.min) : (ba?.min ?? bb?.min);
    const max =
      ba?.max !== undefined && bb?.max !== undefined ? Math.min(ba.max, bb.max) : (ba?.max ?? bb?.max);
    if (min !== undefined && max !== undefined && min > max)
      throw Error('Incompatible bounds for field: ' + k);
    merged[k] = {
      ...(min !== undefined ? { min: min === 0 ? 0 : min } : {}),
      ...(max !== undefined ? { max: max === 0 ? 0 : max } : {}),
    };
  }
  return merged;
}
export function effectiveInvariants(model: Model, d: Definition): Invariants | undefined {
  const obj = model.invariants?.[d.on];
  const dec = d.invariants;
  if (!obj && !dec) return undefined;
  const nonNegative = [...new Set([...(obj?.nonNegative ?? []), ...(dec?.nonNegative ?? [])])];
  const conserve = [...(obj?.conserve ?? []), ...(dec?.conserve ?? [])];
  const bounds = mergeBounds(obj?.bounds, dec?.bounds);
  if (!nonNegative.length && !conserve.length && !bounds) return undefined;
  return {
    ...(nonNegative.length ? { nonNegative } : {}),
    ...(conserve.length ? { conserve } : {}),
    ...(bounds ? { bounds } : {}),
  };
}
function checkDecision(
  d: unknown,
  objects: Record<string, unknown>,
  objectInvariants?: Record<string, unknown>,
) {
  if (
    !object(d) ||
    !subset(d, [
      'on',
      'via',
      'collections',
      'select',
      'answer',
      'intents',
      'transitions',
      'invariants',
      'needs',
    ]) ||
    !isIdentifier(d.on)
  )
    throw Error('Invalid decision');
  const fields = objects[d.on];
  if (!object(fields)) throw Error('Unknown subject');
  const visible = new Set([d.on]);
  const requiredByType = new Map<string, Set<string>>();
  const requireField = (type: string, key: string) => {
    let set = requiredByType.get(type);
    if (!set) {
      set = new Set<string>();
      requiredByType.set(type, set);
    }
    set.add(key);
  };
  if ('via' in d) {
    names(d.via);
    for (const edge of d.via) {
      const f = fields[edge];
      if (!field(f) || !('ref' in f)) throw Error('Expected reference: ' + d.on + '.' + edge);
      visible.add(f.ref);
      requireField(d.on, edge);
      if (f.entityField) requireField(d.on, f.entityField);
    }
  }
  if ('collections' in d) {
    if (!object(d.collections) || !Object.keys(d.collections).length)
      throw Error('Expected named collections');
    for (const [colName, spec] of Object.entries(d.collections)) {
      identifier(colName);
      if (!object(spec) || !exact(spec, ['of', 'via']) || !isIdentifier(spec.of) || !isIdentifier(spec.via))
        throw Error('Invalid collection: ' + colName);
      const itemFields = objects[spec.of];
      if (!object(itemFields)) throw Error('Unknown collection object: ' + spec.of);
      const backRef = itemFields[spec.via];
      if (!field(backRef) || !('ref' in backRef) || backRef.ref !== d.on)
        throw Error('Expected reference to ' + d.on + ': ' + spec.of + '.' + spec.via);
      visible.add(spec.of);
      requireField(spec.of, spec.via);
      if (backRef.entityField) requireField(spec.of, backRef.entityField);
    }
  }
  if ('select' in d) {
    if (!object(d.select) || !exact(d.select, [...visible]))
      throw Error('Invalid projection: select must name every participating type');
    for (const [type, keys] of Object.entries(d.select)) {
      names(keys);
      const all = objects[type];
      const req = requiredByType.get(type);
      if (
        !object(all) ||
        keys.some((k) => !Object.hasOwn(all, k)) ||
        (req && [...req].some((k) => !keys.includes(k)))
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
  const projection = object(d.select) ? d.select[d.on] : undefined;
  if ('transitions' in d) {
    if (!object(d.transitions) || !Object.keys(d.transitions).length || !object(d.intents))
      throw Error('Expected transitions on declared intents');
    const scope = entityFields(fields as Model['objects'][string]);
    for (const [intent, changes] of Object.entries(d.transitions)) {
      const params = Object.hasOwn(d.intents, intent) ? d.intents[intent] : undefined;
      if (!object(params) || !object(changes) || !Object.keys(changes).length)
        throw Error('Unknown or empty transition: ' + intent);
      for (const [target, spec] of Object.entries(changes)) {
        const f = Object.hasOwn(fields, target) ? fields[target] : undefined;
        const delta = object(spec) && (exact(spec, ['add']) || exact(spec, ['sub']));
        const key = typeof spec === 'string' ? spec : delta ? ('add' in spec ? spec.add : spec.sub) : undefined;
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
          (delta ? f.type !== 'int' : !['int', 'bool'].includes(f.type)) ||
          (Array.isArray(projection) && !projection.includes(target))
        )
          throw Error('Invalid transition field: ' + target);
      }
    }
    if (objectInvariants && Object.hasOwn(objectInvariants, d.on))
      checkInvariants(objectInvariants[d.on], fields, projection);
  }
  if ('invariants' in d) {
    checkInvariants(d.invariants, fields, projection);
    if (objectInvariants && Object.hasOwn(objectInvariants, d.on)) {
      mergeBounds(
        (objectInvariants[d.on] as Invariants).bounds,
        (d.invariants as Invariants).bounds,
      );
    }
  }
  if ('needs' in d) {
    if (!object(d.needs) || !Object.keys(d.needs).length) throw Error('Expected declared needs');
    for (const [code, spec] of Object.entries(d.needs)) {
      identifier(code);
      if (
        !object(spec) ||
        !exact(spec, ['missing', 'suppliedBy']) ||
        !validText(spec.suppliedBy) ||
        !spec.suppliedBy.trim() ||
        !Array.isArray(spec.missing) ||
        !spec.missing.length ||
        !spec.missing.every(isDottedPath) ||
        new Set(spec.missing).size !== spec.missing.length
      )
        throw Error('Invalid need declaration: ' + code);
    }
  }
}

export function validate(value: unknown): asserts value is Model {
  if (
    !object(value) ||
    !subset(value, ['namespace', 'version', 'objects', 'decisions', 'shared', 'bindings', 'invariants']) ||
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
  if ('bindings' in value) {
    if (!object(value.bindings) || !Object.keys(value.bindings).length)
      throw Error('Expected object bindings');
    for (const [type, b] of Object.entries(value.bindings)) {
      if (!Object.hasOwn(value.objects, type)) throw Error('Unknown bound object: ' + type);
      if (!object(b) || !exact(b, ['source', 'scope', 'asOf', 'fields']))
        throw Error('Invalid source binding: ' + type);
      const expectedScope = shared.includes(type) ? 'tenant' : 'entity';
      if (b.scope !== expectedScope)
        throw Error('Binding scope mismatch for ' + type + ': expected ' + expectedScope);
      if (!isDottedPath(b.source)) throw Error('Invalid binding source for ' + type);
      if (!isDottedPath(b.asOf)) throw Error('Invalid binding asOf for ' + type);
      const declaredFields = value.objects[type] as Record<string, unknown>;
      if (!object(b.fields) || !exact(b.fields, Object.keys(declaredFields)))
        throw Error('Binding fields must cover every declared field of ' + type);
      for (const [fieldKey, sourcePath] of Object.entries(b.fields)) {
        if (!isDottedPath(sourcePath))
          throw Error('Invalid binding field path: ' + type + '.' + fieldKey);
      }
    }
  }
  if ('invariants' in value) {
    if (!object(value.invariants) || !Object.keys(value.invariants).length)
      throw Error('Expected object invariants');
    for (const [type, inv] of Object.entries(value.invariants)) {
      if (!Object.hasOwn(value.objects, type)) throw Error('Unknown invariant object: ' + type);
      checkInvariants(inv, value.objects[type] as Record<string, unknown>);
    }
  }
  const objectInvariants = 'invariants' in value && object(value.invariants) ? value.invariants : undefined;
  for (const [name, d] of Object.entries(value.decisions)) {
    identifier(name);
    checkDecision(d, value.objects, objectInvariants);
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
