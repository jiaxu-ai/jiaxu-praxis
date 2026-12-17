import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describe,
  instantToUs,
  normalizeRow,
  modelDigest,
  preview,
  validate,
  type Rule,
  type Model,
} from '@jiaxu/modeling';
import { compile, readModel } from '@jiaxu/modeling/compiler';
import { model, digest } from '../build/first-article/contract.ts';
import { grant, at, demo, inspect, reading, specification } from '../examples/first-article.ts';

test('hypotheses preserve the source references but have distinct replay inputs', () => {
  const baseline = demo();
  const changedReading = demo({ ...reading, measured_um: 20010 });
  const changedLimit = demo(reading, { ...specification, upper_um: 20011 });
  assert.equal(baseline.kind, 'propose');
  assert.deepEqual(baseline.params, { feature: 'D03', measured_um: 20011 });
  assert.equal(changedReading.kind, 'answer');
  assert.equal(changedReading.value.within_limits, true);
  assert.equal(changedLimit.kind, 'answer');
  assert.deepEqual(baseline.evidence, changedReading.evidence);
  assert.deepEqual(baseline.evidence, changedLimit.evidence);
  const runs = [baseline, changedReading, changedLimit];
  assert.equal(new Set(runs.map((r) => r.trace?.inputDigest)).size, 3);
  assert.ok(
    runs.every(
      (r) =>
        r.mode === 'simulation' &&
        r.trace?.modelDigest === digest &&
        r.trace.evaluatedAtUs === at &&
        r.trace.ruleVersion === grant.ruleVersion,
    ),
  );
  const sorted = Object.fromEntries(Object.entries(reading).reverse());
  const again = preview(
    model,
    'inspect',
    grant,
    at,
    { subject: sorted, links: { specification_id: specification } },
    { version: grant.ruleVersion, decide: inspect },
  );
  assert.deepEqual(again, baseline);
});

test('a same-version change of declaration or rule revision invalidates the old grant', () => {
  const changed = {
    ...model,
    decisions: { ...model.decisions, inspect: { ...model.decisions.inspect, intents: { other: {} } } },
  } as const;
  assert.notEqual(modelDigest(changed), digest);
  assert.equal(describe(changed, 'inspect', grant, at), undefined);
  const input = { subject: reading, links: { specification_id: specification } };
  for (const [m, version] of [
    [model, 'v2'],
    [changed, 'v1'],
  ] as const) {
    const r = preview(m, 'inspect', grant, at, input, {
      version,
      decide: () => assert.fail('stale binding reached the rule'),
    });
    assert.equal(r.kind, 'deny');
    assert.equal(r.trace, null);
    assert.deepEqual(r.evidence, []);
  }
});

const split = {
  namespace: 'dispatch',
  version: 1,
  objects: { batch: { units: { type: 'int' } } },
  decisions: {
    plan: {
      on: 'batch',
      answer: { remaining: { type: 'int' } },
      intents: {
        split_batch: { first: { type: 'int' }, second: { type: 'int' } },
        request_check: { station: { type: 'text' } },
      },
    },
  },
} as const satisfies Model;
type Plan = Rule<typeof split, 'plan'>;
const scope = { ...grant, namespace: 'dispatch', modelDigest: modelDigest(split), decision: 'plan' };
const batch = { tenant_id: 12, entity_id: 3, id: 73, revision: 'r2', units: 10 };
const plan = (decide: Plan, units = 10) =>
  preview(split, 'plan', scope, at, { subject: { ...batch, units }, links: {} }, { version: 'v1', decide });

test('a decision can name alternate proposals, each with its own payload', () => {
  const decide: Plan = ({ subject }) =>
    subject.units > 6
      ? {
          kind: 'propose',
          intent: 'split_batch',
          params: { first: 6, second: subject.units - 6 },
          reason: 'Review a split.',
        }
      : { kind: 'propose', intent: 'request_check', params: { station: 'A' }, reason: 'Verify the lot.' };
  const result = plan(decide);
  assert.equal(result.kind, 'propose');
  assert.equal(result.intent, 'split_batch');
  assert.equal(result.params.first + result.params.second, 10);
  assert.ok(Object.isFrozen(result.params));
  const second = plan(decide, 4);
  assert.equal(second.kind, 'propose');
  assert.equal(second.intent, 'request_check');
  assert.equal(second.params.station, 'A');
  const mismatch: Plan = () => ({
    kind: 'propose',
    intent: 'split_batch',
    // @ts-expect-error station cannot be submitted as a split
    params: { station: 'A' },
    reason: 'x',
  });
  assert.equal(plan(mismatch).kind, 'deny');
});

