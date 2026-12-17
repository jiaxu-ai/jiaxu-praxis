import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, instantToUs, preview, modelDigest, type Grant } from '@jiaxu/modeling';
import { compile } from '@jiaxu/modeling/compiler';
import { demo, specification, grant, reading, inspect, at } from '../examples/first-article.ts';
import { model, digest, type Rules } from '../build/first-article/contract.ts';

const source = readFileSync(new URL('../examples/first-article.model.ts', import.meta.url), 'utf8');
// Test mutations target the canonical JSON of the model, independent of the author's formatting.
const literal = 'export default ' + JSON.stringify(model);
const input = { subject: reading, links: { specification_id: specification } };
const bound = { version: 'v1', decide: inspect };
const run = (facts: unknown, permit: Grant = grant) => preview(model, 'inspect', permit, at, facts, bound);
test('definition compiles reproducibly, fields drive both SQL and row types', () => {
  const built = compile(source);
  assert.deepEqual(compile('// harmless formatting\n' + source), built);
  assert.equal(built.digest, digest);
  assert.deepEqual(JSON.parse(built.ir).model, model);
  assert.match(built.sql, /FOREIGN KEY \(tenant_id, entity_id, "specification_id"\)/);
  const change = compile(
    literal.replace('"specification_id":', '"operation_no":{"type":"text"},"specification_id":'),
  );
  assert.notEqual(change.digest, digest);
  assert.match(change.sql, /"operation_no" text NOT NULL/);
  assert.match(change.types, /"operation_no"/);
});
test('forward and cyclic links compile after tables', () => {
  const cycle = compile(
    literal.replace('"specification":{', '"specification":{"reading_id":{"ref":"reading"},'),
  );
  assert.ok(cycle.sql.indexOf('ALTER TABLE') > cycle.sql.lastIndexOf('CREATE TABLE'));
});
for (const [title, from, to] of [
  ['missing object', '"ref":"specification"', '"ref":"other"'],
  ['reserved identity', '"drawing_ref":', '"tenant_id":'],
  ['duplicate key', '"drawing_ref":', '"drawing_ref":{"type":"int"},"drawing_ref":'],
  ['unsupported type', '"type":"text"', '"type":"number"'],
  ['undeclared evidence', '"via":["specification_id"]', '"via":["measured_on"]'],
  ['computed code', '"drawing_ref":{"type":"text"}', '"drawing_ref":getFields()'],
  ['effect binding', '"on":"reading"', '"on":"reading","execute":"external"'],
  ['a second statement', 'export default', 'throw Error("not executed"); export default'],
  ['unsafe SQL name', '"namespace":"machining"', '"namespace":"two words"'],
] as const)
  test('reject ' + title, () => {
    const changed = literal.replace(from, to);
    assert.notEqual(changed, literal);
    assert.throws(() => compile(changed));
  });
test('first article: include both tolerance edges, never confuse an item with a release', () => {
  for (const measured_um of [19990, 19991, 20000, 20010])
    assert.equal(demo({ ...reading, measured_um }).kind, 'answer');
  for (const measured_um of [19989, 20011]) assert.equal(demo({ ...reading, measured_um }).kind, 'propose');
  assert.equal(demo({ ...reading, measured_um: 0 }).kind, 'propose');
  assert.equal(demo({ ...reading, measured_um: null }).kind, 'need');
  assert.equal(demo({ ...reading, gauge_valid_at_measurement: null }).kind, 'need');
  assert.equal(demo({ ...reading, gauge_valid_at_measurement: false }).kind, 'deny');
  assert.equal(demo({ ...reading, feature: 'D07' }).kind, 'deny');
  assert.equal(demo({ ...reading, drawing_ref: 'DEMO-PLATE/B' }).kind, 'deny');
  assert.equal(demo(reading, { ...specification, upper_um: 19989 }).kind, 'deny');
});
test('replay is deterministic and does not change evidence', () => {
  const before = structuredClone(input);
  assert.deepEqual(demo(), demo());
  assert.deepEqual(
    demo().evidence.map((e) => e.object),
    ['reading', 'specification'],
  );
  assert.deepEqual(input, before);
});
test('missing or mismatched evidence never reaches a rule', () => {
  let calls = 0;
  for (const facts of [
    {},
    { ...input, links: {} },
    { ...input, links: { specification_id: { ...specification, id: 99 } } },
    { ...input, links: { specification_id: { ...specification, entity_id: 22 } } },
    { ...input, links: { specification_id: { ...specification, tenant_id: 20 } } },
    { ...input, subject: { ...reading, unexpected: 'private' } },
    { ...input, subject: { ...reading, measured_on: '2026-02-30' } },
    { ...input, subject: { ...reading, gauge_valid_at_measurement: 0 } },
  ]) {
    const verdict = preview(model, 'inspect', grant, at, facts, {
      version: 'v1',
      decide: (f, t) => {
        calls++;
        return inspect(f, t);
      },
    });
    assert.ok(verdict.kind === 'deny' || verdict.kind === 'need');
  }
  assert.equal(calls, 0);
});
test('deny wrong tenant, actor, model, object, expired grant or stale snapshot', () => {
  for (const patch of [
    { actor: '' },
    { tenant_id: 99 },
    { entity_id: 7 },
    { id: 12 },
    { version: 2 },
    { namespace: 'elsewhere' },
    { decision: 'lookup' },
    { expiresUs: at },
  ]) {
    assert.equal(run(input, { ...grant, ...patch }).kind, 'deny');
  }
  assert.equal(run(input, { ...grant, revision: 'r3' }).kind, 'need');
});

