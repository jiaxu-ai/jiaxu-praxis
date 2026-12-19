import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { modelDigest } from '@jiaxu/modeling';
import { compileGo } from '@jiaxu/modeling/go';

// A fictional machine counter and the host's timestamp, in UTC microseconds.
const machine = {
  cycles: { type: 'int' },
  previous_cycles: { type: 'int' },
  observed_us: { type: 'int' },
  confirmed: { type: 'bool' },
} as const;
const review = {
  on: 'machine',
  answer: { elapsed: { type: 'int' }, due: { type: 'bool' } },
  intents: { request_review: { elapsed: { type: 'int' } }, verify_count: {} },
} as const;
const model = { namespace: 'cycle_demo', version: 1, objects: { machine }, decisions: { review } };
const declare = (data: unknown) => 'export default ' + JSON.stringify(data) + ' as const;';
const source = declare(model);
const rule = (body: string) => 'export const review = ({ subject: s }, nowUs: number) => {' + body + '};';
const answer = 'return { kind: "answer", value: { elapsed: s.cycles, due: false }, reason: "Counted." };';
const policy = rule(`
  if (!s.confirmed || s.observed_us > nowUs)
    return { kind: "need", code: "check_count", reason: "Verify observation." };
  if (s.cycles < s.previous_cycles)
    return { kind: "deny", code: "counter_reset", reason: "Check counter reset." };
  const elapsed = s.cycles - s.previous_cycles;
  if (elapsed >= 50)
    return { kind: "propose", intent: "request_review", params: { elapsed: elapsed }, reason: "Review due." };
  return { kind: "answer", value: { elapsed: elapsed, due: false }, reason: "Below the review interval." };
`);

test('Go compilation binds the model, reviewed rule, generated program and clock unit', () => {
  const artifact = compileGo(source, policy);
  const { go, manifest } = artifact;
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  assert.deepEqual(compileGo(source, policy), artifact);
  assert.equal(manifest.decision, 'review');
  assert.equal(manifest.target, 'go');
  assert.equal(manifest.timeUnit, 'us');
  assert.equal(manifest.modelDigest, modelDigest(model));
  assert.equal(manifest.ruleDigest, sha(policy));
  assert.equal(manifest.programDigest, sha(go.slice(go.indexOf('type Input struct'))));
  const { digest, ...metadata } = manifest;
  assert.equal(digest, sha(JSON.stringify(metadata)));
  assert.ok(go.includes('const ArtifactDigest = "' + digest + '"'));
  const changed = compileGo(source, policy.replace('>= 50', '>= 51'));
  assert.notEqual(changed.manifest.programDigest, manifest.programDigest);
  assert.notEqual(changed.manifest.digest, digest);
  assert.equal(changed.manifest.modelDigest, manifest.modelDigest);
});

test('the generated decision computes as JavaScript does and refuses as preview() does', () => {
  const { go } = compileGo(source, policy);
  assert.match(go, /PreviousCycles int64 `json:"previous_cycles"`/);
  assert.match(go, /Confirmed bool `json:"confirmed"`/);
  assert.match(go, /func safeInt\(x int64\) bool \{ return x >= -9007199254740991 && x <= 9007199254740991 \}/);
  // The clock and every integer input are checked before the rule reads them, with preview()'s codes.
  const read = go.indexOf('float64(s.ObservedUs) > float64(nowUs)');
  assert.ok(go.indexOf('if !safeInt(nowUs) { return refuse("not_authorized") }') >= 0);
  for (const input of ['nowUs', 's.Cycles', 's.PreviousCycles', 's.ObservedUs']) {
    const guard = go.indexOf('!safeInt(' + input + ')');
    assert.ok(guard >= 0 && guard < read, input);
  }
  assert.match(go, /refuse\("invalid_subject_shape"\)/);
  assert.doesNotMatch(go, /safe(Int)?\(s\.Confirmed\)/);
  // Arithmetic is IEEE 754 double arithmetic. A computed output is checked like TS checks results.
  const local = /(v\d+) := \(float64\(s\.Cycles\) - float64\(s\.PreviousCycles\)\)/.exec(go);
  assert.ok(local);
  const v = local[1]!;
  assert.ok(go.includes('if !safe(' + v + ') { return refuse("invalid_result") }'));
  assert.ok(go.includes('"elapsed": int64(' + v + ')'));
  for (const kind of ['need', 'deny', 'propose', 'answer']) assert.ok(go.includes('Kind:"' + kind + '"'));
  assert.match(go, /Intent:"request_review"/);
  assert.doesNotMatch(go, /unsafe_integer/);
});

