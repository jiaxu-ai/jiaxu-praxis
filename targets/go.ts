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
  const integers: string[] = [];
  for (const [k, f] of Object.entries(inputs)) {
    if (!('type' in f) || f.nullable || (f.type !== 'int' && f.type !== 'bool') || used.has(name(k)))
      throw Error('Expected unique non-null integer or boolean input: ' + k);
    used.add(name(k));
    const field = 's.' + name(k);
    // Integers are evaluated as IEEE 754 doubles, exactly as the TS rule evaluates them.
    types.set(k, { kind: f.type, go: f.type === 'int' ? 'float64(' + field + ')' : field });
    declarations.push(name(k) + ' ' + (f.type === 'bool' ? 'bool' : 'int64') + ' `json:"' + k + '"`');
    if (f.type === 'int') integers.push(field);
  }
  const body = parse(stripTypeScriptTypes(rule), { ecmaVersion: 'latest', sourceType: 'module' }).body.filter(
    (n) => n.type !== 'EmptyStatement',
  );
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
  const locals = new Map<string, Term>([['nowUs', { kind: 'int', go: 'float64(nowUs)' }]]);
  // Integer locals may leave the safe range. TS then fails the output check, so Go does too.
  const computed = new Set<string>();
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
          return { kind: 'int', go: 'float64(' + n.value + ')' };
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
  // Translate one declared payload. Integer values leave as int64 after the same safe-integer
  // check the TS output validator applies.
  function payload(shape: Shape, n: Node, params: boolean, checks: Set<string>) {
    const values = fields(n);
    exact(values, Object.keys(shape));
    return new Map(
      Object.entries(shape).map(([k, f]) => {
        const val = expr(values.get(k)!);
        if ((val.kind !== f.type && !(f.nullable && val.kind === 'null')) || (params && f.type === 'text'))
          fail('output field ' + k);
        if (val.kind !== 'int') return [k, val.go];
        if (computed.has(val.go)) checks.add(val.go);
        return [k, 'int64(' + val.go + ')'];
      }),
    );
  }
  const literal = (entries: Iterable<[string, string]>) =>
    'map[string]any{' + [...entries].map(([k, v]) => quote(k) + ': ' + v).join(', ') + '}';
  function result(n: Node) {
    if (n.type !== 'ReturnStatement' || !n.argument) throw Error('Expected direct return');
    const v = fields(n.argument),
      kind = text(v.get('kind')),
      reason = text(v.get('reason'));
    const checks = new Set<string>();
    let output: string;
    if (kind === 'propose') {
      exact(v, ['kind', 'intent', 'params', 'reason']);
      const intent = text(v.get('intent'));
      if (!d.intents || !Object.hasOwn(d.intents, intent)) throw Error('Unknown intent');
      const params = payload(d.intents[intent]!, v.get('params')!, true, checks);
      output = 'Intent:' + quote(intent) + ', Params:' + literal(params);
      const transition = d.transitions?.[intent];
      // A change reuses the parameter's translation, so the two cannot diverge.
      if (transition)
        output += ', Changes:' + literal(Object.entries(transition).map(([k, p]) => [k, params.get(p)!]));
    } else if (kind === 'answer' && d.answer) {
      exact(v, ['kind', 'value', 'reason']);
      output = 'Value:' + literal(payload(d.answer, v.get('value')!, false, checks));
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
    const guard = checks.size
      ? 'if ' + [...checks].map((c) => '!safe(' + c + ')').join(' || ') + ' { return refuse("invalid_result") }\n'
      : '';
    return guard + 'return Decision{Kind:' + quote(kind) + ',Reason:' + quote(reason) + ',' + output + '}';
  }

  // The same refusals preview() gives before it calls the rule.
  const statements = ['if !safeInt(nowUs) { return refuse("not_authorized") }'];
  if (integers.length)
    statements.push(
      'if ' + integers.map((v) => '!safeInt(' + v + ')').join(' || ') + ' { return refuse("invalid_subject_shape") }',
    );
  const steps = fn.body.body.filter((n) => n.type !== 'EmptyStatement');
  for (const [i, n] of steps.entries()) {
    if (n.type === 'VariableDeclaration' && n.kind === 'const' && n.declarations.length === 1) {
      const v = n.declarations[0]!;
      if (v.id.type !== 'Identifier' || !v.init || locals.has(v.id.name) || v.id.name === 's')
        throw Error('Expected fresh const');
      const value = expr(v.init, true);
      const go = 'v' + i;
      if (value.kind !== 'int') fail('integer locals only');
      locals.set(v.id.name, { kind: value.kind, go });
      computed.add(go);
      statements.push(go + ' := ' + value.go);
    } else if (n.type === 'IfStatement' && !n.alternate) {
      const cond = expr(n.test);
      if (cond.kind !== 'bool') fail('boolean guard');
      statements.push('if ' + cond.go + ' { ' + result(n.consequent) + ' }');
    } else if (i === steps.length - 1) statements.push(result(n));
    else fail('expected guard, constant or final return');
  }
  if (steps.at(-1)?.type !== 'ReturnStatement') fail('missing final return');
  // Compile the model's assignments once. Each call starts with a value copy
  // and can only apply changes returned by its own invocation of Decide.
  const stepsForIntent = Object.entries(d.transitions ?? {}).flatMap(([intent, patch]) => [
    'case ' + quote(intent) + ':',
    ...Object.keys(patch).map((field) => {
      const type = types.get(field)!.kind === 'int' ? 'int64' : 'bool';
      return 's.' + name(field) + ' = decision.Changes[' + quote(field) + '].(' + type + ')';
    }),
  ]);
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
    '// Changes is the subject state this proposal predicts. It is not a write: a host',
    '// reloads the facts and decides again inside its own transaction before changing anything.',
    'Changes map[string]any `json:"changes,omitzero"`',
    '}',
    'func safeInt(x int64) bool { return x >= -9007199254740991 && x <= 9007199254740991 }',
    'func safe(x float64) bool { return x >= -9007199254740991 && x <= 9007199254740991 }',
    'func refuse(code string) Decision { return Decision{Kind: "deny", Code: code, Reason: code} }',
    '// Decide evaluates additions, subtractions and comparisons as IEEE 754 doubles, step by step,',
    '// exactly as JavaScript evaluates the TS rule, so both give the same decision for every input.',
    'func Decide(s Input, nowUs int64) Decision {',
    ...statements,
    '}',
    '// Step previews one isolated transition. Retain the baseline to compare alternative paths.',
    'func Step(s Input, nowUs int64) (Input, Decision) {',
    'decision := Decide(s, nowUs)',
    ...(stepsForIntent.length
      ? ['if decision.Kind == "propose" {', 'switch decision.Intent {', ...stepsForIntent, '}', '}']
      : []),
    'return s, decision',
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
