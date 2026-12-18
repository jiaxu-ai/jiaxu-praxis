import { stripTypeScriptTypes } from 'node:module';
import { parse, type AnyNode } from 'acorn';
import { canonical, modelDigest, validate, type Model } from './model.js';
import { postgresSchema } from './postgres.js';

// Parse literal model data, never import an author's module. No calls,
// constructors, getters, computed keys, imports of values, or spreads.
function literal(node: AnyNode): unknown {
  switch (node.type) {
    case 'UnaryExpression': {
      // Let version validation report a negative literal at its field. Never
      // evaluate arbitrary expressions, including other unary operations.
      const arg = node.argument;
      if (
        node.operator === '-' &&
        arg.type === 'Literal' &&
        typeof arg.value === 'number' &&
        arg.value > 0 &&
        /^[1-9][0-9]*$/.test(arg.raw ?? '') &&
        Number.isSafeInteger(arg.value)
      )
        return -arg.value;
      break;
    }
    case 'Literal': {
      const v = node.value;
      if (
        typeof v === 'string' ||
        typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isSafeInteger(v) && /^(0|[1-9][0-9]*)$/.test(node.raw ?? ''))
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

function contract(model: Model) {
  const digest = modelDigest(model);
  const ir = JSON.stringify({ format: 2, digest, model }, null, 2) + '\n';
  const types = [
    '// Generated from literal definitions. Do not edit by hand.',
    'import type { Model, Row, Rule } from "@jiaxu/modeling";',
    'export const digest = "' + digest + '";',
    'export const model = ' + JSON.stringify(model, null, 2) + ' as const satisfies Model;',
    'export type Rows = { [O in keyof typeof model.objects]: Row<typeof model,O> };',
    'export type Rules = { [D in keyof typeof model.decisions]: Rule<typeof model,D> };',
    '',
  ].join('\n');
  return { ir, types, digest };
}

// A projection of existing objects does not require a parallel SQL schema.
export function compileContract(source: string) {
  return contract(readModel(source));
}

export function compile(source: string) {
  const model = readModel(source);
  return { ...contract(model), sql: postgresSchema(model) };
}
