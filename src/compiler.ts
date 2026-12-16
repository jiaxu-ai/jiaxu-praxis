import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { parse, type AnyNode } from 'acorn';
import { validate, type Field, type Model } from './model.js';

// Parse literal model data, never import an author's module. No calls,
// constructors, getters, computed keys, imports of values, or spreads.
function literal(node: AnyNode): unknown {
  switch (node.type) {
    case 'Literal': {
      const v = node.value;
      if (
        typeof v === 'string' ||
        typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isSafeInteger(v))
      )
        return v;
      break;
    }
    case 'ArrayExpression': {
      return node.elements.map((e) => {
        if (!e) throw Error('Sparse arrays are not supported');
        return literal(e);
      });
    }
    case 'ObjectExpression': {
      const result: Record<string, unknown> = Object.create(null);
      for (const p of node.properties) {
        if (p.type !== 'Property' || p.kind !== 'init' || p.computed || p.method || p.shorthand)
          throw Error('Expected plain properties');
        const key: unknown =
          p.key.type === 'Identifier' ? p.key.name : p.key.type === 'Literal' ? p.key.value : undefined;
        if (typeof key !== 'string' || Object.hasOwn(result, key) || key === '__proto__')
          throw Error('Duplicate or invalid key: ' + String(key));
        result[key] = literal(p.value);
      }
      return result;
    }
  }
  throw Error('Non-literal input: ' + node.type);
}
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  return v;
}
export function readModel(source: string): Model {
  const body = parse(stripTypeScriptTypes(source), {
    ecmaVersion: 'latest',
    sourceType: 'module',
  }).body.filter((s) => s.type !== 'EmptyStatement');
  const statement = body[0];
  if (body.length !== 1 || statement?.type !== 'ExportDefaultDeclaration')
    throw Error('Expected one default export of literal data');
  const model = canonical(literal(statement.declaration));
  validate(model);
  return model;
}

// These identifiers have already passed the closed vocabulary in validate().
const quote = (s: string) => '"' + s + '"';
function column(k: string, f: Field): string {
  const field = quote(k);
  const type =
    'ref' in f
      ? 'bigint'
      : ({ int: 'bigint', text: 'text', bool: 'boolean', date: 'date', instant: 'timestamptz' } as const)[
          f.type
        ];
  const required = 'nullable' in f && f.nullable ? '' : ' NOT NULL';
  const check =
    type === 'bigint' ? ' CHECK (' + field + ' BETWEEN -9007199254740991 AND 9007199254740991)' : '';
  return field + ' ' + type + required + check;
}
function schema(model: Model) {
  const ns = quote(model.namespace);
  const table = (t: string) => ns + '.' + quote(t);
  const statements = ['BEGIN;', 'CREATE SCHEMA ' + ns + ';'];
  // Give every object its table name before PostgreSQL names its backing
  // indexes. A model may legitimately declare both part and part_pkey.
  const primaryKeys: string[] = [];
  const fks: string[] = [];
  for (const [type, fields] of Object.entries(model.objects)) {
    const columns = ['tenant_id', 'entity_id', 'id'].map(
      (k) => k + ' bigint NOT NULL CHECK (' + k + ' BETWEEN 1 AND 9007199254740991)',
    );
    columns.push("revision text NOT NULL CHECK (btrim(revision) <> '')");
    for (const [name, f] of Object.entries(fields)) {
      columns.push(column(name, f));
      if ('ref' in f) {
        const keys = '(tenant_id, entity_id, ' + quote(name) + ')';
        fks.push(
          'ALTER TABLE ' +
            table(type) +
            ' ADD FOREIGN KEY ' +
            keys +
            ' REFERENCES ' +
            table(f.ref) +
            ' (tenant_id, entity_id, id) DEFERRABLE INITIALLY IMMEDIATE;',
          'CREATE INDEX ON ' + table(type) + ' ' + keys + ';',
        );
      }
    }
    primaryKeys.push('ALTER TABLE ' + table(type) + ' ADD PRIMARY KEY (tenant_id, entity_id, id);');
    statements.push('CREATE TABLE ' + table(type) + ' (\n  ' + columns.join(',\n  ') + '\n);');
  }
  return [...statements, ...primaryKeys, ...fks, 'COMMIT;', ''].join('\n');
}
export function compile(source: string) {
  const model = readModel(source);
  const digest = createHash('sha256').update(JSON.stringify(model)).digest('hex');
  const ir = JSON.stringify({ format: 1, digest, model }, null, 2) + '\n';
  const types = [
    '// Generated from literal definitions. Do not edit by hand.',
    'import type { Model, Row, Rule } from "@jiaxu/modeling";',
    'export const digest = "' + digest + '";',
    'export const model = ' + JSON.stringify(model, null, 2) + ' as const satisfies Model;',
    'export type Rows = { [O in keyof typeof model.objects]: Row<typeof model,O> };',
    'export type Rules = { [D in keyof typeof model.decisions]: Rule<typeof model,D> };',
    '',
  ].join('\n');
  return { ir, sql: schema(model), types, digest };
}
