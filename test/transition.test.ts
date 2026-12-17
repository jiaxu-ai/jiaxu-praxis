import assert from 'node:assert/strict';
import test from 'node:test';
import { compile, compileContract } from '@jiaxu/modeling/compiler';
import { describe, modelDigest, preview, validate, type Model, type Rule } from '@jiaxu/modeling';
import { compileGo } from '@jiaxu/modeling/go';

const model = {
  namespace: 'workcell',
  version: 1,
  objects: { tool: { used: { type: 'int' }, ready: { type: 'bool' } } },
  decisions: {
    index: {
      on: 'tool',
      intents: { rotate: { next: { type: 'int' } } },
      transitions: { rotate: { used: 'next' } },
    },
  },
} as const satisfies Model;
const decide: Rule<typeof model, 'index'> = ({ subject: s }, nowUs) => {
  if (!s.ready) return { kind: 'need', code: 'setup', reason: 'Check setup.' };
  const next = s.used + 1;
  return { kind: 'propose', intent: 'rotate', params: { next: next }, reason: 'Preview one step.' };
};
const current = { tenant_id: 1, entity_id: 2, id: 3, revision: 'r1', used: 0, ready: true };
const grant = {
  ...current,
  actor: 'demo',
  modelDigest: modelDigest(model),
  namespace: model.namespace,
  decision: 'index',
  version: 1,
  ruleVersion: 'v1',
  expiresUs: 999,
};

test('a transition only changes the branch where the caller applies its validated projection', () => {
  const simulate = (subject: unknown) =>
    preview(model, 'index', grant, 1, { subject, links: {} }, { version: 'v1', decide });
  const first = simulate(current);
  assert.deepEqual(first.changes, { used: 1 });
  assert.ok(Object.isFrozen(first.changes));
  const second = simulate({ ...current, ...first.changes });
  assert.deepEqual(second.changes, { used: 2 });
  assert.equal(current.used, 0);
  assert.deepEqual(first, simulate(current));
  assert.notEqual(first.trace?.inputDigest, second.trace?.inputDigest);
  assert.equal(simulate({ ...current, ready: false }).changes, undefined);
  assert.equal(simulate({ ...current, used: Number.MAX_SAFE_INTEGER }).changes, undefined);
  assert.deepEqual(describe(model, 'index', grant, 1)?.transitions, model.decisions.index.transitions);
  const source = 'export default ' + JSON.stringify(model);
  const rule = 'export const index = ' + decide.toString();
  const generated = compileGo(source, rule);
  assert.ok(generated.go.includes('Changes:map[string]any{"used":'));
});

test('a proposal cannot rewrite identity, scope, links, hidden or incompatible fields', () => {
  const tool = {
    ...model.objects.tool,
    site: { type: 'int' },
    partner: { ref: 'tool', entityField: 'site' },
  };
  for (const [key, param] of [
    ['id', 'next'],
    ['site', 'next'],
    ['partner', 'next'],
    ['ready', 'next'],
    ['used', 'bad'],
  ]) {
    assert.throws(
      () =>
        validate({
          ...model,
          objects: { tool },
          decisions: {
            index: {
              ...model.decisions.index,
              transitions: { rotate: { [key!]: param } },
            },
          },
        }),
      /transition/,
    );
  }
  assert.throws(
    () =>
      validate({
        ...model,
        decisions: {
          index: {
            ...model.decisions.index,
            select: { tool: ['ready'] },
          },
        },
      }),
    /transition/,
  );
  assert.throws(
    () =>
      validate({
        ...model,
        decisions: {
          index: {
            ...model.decisions.index,
            transitions: { other: { used: 'next' } },
          },
        },
      }),
    /transition/,
  );
});

test('a non-SQL consumer can describe a coordinate named xmin', () => {
  const data = { ...model, objects: { tool: { ...model.objects.tool, xmin: { type: 'int' } } } };
  const src = 'export default ' + JSON.stringify(data);
  assert.ok(compileContract(src).types.includes('xmin'));
  assert.throws(() => compile(src), /PostgreSQL/);
});