test('grant expiry rejects the first expired microsecond and accepts the last valid one', () => {
  const expiresUs = grant.expiresUs;
  for (const invalid of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '2000' as unknown as number,
  ]) {
    assert.equal(run(input, { ...grant, expiresUs: invalid }).kind, 'deny');
  }
  const before = preview(model, 'inspect', grant, expiresUs - 1, input, bound);
  assert.equal(before.kind, 'propose');
  assert.equal(before.trace?.evaluatedAtUs, expiresUs - 1);
  const lastValid = describe(model, 'inspect', grant, expiresUs - 1);
  assert.equal(lastValid?.decision, 'inspect');
  for (const nowUs of [expiresUs, expiresUs + 1, expiresUs - 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    const expired = preview(model, 'inspect', grant, nowUs, input, bound);
    assert.equal(expired.kind, 'deny');
    assert.equal(expired.code, 'not_authorized');
    assert.equal(expired.trace, null);
    assert.equal(describe(model, 'inspect', grant, nowUs), undefined);
  }
});
test('read-only decisions cannot propose and no result can supply executable fields', () => {
  const read = { ...grant, decision: 'lookup' };
  const { tenant_id, entity_id, id, revision, drawing_ref, feature } = reading;
  const facts = { subject: { tenant_id, entity_id, id, revision, drawing_ref, feature }, links: {} };
  const answer: Rules['lookup'] = ({ subject }) => {
    // @ts-expect-error not in this decision's projection
    void subject.measured_um;
    return { kind: 'answer', value: { feature: subject.feature }, reason: 'received' };
  };
  const result = preview(model, 'lookup', read, at, facts, { version: 'v1', decide: answer });
  assert.equal(result.kind, 'answer');
  assert.deepEqual(result.value, { feature });
  const extra = preview(
    model,
    'lookup',
    read,
    at,
    { subject: reading, links: {} },
    { version: 'v1', decide: answer },
  );
  assert.equal(extra.kind, 'deny');
  assert.equal(extra.code, 'invalid_subject_shape');
  // @ts-expect-error query has no declared intent
  const illegal: Rules['lookup'] = () => ({ kind: 'propose', intent: 'other', params: {}, reason: 'x' });
  assert.equal(preview(model, 'lookup', read, at, facts, { version: 'v1', decide: illegal }).kind, 'deny');
  const wrong: Rules['inspect'] = () => ({
    kind: 'propose',
    // @ts-expect-error this intent isn't declared
    intent: 'release_batch',
    reason: 'x',
    params: { measured_um: 1, feature: 'D03' },
  });
  assert.equal(preview(model, 'inspect', grant, at, input, { version: 'v1', decide: wrong }).kind, 'deny');
  assert.equal(
    preview(model, 'lookup', read, at, facts, {
      version: 'v1',
      decide: () => ({ kind: 'answer', value: { feature }, reason: 'ok', other: 300 }),
    }).kind,
    'deny',
  );
});
test('inputs are frozen copies', () => {
  preview(model, 'inspect', grant, at, input, {
    version: 'v1',
    decide: (facts, now) => {
      assert.ok(Object.isFrozen(facts.subject) && Object.isFrozen(facts.links.specification_id));
      assert.notEqual(facts.subject, reading);
      assert.notEqual(facts.links.specification_id, specification);
      assert.equal(Object.isFrozen(reading), false);
      return inspect(facts, now);
    },
  });
});

