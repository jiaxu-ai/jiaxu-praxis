// Optional build target. Compile a reviewed, straight-line decision without loading
// the author's module. A host supplies an authorized projection and a trusted clock.
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { parse, type AnyNode as Node } from 'acorn';
import { modelDigest, type Primitive } from '@jiaxu/modeling';
import { readModel } from '@jiaxu/modeling/compiler';

type Shape = Readonly<Record<string, Primitive>>;
type Kind = 'int' | 'bool' | 'text' | 'null';
type Term = { kind: Kind; go: string };
const fail = (message: string): never => {
  throw Error('Unsupported Go target: ' + message);
};
const quote = (s: string) => JSON.stringify(s).replaceAll('\uFEFF', '\\uFEFF');
const name = (key: string) =>
  key
    .split('_')
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const identifier = (n: Node | undefined, id: string) => n?.type === 'Identifier' && n.name === id;

function fields(n: Node): Map<string, Node> {
  if (n.type !== 'ObjectExpression' && n.type !== 'ObjectPattern') throw Error('Expected an object literal');
  const out = new Map<string, Node>();
  for (const p of n.properties) {
    if (
      p.type !== 'Property' ||
      p.computed ||
      p.method ||
      p.shorthand ||
      p.kind !== 'init' ||
      p.key.type !== 'Identifier' ||
      out.has(p.key.name)
    )
      throw Error('Expected unique, explicit keys');
    out.set(p.key.name, p.value);
  }
  return out;
}

function text(n?: Node) {
  if (
    n?.type !== 'Literal' ||
    typeof n.value !== 'string' ||
    !n.value.trim() ||
    /[\uD800-\uDFFF\0]/u.test(n.value)
  )
    throw Error('Expected nonempty literal text');
  return n.value;
}

function exact(input: Map<string, Node>, keys: string[]) {
  if (input.size !== keys.length || keys.some((k) => !input.has(k))) fail('incorrect return shape');
}