test('closed result shapes reject untrusted payloads, wrong intent and missing answer values', () => {
  const good = { kind: 'propose', intent: 'split_batch', params: { first: 6, second: 4 }, reason: 'Split' };
  for (const value of [
    { ...good, intent: 'other' },
    { ...good, execute: true },
    { ...good, params: null },
    ...[
      {},
      { first: 6, second: 4, extra: 1 },
      ...[NaN, Infinity, 6.1, '6', [], {}].map((first) => ({ first, second: 4 })),
    ].map((params) => ({ ...good, params })),
    { ...good, intent: 'request_check', params: { station: 'https://example.invalid/' } },
    { kind: 'need', reason: 'unclear' },
    { kind: 'answer', reason: 'ok' },
    { kind: 'answer', reason: 'ok', value: { remaining: '4' } },
  ]) {
    // The runtime still checks JavaScript callers that do not use the TS signatures.
    const result = plan((() => value) as unknown as Plan);
    assert.equal(result.kind, 'deny');
    assert.equal(result.code, 'invalid_result');
    assert.equal(result.trace, null);
  }
});

test('signed facts work while version literals must remain positive safe integers', () => {
  const sample = plan(
    ({ subject }) => ({ kind: 'answer', value: { remaining: subject.units }, reason: 'Measured delta.' }),
    -10,
  );
  assert.equal(sample.kind, 'answer');
  assert.equal(sample.value.remaining, -10);
  const declaration = (v: string) =>
    'export default {namespace:"demo",version:' + v + ',objects:{lot:{}},decisions:{}}';
  assert.throws(() => compile(declaration('-10')), /version/);
  for (const v of ['-0', '-(-1)', '1.5', '9007199254740992', '-(1+2)'])
    assert.throws(() => compile(declaration(v)));
});

test('database names are constrained by the SQL adapter, not by decision identifiers', () => {
  const d = { ...split, decisions: { pg_inspect: { on: 'batch' } } };
  assert.doesNotThrow(() => compile('export default ' + JSON.stringify(d)));
  const pg = 'export default ' + JSON.stringify({ ...d, namespace: 'pg_demo' });
  assert.doesNotThrow(() => readModel(pg));
  assert.throws(() => compile(pg), /PostgreSQL/);
});

test('model rejects invalid scope, nullability, projection and output declarations', () => {
  for (const change of [
    { shared: ['not_declared'] },
    { shared: ['reading'] },
    { shared: ['specification', 'specification'] },
    { decisions: { x: { on: 'reading', via: ['specification_id'], select: { reading: ['feature'] } } } },
    { decisions: { x: { on: 'reading', select: { specification: ['feature'] } } } },
    { decisions: { x: { on: 'reading', intents: { do_it: { x: { ref: 'reading' } } } } } },
    { decisions: { x: { on: 'reading', intents: {} } } },
    { decisions: { x: { on: 'reading', answer: {} } } },
    { objects: { x: { f: { ref: 'x', nullable: false } } } },
    { objects: { x: { f: { ref: 'x', entityField: 'a' }, a: { type: 'int', nullable: true } } } },
    { objects: { x: { f: { ref: 'x', entityField: 'missing' } } } },
    { shared: ['x'], objects: { x: {}, y: { f: { ref: 'x', entityField: 'a' }, a: { type: 'int' } } } },
  ])
    assert.throws(() => validate({ ...model, ...change }));
});

test('accept microsecond instants, normalize offsets and reject invalid precision', () => {
  const observations = {
    namespace: 'factory',
    version: 1,
    objects: { sample: { time: { type: 'instant' }, offset_um: { type: 'int' } } },
    decisions: {},
  } as const;
  const record = { tenant_id: 1, entity_id: 2, id: 3, revision: 'v1', offset_um: -10 };
  const normalize = (time: string) => normalizeRow(observations, 'sample', { ...record, time });
  const expected = '2026-12-15T15:59:59.999999Z';
  for (const value of [
    expected,
    '2026-12-15T23:59:59.999999+08:00',
    '2026-12-15T10:59:59.999999-05:00',
    '2026-12-15T15:59:59.999999+00:00',
  ])
    assert.equal(normalize(value)?.time, expected);
  for (const [value, canonical] of [
    ['2026-12-15T16:00:00Z', '2026-12-15T16:00:00.000000Z'],
    ['2026-12-15T15:59:59.0001Z', '2026-12-15T15:59:59.000100Z'],
    ['2026-12-15T15:59:59.5Z', '2026-12-15T15:59:59.500000Z'],
    ['2026-12-15T17:00:00.0005+08:00', '2026-12-15T09:00:00.000500Z'],
    ['2024-02-29T23:59:59.999999+08:00', '2024-02-29T15:59:59.999999Z'],
    ['2000-02-29T00:00:00Z', '2000-02-29T00:00:00.000000Z'],
    ['0001-01-01T00:00:00Z', '0001-01-01T00:00:00.000000Z'],
    ['9999-12-31T23:59:59.999999Z', '9999-12-31T23:59:59.999999Z'],
  ] as const)
    assert.equal(normalize(value)?.time, canonical, value);
  for (const value of [
    '2026-12-15T15:59:59.9999999Z',
    '2026-12-15T15:59:59.999999999Z',
    '2026-12-15T15:59:59.0000001Z',
    '2026-12-15T16:00:00+19:00',
    '2026-12-15T16:00:00+14:01',
    '2026-12-15T16:00:00-14:01',
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2026-12-15T16:00:00',
    '0000-01-01T00:00:00Z',
    '0001-01-01T00:00:00+01:00',
    '9999-12-31T23:59:59-01:00',
    '2026-12-15T24:00:00Z',
  ])
    assert.equal(normalize(value), undefined, value);
});