test('discovery exposes one granted capability without record values or handlers', () => {
  const query = describe(model, 'lookup', { ...grant, decision: 'lookup' }, at);
  assert.deepEqual(Object.keys(query?.objects ?? {}), ['reading']);
  assert.ok(query && !('intents' in query));
  assert.equal(describe(model, 'lookup', grant, at), undefined);
  assert.equal(describe(model, 'inspect', grant, grant.expiresUs), undefined);
  const description = describe(model, 'inspect', grant, at);
  assert.deepEqual(Object.keys(description?.intents ?? {}), ['request_remeasurement']);
  assert.deepEqual(Object.keys(query.objects.reading ?? {}).sort(), ['drawing_ref', 'feature']);
  assert.doesNotMatch(JSON.stringify(description), /DEMO-PLATE|demo-inspector|http:|operationId/);
});

test('future readings require verification in the example factory calendar', () => {
  const firstMinute = instantToUs('2026-12-14T16:00:00Z');
  assert.ok(firstMinute !== undefined);
  assert.equal(preview(model, 'inspect', grant, firstMinute - 1, input, bound).kind, 'need');
  assert.equal(preview(model, 'inspect', grant, firstMinute, input, bound).kind, 'propose');
  assert.equal(demo({ ...reading, measured_on: '2027-01-01', measured_um: 20000 }).kind, 'need');
});

test('two roles for one fixture must see consistent data and preserve both evidence paths', () => {
  const cell = {
    namespace: 'machining',
    version: 1,
    objects: {
      setup: { planned_id: { ref: 'fixture' }, actual_id: { ref: 'fixture' } },
      fixture: { label: { type: 'text' } },
    },
    decisions: { inspect: { on: 'setup', via: ['planned_id', 'actual_id'] } },
  } as const;
  const scope = { tenant_id: 12, entity_id: 3 };
  const subject = { ...scope, id: 73, revision: 'r2', planned_id: 9, actual_id: 9 };
  const fixture = { ...scope, id: 9, revision: 'v1', label: 'FIX-9' };
  let calls = 0;
  const check = (actual: typeof fixture) =>
    preview(
      cell,
      'inspect',
      { ...grant, modelDigest: modelDigest(cell) },
      at,
      { subject, links: { planned_id: fixture, actual_id: actual } },
      {
        version: 'v1',
        decide: () => {
          calls++;
          return { kind: 'answer', code: 'checked', reason: 'Checked.' };
        },
      },
    );
  for (const change of [{ revision: 'v2' }, { label: 'FIX-10' }]) {
    const result = check({ ...fixture, ...change });
    assert.equal(result.kind, 'need');
    assert.equal(result.kind, 'need');
    assert.equal(result.code, 'conflicting_evidence');
  }
  assert.equal(calls, 0);
  const result = check({ ...fixture });
  assert.equal(result.kind, 'answer');
  assert.deepEqual(result.evidence, [
    { ...scope, object: 'setup', via: null, id: 73, revision: 'r2' },
    { ...scope, object: 'fixture', via: 'planned_id', id: 9, revision: 'v1' },
    { ...scope, object: 'fixture', via: 'actual_id', id: 9, revision: 'v1' },
  ]);
});

test('a self reference cannot contradict the subject', () => {
  const m = {
    namespace: 'machining',
    version: 1,
    objects: { part: { parent_id: { ref: 'part' } } },
    decisions: { inspect: { on: 'part', via: ['parent_id'] } },
  } as const;
  const subject = { tenant_id: 12, entity_id: 3, id: 73, revision: 'r2', parent_id: 73 };
  const result = preview(
    m,
    'inspect',
    { ...grant, modelDigest: modelDigest(m) },
    at,
    { subject, links: { parent_id: { ...subject, revision: 'r1' } } },
    { version: 'v1', decide: () => assert.fail('inconsistent snapshot reached the rule') },
  );
  assert.equal(result.kind, 'need');
  assert.equal(result.code, 'conflicting_evidence');
});
