import assert from 'node:assert/strict';
import test from 'node:test';
import { describe, modelDigest, preview, validate, type Facts, type Key, type Model } from '@jiaxu/modeling';
import { model } from '../build/first-article/contract.ts';
import { at, grant, inspect, reading } from '../examples/first-article.ts';

const { tenant_id, entity_id, id, revision, feature, drawing_ref } = reading;
const lookup = { subject: { tenant_id, entity_id, id, revision, feature, drawing_ref }, links: {} };
const read = { ...grant, decision: 'lookup' };
const inspection = { version: 'v1', decide: inspect };

// Type-only counterexamples. A lookup has no measured dimension or linked specification.
function checkBinding(key: Key<typeof model>, facts: Facts<typeof model, Key<typeof model>>) {
  // @ts-expect-error the binding cannot widen the literal decision to include inspect
  preview(model, 'lookup', read, at, lookup, inspection);
  // @ts-expect-error inspect cannot handle every case of a dynamic decision
  preview(model, key, { ...grant, decision: key }, at, lookup, inspection);
  // @ts-expect-error the two projections have different subject fields
  void facts.subject.measured_um;
  // @ts-expect-error only inspect receives the specification
  void facts.links.specification_id;
}
void checkBinding;

test('a narrowed decision supplies only its own projection', () => {
  function dispatch(key: Key<typeof model>) {
    if (key === 'inspect') return preview(model, key, grant, at, lookup, inspection);
    return preview(model, key, read, at, lookup, {
      version: 'v1',
      decide: ({ subject }) => ({ kind: 'answer', value: { feature: subject.feature }, reason: 'Read.' }),
    });
  }
  assert.equal(dispatch('lookup').kind, 'answer');
  assert.equal(dispatch('inspect').kind, 'deny');
});

// A job refers to a shared drawing. Its site is visible even though the slot is withheld.
const job = {
  namespace: 'fabrication',
  version: 1,
  shared: ['drawing'],
  objects: {
    drawing: { title: { type: 'text' } },
    slot: { minutes: { type: 'int' } },
    job: {
      drawing_id: { ref: 'drawing' },
      site_id: { type: 'int' },
      slot_id: { ref: 'slot', entityField: 'site_id' },
      offset_um: { type: 'int' },
    },
  },
  decisions: {
    review: {
      on: 'job',
      via: ['drawing_id'],
      select: { job: ['drawing_id', 'site_id', 'offset_um'], drawing: [] },
    },
  },
} as const satisfies Model;
const review = { ...grant, namespace: job.namespace, decision: 'review', modelDigest: modelDigest(job) };
const subject = { tenant_id, entity_id, id, revision, drawing_id: 23, site_id: 2, offset_um: -1 };
const drawing = { tenant_id, id: 23, revision: 'd1' };

test('an explicit selection must cover the subject and every linked type', () => {
  const d = job.decisions.review;
  for (const select of [{}, { job: d.select.job }, { drawing: [] }, { ...d.select, slot: [] }]) {
    assert.throws(() => validate({ ...job, decisions: { review: { ...d, select } } }), /projection/);
  }
});

test('identity-only evidence excludes business fields and retains the shared identity', () => {
  const result = preview(
    job,
    'review',
    review,
    at,
    { subject, links: { drawing_id: drawing } },
    {
      version: 'v1',
      decide: ({ links }) => {
        // @ts-expect-error the linked drawing is projected to its identity
        void links.drawing_id.title;
        assert.deepEqual(links.drawing_id, drawing);
        return { kind: 'answer', code: 'identified', reason: 'Drawing identified.' };
      },
    },
  );
  assert.equal(result.kind, 'answer');
  const check = (drawing_id: unknown) =>
    preview(
      job,
      'review',
      review,
      at,
      { subject, links: { drawing_id } },
      {
        version: 'v1',
        decide: () => assert.fail('invalid evidence reached the rule'),
      },
    );
  const missing = check(null);
  assert.equal(missing.kind, 'need');
  assert.equal(missing.code, 'missing_reference');
  const extra = check({ ...drawing, title: 'Demo plate' });
  assert.equal(extra.kind, 'deny');
  assert.equal(extra.code, 'invalid_reference_shape');
});

test('discovery reports positive ID constraints without disclosing an omitted reference', () => {
  const description = describe(job, 'review', review, at);
  assert.ok(description);
  assert.deepEqual(description.objects.drawing, {});
  assert.deepEqual(description.positiveIntegers, {
    job: ['tenant_id', 'entity_id', 'id', 'drawing_id', 'site_id'],
    drawing: ['tenant_id', 'id'],
  });
  assert.doesNotMatch(JSON.stringify(description), /slot|title/);
  const invalid = { subject: { ...subject, site_id: 0 }, links: { drawing_id: drawing } };
  const result = preview(job, 'review', review, at, invalid, {
    version: 'v1',
    decide: () => assert.fail('invalid site reached the rule'),
  });
  assert.equal(result.kind, 'deny');
  assert.equal(result.code, 'invalid_subject_shape');
});