test('instantToUs returns UTC microsecond epochs and enforces the safe integer range', () => {
  assert.equal(instantToUs('1970-01-01T00:00:00Z'), 0);
  assert.equal(instantToUs('1970-01-01T00:00:00.000001Z'), 1);
  assert.equal(instantToUs('1969-12-31T23:59:59.999999Z'), -1);
  const base = instantToUs('2026-12-15T09:00:00.000000Z');
  assert.ok(base !== undefined);
  assert.equal(instantToUs('2026-12-15T09:00:00.000500Z'), base + 500);
  assert.equal(instantToUs('2026-12-15T09:00:00.0005Z'), base + 500);
  assert.equal(instantToUs('2026-12-15T17:00:00.000500+08:00'), base + 500);
  assert.equal(instantToUs('2026-12-15T09:00:00.000501Z'), base + 501);
  assert.equal(instantToUs('2026-12-15T09:00:00.0005000Z'), undefined);
  assert.equal(instantToUs('0001-01-01T00:00:00Z'), undefined);
  assert.equal(instantToUs('9999-12-31T23:59:59.999999Z'), undefined);
});

test('validity boundary distinguishes one microsecond and normalizes equivalent inputs', () => {
  const expiring = {
    namespace: 'expiry_demo',
    version: 1,
    objects: { promise: { valid_until: { type: 'instant' } } },
    decisions: { check: { on: 'promise', answer: { valid: { type: 'bool' } } } },
  } as const satisfies Model;
  const boundary = instantToUs('2026-12-15T09:00:00.000500Z');
  assert.ok(boundary !== undefined);
  const subject = {
    tenant_id: 1,
    entity_id: 2,
    id: 3,
    revision: 'v1',
    valid_until: '2026-12-15T17:00:00.000500+08:00',
  };
  const scope = {
    tenant_id: 1,
    entity_id: 2,
    id: 3,
    revision: 'v1',
    actor: 'demo',
    namespace: expiring.namespace,
    version: 1,
    decision: 'check',
    modelDigest: modelDigest(expiring),
    ruleVersion: 'v1',
    expiresUs: boundary + 1_000_000,
  };
  const decide: Rule<typeof expiring, 'check'> = ({ subject: promise }, nowUs) => {
    const validUntil = instantToUs(promise.valid_until);
    return {
      kind: 'answer',
      value: { valid: validUntil !== undefined && nowUs < validUntil },
      reason: 'Compare the current evaluation time with the validity cutoff.',
    };
  };
  const check = (nowUs: number, validUntil = subject.valid_until) =>
    preview(
      expiring,
      'check',
      scope,
      nowUs,
      { subject: { ...subject, valid_until: validUntil }, links: {} },
      { version: 'v1', decide },
    );
  for (const [nowUs, validUntil] of [
    [boundary - 1, subject.valid_until],
    [boundary, subject.valid_until],
    [boundary + 1, subject.valid_until],
    [boundary - 1, '2026-12-15T09:00:00.000499Z'],
    [boundary, '2026-12-15T09:00:00.000499Z'],
  ] as const) {
    const result = check(nowUs, validUntil);
    assert.equal(result.kind, 'answer');
    assert.equal(
      result.kind === 'answer' ? result.value.valid : undefined,
      nowUs < (instantToUs(validUntil) ?? Number.NaN),
    );
  }
  const before = check(boundary - 1);
  const at = check(boundary);
  const after = check(boundary + 1);
  assert.deepEqual(
    [
      before.kind === 'answer' && before.value.valid,
      at.kind === 'answer' && at.value.valid,
      after.kind === 'answer' && after.value.valid,
    ],
    [true, false, false],
  );
  assert.equal(at.trace?.evaluatedAtUs, boundary);
  const equivalent = check(boundary, '2026-12-15T09:00:00.000500Z');
  assert.equal(equivalent.kind === 'answer' && equivalent.value.valid, false);
  assert.equal(equivalent.trace?.inputDigest, at.trace?.inputDigest);
  const nextUs = check(boundary - 1, '2026-12-15T09:00:00.000501Z');
  assert.equal(nextUs.kind === 'answer' && nextUs.value.valid, true);
  assert.notEqual(nextUs.trace?.inputDigest, before.trace?.inputDigest);
});