test('a parameterless proposal survives JSON encoding and embedded BOM stays escaped in Go', () => {
  const proposal = rule(
    'return {kind:"propose", intent:"verify_count", params:{}, reason:"Cycle\\uFEFFreview"};',
  );
  const { go } = compileGo(source, proposal);
  assert.match(go, /`json:"params,omitzero"`/);
  assert.match(go, /Params:\s*map\[string\]any\{\}/);
  assert.doesNotMatch(go, /\uFEFF/);
  assert.match(go, /Cycle\\ufeffreview/i);
});

test('Go validates projected typed fields and supports shared objects, select and decisionKey', () => {
  for (const extra of [
    { tag: { type: 'text' } },
    { count: { type: 'int', nullable: true } },
    { parent_id: { ref: 'machine' } },
    { previous__cycles: { type: 'int' } },
  ]) {
    const objects = { machine: { ...machine, ...extra } };
    assert.throws(() => compileGo(declare({ ...model, objects }), policy), /input/);
  }
  // Multiple decisions require an explicit decisionKey; with decisionKey each compiles cleanly.
  const multiDecision = declare({ ...model, decisions: { review, another: review } });
  assert.throws(() => compileGo(multiDecision, policy), /decisionKey/);
  assert.equal(compileGo(multiDecision, policy, 'review').manifest.decision, 'review');
  assert.throws(() => compileGo(multiDecision, policy, 'missing'), /missing decision/);

  // Shared objects and sibling objects compile cleanly; select withholds unprojected text/ref fields.
  assert.equal(compileGo(declare({ ...model, shared: ['machine'] }), policy).manifest.decision, 'review');
  assert.equal(
    compileGo(declare({ ...model, objects: { machine, spindle: {} } }), policy).manifest.decision,
    'review',
  );
  assert.throws(
    () =>
      compileGo(
        declare({ ...model, decisions: { review: { ...review, select: { machine: ['cycles'] } } } }),
        policy,
      ),
    /unknown projection field/,
  );
  const withHiddenText = declare({
    ...model,
    objects: { machine: { ...machine, serial_tag: { type: 'text' } } },
    decisions: {
      review: {
        ...review,
        select: { machine: ['cycles', 'previous_cycles', 'observed_us', 'confirmed'] },
      },
    },
  });
  assert.equal(compileGo(withHiddenText, policy).manifest.decision, 'review');
});

test('Go rejects missing, extra, mistyped and undeclared result fields', () => {
  for (const output of [
    '{kind:"answer", code:"ok", reason:"Read."}',
    '{kind:"answer", value:{elapsed:1}, reason:"Read."}',
    '{kind:"answer", value:{elapsed:1,due:true,other:1}, reason:"Read."}',
    '{kind:"answer", value:{elapsed:true,due:1}, reason:"Read."}',
    '{kind:"answer", value:{elapsed:null,due:true}, reason:"Read."}',
    '{kind:"answer", value:{elapsed:1,due:false,due:true}, reason:"Read."}',
    '{kind:"propose", intent:"unlisted", params:{}, reason:"Review."}',
    '{kind:"propose", intent:"request_review", params:{}, reason:"Review."}',
    '{kind:"need", code:"count", reason:" "}',
    '{kind:"deny", code:"prototype", reason:"Unknown."}',
    '{kind:"commit", code:"ok", reason:"Done."}',
  ]) {
    assert.throws(() => compileGo(source, rule('return ' + output + ';')), output);
  }
  assert.throws(() => compileGo(source, rule('if (s.confirmed) ' + answer)), /final return/);
});