export function compileGo(source: string, rule: string) {
  const model = readModel(source);
  const [key, d] = Object.entries(model.decisions)[0] ?? fail('missing decision');
  if (
    Object.keys(model.decisions).length !== 1 ||
    Object.keys(model.objects).length !== 1 ||
    d.via ||
    d.select ||
    model.shared
  )
    fail('expected one flat, pre-authorized task');
  const inputs = model.objects[d.on]!;
  const types = new Map<string, Term>();
  const declarations: string[] = [];
  const used = new Set<string>();
  const checked = ['nowUs'];
  for (const [k, f] of Object.entries(inputs)) {
    if (!('type' in f) || f.nullable || (f.type !== 'int' && f.type !== 'bool') || used.has(name(k)))
      throw Error('Expected unique non-null integer or boolean input: ' + k);
    used.add(name(k));
    const go = 's.' + name(k);
    types.set(k, { kind: f.type, go });
    declarations.push(name(k) + ' ' + (f.type === 'bool' ? 'bool' : 'int64') + ' `json:"' + k + '"`');
    if (f.type === 'int') checked.push(go);
  }
  const body = parse(stripTypeScriptTypes(rule), { ecmaVersion: 'latest', sourceType: 'module' }).body;
  const item = body[0];
  if (
    body.length !== 1 ||
    item?.type !== 'ExportNamedDeclaration' ||
    item.declaration?.type !== 'VariableDeclaration' ||
    item.declaration.kind !== 'const' ||
    item.declaration.declarations.length !== 1
  )
    throw Error('Expected one exported const rule');
  const decl = item.declaration.declarations[0]!;
  const fn = decl.init;
  if (
    !identifier(decl.id, key) ||
    fn?.type !== 'ArrowFunctionExpression' ||
    fn.async ||
    fn.body.type !== 'BlockStatement' ||
    fn.params.length !== 2 ||
    fn.params[0]?.type !== 'ObjectPattern' ||
    !identifier(fn.params[1], 'nowUs')
  )
    throw Error('Expected named decision with ({ subject: s }, nowUs)');
  const arg = fields(fn.params[0]);
  if (arg.size !== 1 || !identifier(arg.get('subject'), 's')) fail('subject binding');
  const locals = new Map<string, Term>([['nowUs', { kind: 'int', go: 'nowUs' }]]);
  function expr(n: Node, arithmetic = false): Term {
    switch (n.type) {
      case 'Literal':
        if (n.value === null) return { kind: 'null', go: 'nil' };
        if (typeof n.value === 'string') return { kind: 'text', go: quote(text(n)) };
        if (typeof n.value === 'boolean') return { kind: 'bool', go: String(n.value) };
        if (
          typeof n.value === 'number' &&
          Number.isSafeInteger(n.value) &&
          /^(0|[1-9][0-9]*)$/.test(n.raw ?? '')
        )
          return { kind: 'int', go: 'int64(' + n.value + ')' };
        return fail('numeric literal');
      case 'MemberExpression':
        if (!n.computed && !n.optional && identifier(n.object, 's') && n.property.type === 'Identifier')
          return types.get(n.property.name) ?? fail('unknown projection field');
        return fail('property access');
      case 'Identifier':
        return locals.get(n.name) ?? fail('free variable');
      case 'UnaryExpression': {
        const a = expr(n.argument);
        if (n.operator !== '!' || a.kind !== 'bool') fail('negation');
        return { kind: 'bool', go: '!(' + a.go + ')' };
      }
      case 'BinaryExpression':
      case 'LogicalExpression': {
        const a = expr(n.left),
          b = expr(n.right),
          op = n.operator;
        if (a.kind !== b.kind) fail('operand mismatch');
        const code = '(' + a.go + ' ' + (op === '===' ? '==' : op === '!==' ? '!=' : op) + ' ' + b.go + ')';
        if (a.kind === 'int' && arithmetic && (op === '+' || op === '-')) return { kind: 'int', go: code };
        if (
          (a.kind === 'int' && ['<', '<=', '>', '>=', '===', '!=='].includes(op)) ||
          (a.kind === 'bool' && ['&&', '||', '===', '!=='].includes(op))
        )
          return { kind: 'bool', go: code };
        return fail('operator ' + op + ' (bind arithmetic to a const)');
      }
      default:
        return fail(n.type);
    }
  }
  function payload(shape: Shape, n: Node, params: boolean) {
    const values = fields(n);
    exact(values, Object.keys(shape));
    const pairs = Object.entries(shape).map(([k, f]) => {
      const val = expr(values.get(k)!);
      if ((val.kind !== f.type && !(f.nullable && val.kind === 'null')) || (params && f.type === 'text'))
        fail('output field ' + k);
      return quote(k) + ': ' + val.go;
    });
    return 'map[string]any{' + pairs.join(', ') + '}';
  }
  function result(n: Node) {
    if (n.type !== 'ReturnStatement' || !n.argument) throw Error('Expected direct return');
    const v = fields(n.argument),
      kind = text(v.get('kind')),
      reason = text(v.get('reason'));
    let output: string;
    if (kind === 'propose') {
      exact(v, ['kind', 'intent', 'params', 'reason']);
      const intent = text(v.get('intent'));
      if (!d.intents || !Object.hasOwn(d.intents, intent)) throw Error('Unknown intent');
      output = 'Intent:' + quote(intent) + ', Params:' + payload(d.intents[intent]!, v.get('params')!, true);
      const transition = d.transitions?.[intent];
      if (transition) {
        const params = fields(v.get('params')!);
        const patch = Object.entries(transition).map(([k, p]) => quote(k) + ':' + expr(params.get(p)!).go);
        output += ', Changes:map[string]any{' + patch.join(', ') + '}';
      }
    } else if (kind === 'answer' && d.answer) {
      exact(v, ['kind', 'value', 'reason']);
      output = 'Value:' + payload(d.answer, v.get('value')!, false);
    } else {
      exact(v, ['kind', 'code', 'reason']);
      const code = text(v.get('code'));
      if (
        !['answer', 'need', 'deny'].includes(kind) ||
        !/^[a-z][a-z0-9_]*$/.test(code) ||
        ['constructor', 'prototype'].includes(code)
      )
        fail('decision or code');
      output = 'Code:' + quote(code);
    }
    return 'return Decision{Kind:' + quote(kind) + ',Reason:' + quote(reason) + ',' + output + '}';
  }

  const safe = (values: string[]) =>
    'if ' +
    values.map((v) => '!safe(' + v + ')').join(' || ') +
    ' { return Decision{Kind:"deny",Code:"unsafe_integer",Reason:"Outside safe integer range"} }';
  const statements = [safe(checked)];
  for (const [i, n] of fn.body.body.entries()) {
    if (n.type === 'VariableDeclaration' && n.kind === 'const' && n.declarations.length === 1) {
      const v = n.declarations[0]!;
      if (v.id.type !== 'Identifier' || !v.init || locals.has(v.id.name) || v.id.name === 's')
        throw Error('Expected fresh const');
      const value = expr(v.init, true);
      const go = 'v' + i;
      if (value.kind !== 'int') fail('integer locals only');
      locals.set(v.id.name, { kind: value.kind, go });
      // Each arithmetic operation takes two checked JS-safe inputs, so its
      // intermediate fits int64. Reject unsafe results before any further use.
      statements.push(go + ' := ' + value.go, safe([go]));
    } else if (n.type === 'IfStatement' && !n.alternate) {
      const cond = expr(n.test);
      if (cond.kind !== 'bool') fail('boolean guard');
      statements.push('if ' + cond.go + ' { ' + result(n.consequent) + ' }');
    } else if (i === fn.body.body.length - 1) statements.push(result(n));
    else fail('expected guard, constant or final return');
  }
  if (fn.body.body.at(-1)?.type !== 'ReturnStatement') fail('missing final return');
  const program = [
    'type Input struct {',
    ...declarations,
    '}',
    'type Decision struct {',
    'Kind string `json:"kind"`',
    'Reason string `json:"reason"`',
    'Code string `json:"code,omitempty"`',
    'Intent string `json:"intent,omitempty"`',
    'Value map[string]any `json:"value,omitempty"`',
    'Params map[string]any `json:"params,omitzero"`',
    'Changes map[string]any `json:"changes,omitzero"`',
    '}',
    'func safe(x int64) bool { return x >= -9007199254740991 && x <= 9007199254740991 }',
    'func Decide(s Input, nowUs int64) Decision {',
    ...statements,
    '}',
    '',
  ].join('\n');
  const manifest = {
    format: 1,
    decision: key,
    modelDigest: modelDigest(model),
    ruleDigest: sha(rule),
    timeUnit: 'us',
    target: 'go',
    programDigest: sha(program),
  };
  const digest = sha(JSON.stringify(manifest));
  const go =
    '// Code generated by Praxis. DO NOT EDIT.\npackage policy\n\nconst ArtifactDigest = "' +
    digest +
    '"\n' +
    program;
  return { go, manifest: { ...manifest, digest } };
}
