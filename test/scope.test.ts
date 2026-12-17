import assert from 'node:assert/strict';
import test from 'node:test';
import { modelDigest, preview, type Facts, type Grant, type Model, type Row } from '@jiaxu/modeling';

// Fictional work order: a tenant-wide drawing and a slot at a different plant.
const model = {
  namespace: 'fabrication',
  version: 1,
  shared: ['specification'],
  objects: {
    specification: { drawing: { type: 'text' } },
    slot: { minutes: { type: 'int' } },
    job: {
      specification_id: { ref: 'specification', nullable: true },
      site_id: { type: 'int' },
      slot_id: { ref: 'slot', entityField: 'site_id' },
    },
  },
  decisions: { review: { on: 'job', via: ['specification_id', 'slot_id'] } },
} as const satisfies Model;

const job: Row<typeof model, 'job'> = {
  tenant_id: 7,
  entity_id: 1,
  id: 10,
  revision: 'j1',
  specification_id: 21,
  site_id: 2,
  slot_id: 30,
};
const spec: Row<typeof model, 'specification'> = {
  tenant_id: 7,
  id: 21,
  revision: 'd1',
  drawing: 'DEMO-RING/A',
};
const slot: Row<typeof model, 'slot'> = {
  tenant_id: 7,
  entity_id: 2,
  id: 30,
  revision: 's1',
  minutes: 45,
};
const ref = { via: 'slot_id', entity_id: 2, id: 30, revision: 's1' };
const grant: Grant = {
  tenant_id: 7,
  entity_id: 1,
  id: 10,
  revision: 'j1',
  actor: 'demo-dispatcher',
  namespace: model.namespace,
  version: model.version,
  decision: 'review',
  expiresUs: 2_000_000,
  modelDigest: modelDigest(model),
  ruleVersion: 'v1',
  references: [ref],
};
const snapshot = { subject: job, links: { specification_id: spec, slot_id: slot } };

function stopBeforeRule(input: unknown, scope: Grant = grant) {
  return preview(model, 'review', scope, 1_000_000, input, {
    version: 'v1',
    decide: () => assert.fail('invalid scope or evidence reached the rule'),
  });
}

test('shared evidence has no entity and the authorized slot retains its actual plant', () => {
  const result = preview(model, 'review', grant, 1_000_000, snapshot, {
    version: 'v1',
    decide: () => ({ kind: 'answer', code: 'complete', reason: 'Review complete.' }),
  });
  assert.equal(result.kind, 'answer');
  const drawing = result.evidence.find((e) => e.via === 'specification_id');
  assert.ok(drawing);
  assert.equal(drawing.tenant_id, 7);
  assert.equal('entity_id' in drawing, false);
  assert.equal(result.evidence.find((e) => e.via === 'slot_id')?.entity_id, 2);
});

test('an unassigned drawing differs from a missing or mismatched linked record', () => {
  const subject = { ...job, specification_id: null };
  const links = { ...snapshot.links, specification_id: null };
  const empty: Facts<typeof model, 'review'> = { subject, links };
  const unassigned = preview(model, 'review', grant, 1_000_000, empty, {
    version: 'v1',
    decide: (facts) => {
      assert.equal(facts.links.specification_id, null);
      return { kind: 'need', code: 'spec_missing', reason: 'Assign a drawing.' };
    },
  });
  assert.equal(unassigned.kind, 'need');
  assert.equal(unassigned.code, 'spec_missing');
  const missing = stopBeforeRule({ subject: job, links });
  assert.equal(missing.kind, 'need');
  assert.equal(missing.code, 'missing_reference');
  const mismatch = stopBeforeRule({ subject, links: snapshot.links });
  assert.equal(mismatch.kind, 'deny');
  assert.equal(mismatch.code, 'reference_mismatch');
});

test('a foreign plant requires an exact scope grant even when the job names it', () => {
  const { references, ...local } = grant;
  assert.equal(stopBeforeRule(snapshot, local).kind, 'deny');
  for (const change of [{ entity_id: 3 }, { id: 31 }, { via: 'specification_id' }]) {
    assert.equal(stopBeforeRule(snapshot, { ...local, references: [{ ...ref, ...change }] }).kind, 'deny');
  }
  const stale = stopBeforeRule(snapshot, { ...local, references: [{ ...ref, revision: 's2' }] });
  assert.ok(stale.kind === 'deny' || stale.kind === 'need');
  assert.equal(stopBeforeRule({ ...snapshot, subject: { ...job, site_id: 3 } }).kind, 'deny');
});

test('neither a shared type nor a cross-plant grant crosses the tenant boundary', () => {
  for (const change of [
    { specification_id: { ...spec, tenant_id: 8 } },
    { slot_id: { ...slot, tenant_id: 8 } },
  ]) {
    const result = stopBeforeRule({ subject: job, links: { ...snapshot.links, ...change } });
    assert.equal(result.kind, 'deny');
    assert.deepEqual(result.evidence, []);
  }
});

test('a projected site identifier remains positive even if the reference is not selected', () => {
  const projected = {
    ...model,
    decisions: { review: { on: 'job', select: { job: ['site_id'] } } },
  } as const;
  const scoped = { ...grant, modelDigest: modelDigest(projected) };
  for (const site_id of [-1, 0, 2]) {
    const subject = { tenant_id: 7, entity_id: 1, id: 10, revision: 'j1', site_id };
    const result = preview(
      projected,
      'review',
      scoped,
      1_000_000,
      { subject, links: {} },
      {
        version: 'v1',
        decide: () => ({ kind: 'answer', code: 'checked', reason: 'Checked.' }),
      },
    );
    assert.equal(result.kind, site_id > 0 ? 'answer' : 'deny');
  }
});