test('unbounded arithmetic, coercion, free reads and calls cannot reach Go', () => {
  for (const statement of [
    'const total = (s.cycles - s.previous_cycles) + 1;',
    'const total = s.cycles * 2;',
    'if (s.cycles - s.previous_cycles > 0) ' + answer,
    'if (s.confirmed === 1) ' + answer,
    'if (s.cycles) ' + answer,
    'const count = s.unknown;',
    'const count = s["cycles"];',
    'const count = other;',
    'const clock = Date.now();',
    'const clock = new Date();',
    'const clock = performance.now();',
  ]) {
    assert.throws(() => compileGo(source, rule(statement + answer)), statement);
  }
});

test('numeric literals are checked before rounding can turn an invalid token into an integer', () => {
  const withNumber = (token: string) => rule('const limit = ' + token + ';' + answer);
  assert.match(compileGo(source, withNumber('9007199254740991')).go, /float64\(9007199254740991\)/);
  for (const token of ['1.00000000000000001', '1e0', '1e-400', '9007199254740992', '9007199254740993']) {
    assert.throws(() => compileGo(source, withNumber(token)), /numeric literal/);
    assert.throws(() => compileGo(source.replace('"version":1', '"version":' + token), policy), token);
  }
});

test('neither a declaration nor a rule can execute attached code during compilation', () => {
  const marker = 'praxisCycleFixtureRan';
  const effect = 'globalThis.' + marker + ' = true';
  assert.equal(Object.hasOwn(globalThis, marker), false);
  for (const [declaration, implementation] of [
    [source + effect, policy],
    [source.replace('"version":1', '"version":(' + effect + ')'), policy],
    [source, policy + effect],
    [source, rule(effect + ';' + answer)],
  ] as const) {
    assert.throws(() => compileGo(declaration, implementation));
    assert.equal(Object.hasOwn(globalThis, marker), false);
  }
});

test('Go target enforces declared need codes and compiles increment transitions, invariants and Simulate', () => {
  const stockModel = {
    namespace: 'inventory',
    version: 1,
    objects: {
      bin: {
        free: { type: 'int' },
        reserved: { type: 'int' },
        requested: { type: 'int' },
        counted: { type: 'bool' },
      },
    },
    invariants: {
      bin: {
        nonNegative: ['free', 'reserved'],
        conserve: [['free', 'reserved']],
      },
    },
    decisions: {
      allocate: {
        on: 'bin',
        needs: {
          cycle_count: { missing: ['counted', 'free'], suppliedBy: 'warehouse_counter' },
        },
        answer: {
          confirmable: { type: 'int' },
          gap: { type: 'int' },
          missing_fact: { type: 'text' },
        },
        intents: {
          reserve_stock: { qty: { type: 'int' } },
        },
        transitions: {
          reserve_stock: {
            free: { sub: 'qty' },
            reserved: { add: 'qty' },
          },
        },
      },
    },
  } as const;
  const stockSource = declare(stockModel);
  const allocate = `export const allocate = ({ subject: s }, nowUs: number) => {
    if (!s.counted) return { kind: "need", code: "cycle_count", reason: "Verify physical count." };
    if (s.free < s.requested) {
      const confirmable = s.free;
      const gap = s.requested - confirmable;
      return {
        kind: "answer",
        value: { confirmable: confirmable, gap: gap, missing_fact: "replenishment_receipt" },
        reason: "Partial stock on hand."
      };
    }
    return { kind: "propose", intent: "reserve_stock", params: { qty: s.requested }, reason: "Reserve stock." };
  };`;
  const { go } = compileGo(stockSource, allocate);
  assert.match(go, /Missing:\[\]string\{"counted", "free"\}, SuppliedBy:"warehouse_counter"/);
  assert.match(go, /refuse\("invariant_violated"\)/);
  assert.match(go, /func Simulate\(s Input, clocksUs \[\]int64\) \[\]StepOutcome/);

  // Undeclared need code is rejected at Go compile time when needs is declared.
  const badNeed = allocate.replace('"cycle_count"', '"unlisted_need"');
  assert.throws(() => compileGo(stockSource, badNeed), /undeclared need code/);
});
