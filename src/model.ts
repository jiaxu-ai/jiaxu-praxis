// A small value language. A ref names its target once for the type, SQL and replay.
export type Field = Readonly<
  | {
      type: 'text' | 'int' | 'bool' | 'date' | 'instant';
      nullable?: true;
    }
  | { ref: string }
>;
export type Model = Readonly<{
  namespace: string;
  version: number;
  objects: Readonly<Record<string, Readonly<Record<string, Field>>>>;
  decisions: Readonly<Record<string, Readonly<{ on: string; via?: readonly string[]; intent?: string }>>>;
}>;

export type Scope = Readonly<{ tenant_id: number; entity_id: number }>;
export type Identity = Scope & Readonly<{ id: number; revision: string }>;
type Value<F> = F extends { ref: string } | { type: 'int' }
  ? number
  : F extends { type: 'bool' }
    ? boolean
    : string;
export type Row<M extends Model, O extends keyof M['objects']> = Identity & {
  readonly [K in keyof M['objects'][O]]:
    Value<M['objects'][O][K]> | (M['objects'][O][K] extends { nullable: true } ? null : never);
};
export type Key<M extends Model> = keyof M['decisions'] & string;
type Target<M extends Model, K extends Key<M>> = M['decisions'][K]['on'] & keyof M['objects'];
type Via<D> = D extends { via: readonly (infer K extends string)[] } ? K : never;
type Ref<F> = F extends { ref: infer R extends string } ? R : never;

export type Facts<M extends Model, K extends Key<M>> = Readonly<{
  subject: Row<M, Target<M, K>>;
  links: {
    readonly [P in Via<M['decisions'][K]>]: Row<
      M,
      Ref<M['objects'][Target<M, K>][P & keyof M['objects'][Target<M, K>]]> & keyof M['objects']
    >;
  };
}>;

export type Decision<D> =
  | Readonly<{ kind: 'answer' | 'deny' | 'need'; reason: string }>
  | (D extends { intent: infer I extends string }
      ? Readonly<{ kind: 'propose'; intent: I; reason: string }>
      : never);
export type Rule<M extends Model, K extends Key<M>> = (
  facts: Facts<M, K>,
  nowMs: number,
) => Decision<M['decisions'][K]>;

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
export const identityFields = ['tenant_id', 'entity_id', 'id', 'revision'] as const;

function identifier(s: unknown): asserts s is string {
  if (
    typeof s !== 'string' ||
    !/^[a-z][a-z0-9_]{0,47}$/.test(s) ||
    [
      'constructor',
      'prototype',
      'pg_catalog',
      'public',
      'information_schema',
      'oid',
      'xmin',
      'xmax',
      'cmin',
      'cmax',
      'ctid',
      'tableoid',
    ].includes(s) ||
    s.startsWith('pg_')
  ) {
    throw Error('Invalid or reserved identifier: ' + String(s));
  }
}
function field(f: unknown): f is Field {
  if (!object(f)) return false;
  if (exact(f, ['ref'])) {
    identifier(f.ref);
    return true;
  }
  return (
    (exact(f, ['type']) || (exact(f, ['type', 'nullable']) && f.nullable === true)) &&
    typeof f.type === 'string' &&
    ['text', 'int', 'bool', 'date', 'instant'].includes(f.type)
  );
}

// Validate untyped author input again at the trust boundary. Never dispatch on model-supplied URLs or SQL.
export function validate(value: unknown): asserts value is Model {
  if (
    !object(value) ||
    !exact(value, ['namespace', 'version', 'objects', 'decisions']) ||
    !positive(value.version) ||
    !object(value.objects) ||
    !object(value.decisions) ||
    !Object.keys(value.objects).length
  ) {
    throw Error('Expected a versioned model, objects and decisions');
  }
  identifier(value.namespace);
  for (const [type, fields] of Object.entries(value.objects)) {
    identifier(type);
    if (!object(fields)) throw Error('Invalid object: ' + type);
    for (const [key, f] of Object.entries(fields)) {
      identifier(key);
      if (identityFields.some((x) => x === key) || !field(f))
        throw Error('Invalid field: ' + type + '.' + key);
      if ('ref' in f && !Object.hasOwn(value.objects, f.ref))
        throw Error('Unknown reference: ' + type + '.' + key);
    }
  }
  for (const [name, d] of Object.entries(value.decisions)) {
    identifier(name);
    if (
      !object(d) ||
      Object.keys(d).some((k) => !['on', 'via', 'intent'].includes(k)) ||
      typeof d.on !== 'string' ||
      !Object.hasOwn(value.objects, d.on)
    )
      throw Error('Invalid decision: ' + name);
    if (Object.hasOwn(d, 'intent')) identifier(d.intent);
    if (!Object.hasOwn(d, 'via')) continue;
    const fields = value.objects[d.on];
    if (!object(fields) || !Array.isArray(d.via) || new Set(d.via).size !== d.via.length)
      throw Error('Invalid links: ' + name);
    for (const key of d.via) {
      identifier(key);
      const f = fields[key];
      if (!field(f) || !('ref' in f)) throw Error('Expected a reference: ' + d.on + '.' + key);
    }
  }
}