test('row format errors are distinct from an identity mismatch or a business refusal', () => {
  const check = (s: unknown) =>
    preview(
      model,
      'inspect',
      grant,
      at,
      { subject: s, links: { specification_id: specification } },
      { version: 'v1', decide: inspect },
    );
  for (const [s, code] of [
    [{ ...reading, id: String(reading.id) }, 'invalid_subject_shape'],
    [{ ...reading, id: reading.id + 1 }, 'subject_mismatch'],
    [{ ...reading, feature: 'wrong' }, 'feature_mismatch'],
  ] as const) {
    const r = check(s);
    assert.equal(r.kind, 'deny');
    assert.equal(r.code, code);
    assert.equal(r.trace === null, code !== 'feature_mismatch');
  }
});

test('bounds can be carried as data without claiming individual traceability', () => {
  const m = {
    namespace: 'scope_demo',
    version: 1,
    objects: { lot: { made: { type: 'int' }, sampled: { type: 'int' }, shipped: { type: 'int' } } },
    decisions: { impact: { on: 'lot', answer: { minimum: { type: 'int' }, maximum: { type: 'int' } } } },
  } as const;
  const result = preview(
    m,
    'impact',
    { ...grant, namespace: m.namespace, decision: 'impact', modelDigest: modelDigest(m) },
    at,
    {
      subject: { tenant_id: 12, entity_id: 3, id: 73, revision: 'r2', made: 10, sampled: 4, shipped: 8 },
      links: {},
    },
    {
      version: 'v1',
      decide: ({ subject: { made, sampled, shipped } }) => {
        if (Math.min(made, sampled, shipped) < 0 || sampled > made || shipped > made)
          return { kind: 'deny', code: 'invalid_counts', reason: 'Inconsistent lot counts.' };
        return {
          kind: 'answer',
          value: { minimum: Math.max(0, sampled - (made - shipped)), maximum: Math.min(sampled, shipped) },
          reason: 'Possible overlap only.',
        };
      },
    },
  );
  assert.equal(result.kind, 'answer');
  assert.deepEqual(result.value, { minimum: 2, maximum: 4 });
});

test('feature identifiers containing colons are data, destinations are not allowed in proposals', () => {
  for (const feature of ['D:03', 'CTQ:OD17']) {
    const result = demo({ ...reading, feature }, { ...specification, feature });
    assert.equal(result.kind, 'propose');
    assert.equal(result.params.feature, feature);
  }
  for (const feature of [
    'https://example.invalid',
    '//example.invalid',
    'file:' + '/' + '/machine',
    'data:text/plain,sample',
  ]) {
    assert.equal(demo({ ...reading, feature }, { ...specification, feature }).kind, 'deny');
  }
});

test('equivalent declaration order gives a rule the same observable keys as generated code', () => {
  const length = { type: 'int' } as const;
  const m = {
    namespace: 'demo',
    version: 1,
    objects: { part: { radius_um: length, length_um: length } },
    decisions: { dimensions: { on: 'part' } },
  } as const;
  const reversed = { ...m, objects: { part: { length_um: length, radius_um: length } } };
  const permission = {
    ...grant,
    namespace: m.namespace,
    decision: 'dimensions',
    modelDigest: modelDigest(m),
  };
  const subject = { tenant_id: 12, entity_id: 3, id: 73, revision: 'r2', length_um: 3, radius_um: 4 };
  const read = (model: typeof m) =>
    preview(
      model,
      'dimensions',
      permission,
      at,
      { subject, links: {} },
      {
        version: 'v1',
        decide: ({ subject }) => ({ kind: 'answer', code: 'keys', reason: Object.keys(subject).join(',') }),
      },
    );
  const first = read(m);
  assert.equal(first.kind, 'answer');
  assert.deepEqual(first, read(reversed));
});

test('dynamic models preserve uncertainty instead of claiming every row has an entity', () => {
  const dynamic = readModel(
    'export default {namespace:"demo",version:1,shared:["spec"],objects:{spec:{required:{type:"bool"}}},decisions:{}}',
  );
  const row = normalizeRow(dynamic, 'spec', { tenant_id: 7, id: 1, revision: 's1', required: true });
  assert.ok(row);
  // @ts-expect-error runtime-defined rows can omit entity_id
  const entity: number = row.entity_id;
  assert.equal(entity, undefined);
  assert.equal(row.required, true);
});
