import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  modelDigest,
  preview,
  reconcile,
  simulate,
  type Grant,
  type Model,
  type Rule,
} from '@jiaxu/modeling';
import { compileContract } from '@jiaxu/modeling/compiler';
import { compileGo } from '@jiaxu/modeling/go';

const dispatchModel = {
  namespace: 'shipment',
  version: 1,
  shared: ['certificate'],
  objects: {
    certificate: {
      active: { type: 'bool' },
      issuer: { type: 'text' },
    },
    lot: {
      available: { type: 'int' },
      quarantined: { type: 'bool' },
      warehouse_code: { type: 'text' },
    },
    review: {
      approved: { type: 'bool' },
      valid_until_us: { type: 'int' },
      notes: { type: 'text', nullable: true },
    },
    allocation: {
      certificate: { ref: 'certificate' },
      lot: { ref: 'lot' },
      review: { ref: 'review', nullable: true },
      free: { type: 'int' },
      reserved: { type: 'int' },
      requested: { type: 'int' },
      order_ref: { type: 'text' },
    },
  },
  invariants: {
    allocation: {
      nonNegative: ['free', 'reserved'],
      conserve: [['free', 'reserved']],
    },
  },
  decisions: {
    release: {
      on: 'allocation',
      via: ['certificate', 'lot', 'review'],
      select: {
        allocation: ['certificate', 'lot', 'review', 'free', 'reserved', 'requested'],
        certificate: [],
        lot: ['available', 'quarantined'],
        review: ['approved', 'valid_until_us'],
      },
      needs: {
        quality_review: {
          missing: ['review.approved', 'review.valid_until_us'],
          suppliedBy: 'quality_desk',
        },
      },
      answer: {
        confirmable: { type: 'int' },
        gap: { type: 'int' },
        certificate_revision: { type: 'text' },
      },
      intents: {
        stage_shipment: { qty: { type: 'int' } },
      },
      transitions: {
        stage_shipment: {
          free: { sub: 'qty' },
          reserved: { add: 'qty' },
        },
      },
    },
    stock_summary: {
      on: 'allocation',
      select: {
        allocation: ['free', 'reserved'],
      },
      answer: {
        total: { type: 'int' },
      },
    },
  },
} as const satisfies Model;

const dispatchSource = 'export default ' + JSON.stringify(dispatchModel) + ' as const;';

const releaseRuleSource = `export const release = ({ subject: s, links: l }, nowUs: number) => {
  if (l.lot.quarantined) {
    return { kind: 'deny', code: 'lot_quarantined', reason: 'Lot is under quarantine.' };
  }
  if (l.review === null || !l.review.approved || l.review.valid_until_us < nowUs) {
    return { kind: 'need', code: 'quality_review', reason: 'Current quality approval required.' };
  }
  if (s.requested <= 0) {
    return { kind: 'deny', code: 'invalid_request', reason: 'Requested quantity must be positive.' };
  }
  if (l.lot.available < s.requested || s.free < s.requested) {
    let_placeholder: {
    }
  }
  return { kind: 'propose', intent: 'stage_shipment', params: { qty: s.requested }, reason: 'Stage shipment.' };
};`.replace(
  `  if (l.lot.available < s.requested || s.free < s.requested) {
    let_placeholder: {
    }
  }`,
  `  if (l.lot.available < s.requested) {
    const gap = s.requested - l.lot.available;
    return {
      kind: 'answer',
      value: { confirmable: l.lot.available, gap: gap, certificate_revision: l.certificate.revision },
      reason: 'Lot quantity below request.',
    };
  }
  if (s.free < s.requested) {
    const gap = s.requested - s.free;
    return {
      kind: 'answer',
      value: { confirmable: s.free, gap: gap, certificate_revision: l.certificate.revision },
      reason: 'Free allocation below request.',
    };
  }`,
);

const summaryRuleSource = `export const stock_summary = ({ subject: s }, nowUs: number) => {
  const total = s.free + s.reserved;
  return { kind: 'answer', value: { total: total }, reason: 'Counted.' };
};`;

test('compileContract and compileGo compile multi-decision linked models with zero Go imports', () => {
  const contract = compileContract(dispatchSource);
  assert.equal(contract.digest, modelDigest(dispatchModel));
  assert.ok(contract.types.includes('"release"'));
  assert.ok(contract.types.includes('"stock_summary"'));

  const releaseArtifact = compileGo(dispatchSource, releaseRuleSource, 'release');
  const summaryArtifact = compileGo(dispatchSource, summaryRuleSource, 'stock_summary');
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  assert.equal(releaseArtifact.manifest.decision, 'release');
  assert.equal(summaryArtifact.manifest.decision, 'stock_summary');
  assert.equal(releaseArtifact.manifest.modelDigest, contract.digest);
  assert.equal(summaryArtifact.manifest.modelDigest, contract.digest);
  assert.equal(
    releaseArtifact.manifest.programDigest,
    sha(releaseArtifact.go.slice(releaseArtifact.go.indexOf('type Input struct'))),
  );
  assert.equal(
    summaryArtifact.manifest.programDigest,
    sha(summaryArtifact.go.slice(summaryArtifact.go.indexOf('type Input struct'))),
  );

  // Generated Go remains 100% zero-import pure Go for both linked and flat projected decisions.
  assert.doesNotMatch(releaseArtifact.go, /\bimport\b/);
  assert.doesNotMatch(summaryArtifact.go, /\bimport\b/);

  // Linked decision emits typed Links and <Name>Link structs with ID and Revision.
  assert.match(releaseArtifact.go, /Links Links `json:"links"`/);
  assert.match(releaseArtifact.go, /type Links struct \{/);
  assert.match(releaseArtifact.go, /Certificate \*CertificateLink `json:"certificate"`/);
  assert.match(releaseArtifact.go, /Lot \*LotLink `json:"lot"`/);
  assert.match(releaseArtifact.go, /Review \*ReviewLink `json:"review"`/);
  assert.match(releaseArtifact.go, /type CertificateLink struct \{\nID int64 `json:"id"`\nRevision string `json:"revision"`\n\}/);
  assert.match(releaseArtifact.go, /type LotLink struct \{/);
  assert.match(releaseArtifact.go, /type ReviewLink struct \{/);
  assert.match(releaseArtifact.go, /func Reconcile\(predicted, observed Input\) Reconciliation/);

  // Flat projected decision without via omits Links struct entirely (100% backward compatible).
  assert.doesNotMatch(summaryArtifact.go, /type Links struct/);
  assert.doesNotMatch(summaryArtifact.go, /`json:"links"`/);
  assert.match(summaryArtifact.go, /func Reconcile\(predicted, observed Input\) Reconciliation/);
});

test('compileGo enforces nullable-link narrowing before access and rejects unsafe link expressions', () => {
  const wrap = (body: string) =>
    `export const release = ({ subject: s, links: l }, nowUs: number) => {\n${body}\n};`;
  const okReturn = `return { kind: 'propose', intent: 'stage_shipment', params: { qty: s.requested }, reason: 'Ok.' };`;

  // Valid narrowing patterns: guard return, compound || guard, positive && guard, negated !== guard, null === l.review
  for (const validBody of [
    `if (l.review === null) return { kind: 'need', code: 'quality_review', reason: 'Missing.' };
     if (!l.review.approved) return { kind: 'need', code: 'quality_review', reason: 'Unapproved.' };
     const margin = l.review.valid_until_us - nowUs;
     if (margin < 0) return { kind: 'need', code: 'quality_review', reason: 'Expired.' };
     ${okReturn}`,
    `if (null === l.review || !l.review.approved || l.review.valid_until_us < nowUs) {
       return { kind: 'need', code: 'quality_review', reason: 'Need valid review.' };
     }
     const remainingUs = l.review.valid_until_us - nowUs;
     if (remainingUs < 10) return { kind: 'deny', code: 'closing_window', reason: 'Window closing.' };
     ${okReturn}`,
    `if (l.review !== null && l.review.approved && l.review.valid_until_us >= nowUs) {
       ${okReturn}
     }
     return { kind: 'need', code: 'quality_review', reason: 'Need valid review.' };`,
    `if (!(l.review !== null)) return { kind: 'need', code: 'quality_review', reason: 'Missing.' };
     if (!l.review.approved) return { kind: 'need', code: 'quality_review', reason: 'Unapproved.' };
     ${okReturn}`,
    `if (l.certificate.id < 1) return { kind: 'deny', code: 'bad_cert', reason: 'Invalid cert.' };
     ${okReturn}`,
  ]) {
    assert.doesNotThrow(() => compileGo(dispatchSource, wrap(validBody), 'release'), validBody);
  }

  // Unsafe nullable dereferences and invalid link expressions must be rejected at compile time.
  for (const [invalidBody, pattern] of [
    [`if (!l.review.approved) return { kind: 'deny', code: 'no', reason: 'No.' };\n${okReturn}`, /nullable link review/],
    [
      `if (l.review === null && l.review.approved) return { kind: 'deny', code: 'no', reason: 'No.' };\n${okReturn}`,
      /nullable link review/,
    ],
    [
      `if (l.review !== null || l.review.approved) return { kind: 'deny', code: 'no', reason: 'No.' };\n${okReturn}`,
      /nullable link review/,
    ],
    [
      `if (l.review !== null) { ${okReturn} }\nif (!l.review.approved) return { kind: 'deny', code: 'no', reason: 'No.' };\n${okReturn}`,
      /nullable link review/,
    ],
    [`if (l.review) { ${okReturn} }\n${okReturn}`, /boolean guard/],
    [`if (!l.review) { ${okReturn} }\n${okReturn}`, /negation/],
    [`if (l.lot === null) { ${okReturn} }\n${okReturn}`, /non-nullable link lot/],
    [`if (l.review == null) { ${okReturn} }\n${okReturn}`, /operator ==/],
    [`if (l.unknown.flag) { ${okReturn} }\n${okReturn}`, /unknown link unknown/],
    [`if (l.lot.warehouse_code === 'W1') { ${okReturn} }\n${okReturn}`, /unknown link field lot\.warehouse_code/],
    [`if (s.requested > 0) {\nconst l = 1;\n${okReturn}\n}\n${okReturn}`, /fresh const/],
  ] as const) {
    assert.throws(() => compileGo(dispatchSource, wrap(invalidBody), 'release'), pattern);
  }

  // Unprojected text field on a linked object is rejected when select is omitted.
  const unprojectedLinkModel = {
    namespace: 'shipment',
    version: 1,
    objects: {
      lot: { available: { type: 'int' }, note: { type: 'text' } },
      allocation: { lot: { ref: 'lot' }, requested: { type: 'int' } },
    },
    decisions: {
      check: {
        on: 'allocation',
        via: ['lot'],
        answer: { ok: { type: 'bool' } },
      },
    },
  };
  assert.throws(
    () =>
      compileGo(
        'export default ' + JSON.stringify(unprojectedLinkModel),
        `export const check = ({ subject: s, links: l }, nowUs: number) => {
          return { kind: 'answer', value: { ok: l.lot.available >= s.requested }, reason: 'Checked.' };
        };`,
      ),
    /lot\.note/,
  );
});

test('reconcile compares predicted post-state against observed receipts with exact safe deltas', () => {
  const releaseRule: Rule<typeof dispatchModel, 'release'> = ({ subject: s, links: l }, nowUs) => {
    if (l.lot.quarantined) {
      return { kind: 'deny', code: 'lot_quarantined', reason: 'Lot is under quarantine.' };
    }
    if (l.review === null || !l.review.approved || l.review.valid_until_us < nowUs) {
      return { kind: 'need', code: 'quality_review', reason: 'Current quality approval required.' };
    }
    return {
      kind: 'propose',
      intent: 'stage_shipment',
      params: { qty: s.requested },
      reason: 'Stage shipment.',
    };
  };

  const grant: Grant = {
    tenant_id: 1,
    entity_id: 2,
    id: 50,
    revision: 'a1',
    actor: 'dispatcher',
    namespace: 'shipment',
    version: 1,
    modelDigest: modelDigest(dispatchModel),
    ruleVersion: 'v1',
    decision: 'release',
    expiresUs: 10_000,
  };

  const snapshot = {
    subject: {
      tenant_id: 1,
      entity_id: 2,
      id: 50,
      revision: 'a1',
      certificate: 7,
      lot: 11,
      review: 22,
      free: 20,
      reserved: 5,
      requested: 6,
    },
    links: {
      certificate: { tenant_id: 1, id: 7, revision: 'cert-v3' },
      lot: { tenant_id: 1, entity_id: 2, id: 11, revision: 'lot-v1', available: 40, quarantined: false },
      review: {
        tenant_id: 1,
        entity_id: 2,
        id: 22,
        revision: 'rev-v1',
        approved: true,
        valid_until_us: 5_000,
      },
    },
  };

  const steps = simulate(dispatchModel, 'release', grant, [1_000], snapshot, {
    version: 'v1',
    decide: releaseRule,
  });
  const predicted = steps[0]!.next!;
  assert.deepEqual(
    { free: predicted.free, reserved: predicted.reserved },
    { free: 14, reserved: 11 },
  );

  // Authoritative receipt confirms exact match (even though observed row has advanced to revision a2).
  const observedExact = {
    ...predicted,
    revision: 'a2',
    order_ref: 'ORD-100',
  };
  const exactMatch = reconcile(
    dispatchModel,
    'allocation',
    predicted,
    observedExact,
    dispatchModel.decisions.release.select.allocation,
  );
  assert.equal(exactMatch.matched, true);
  assert.deepEqual(exactMatch.checked, ['certificate', 'lot', 'review', 'free', 'reserved', 'requested']);
  assert.deepEqual(exactMatch.drifts, []);
  assert.ok(Object.isFrozen(exactMatch));
  assert.ok(Object.isFrozen(exactMatch.checked));
  assert.ok(Object.isFrozen(exactMatch.drifts));

  // Short-pick receipt: warehouse only staged 4 units instead of 6 (free=16 vs 14 -> +2, reserved=9 vs 11 -> -2).
  const observedShortPick = {
    ...observedExact,
    free: 16,
    reserved: 9,
  };
  const shortPick = reconcile(
    dispatchModel,
    'allocation',
    predicted,
    observedShortPick,
    dispatchModel.decisions.release.select.allocation,
  );
  assert.equal(shortPick.matched, false);
  assert.deepEqual(shortPick.drifts, [
    { field: 'free', predicted: 14, observed: 16, delta: 2 },
    { field: 'reserved', predicted: 11, observed: 9, delta: -2 },
  ]);
  assert.ok(Object.isFrozen(shortPick.drifts[0]));

  // Rich scalar reconciliation: nullable ints, booleans, text, refs and UTC microsecond instant normalization.
  const receiptModel = {
    namespace: 'shipment',
    version: 1,
    objects: {
      receipt: {
        qty: { type: 'int' },
        variance: { type: 'int', nullable: true },
        sealed: { type: 'bool' },
        carrier_tag: { type: 'text' },
        recorded_at: { type: 'instant' },
        parent_receipt: { ref: 'receipt', nullable: true },
      },
    },
    decisions: {},
  } as const satisfies Model;

  // Equivalent UTC instants (+08:00 vs Z) normalize before comparison and do not produce false drift.
  const normalizedMatch = reconcile(
    receiptModel,
    'receipt',
    {
      qty: 10,
      variance: null,
      sealed: true,
      carrier_tag: 'CARRIER-A',
      recorded_at: '2026-12-15T10:00:00+08:00',
      parent_receipt: 1,
    },
    {
      qty: 10,
      variance: null,
      sealed: true,
      carrier_tag: 'CARRIER-A',
      recorded_at: '2026-12-15T02:00:00.000000Z',
      parent_receipt: 1,
    },
  );
  assert.equal(normalizedMatch.matched, true);
  assert.deepEqual(normalizedMatch.checked, [
    'carrier_tag',
    'parent_receipt',
    'qty',
    'recorded_at',
    'sealed',
    'variance',
  ]);

  // Overflowing delta (> MAX_SAFE_INTEGER) and nullable/bool/text/ref drifts omit delta cleanly.
  const max = Number.MAX_SAFE_INTEGER;
  const multiDrift = reconcile(
    receiptModel,
    'receipt',
    {
      qty: -max,
      variance: null,
      sealed: true,
      carrier_tag: 'CARRIER-A',
      recorded_at: '2026-12-15T02:00:00.000000Z',
      parent_receipt: 1,
    },
    {
      qty: max,
      variance: -3,
      sealed: false,
      carrier_tag: 'CARRIER-B',
      recorded_at: '2026-12-15T02:00:01.000000Z',
      parent_receipt: 2,
    },
  );
  assert.equal(multiDrift.matched, false);
  assert.deepEqual(multiDrift.drifts, [
    { field: 'carrier_tag', predicted: 'CARRIER-A', observed: 'CARRIER-B' },
    { field: 'parent_receipt', predicted: 1, observed: 2 },
    { field: 'qty', predicted: -max, observed: max },
    {
      field: 'recorded_at',
      predicted: '2026-12-15T02:00:00.000000Z',
      observed: '2026-12-15T02:00:01.000000Z',
    },
    { field: 'sealed', predicted: true, observed: false },
    { field: 'variance', predicted: null, observed: -3 },
  ]);

  // Malformed or missing fields in predicted or observed throw instead of silently skipping.
  assert.throws(() => reconcile(receiptModel, 'receipt', {}, {}), /Missing field/);
  assert.throws(
    () =>
      reconcile(
        receiptModel,
        'receipt',
        {
          qty: 2 ** 53,
          variance: null,
          sealed: true,
          carrier_tag: 'A',
          recorded_at: '2026-12-15T02:00:00Z',
          parent_receipt: null,
        },
        {
          qty: 1,
          variance: null,
          sealed: true,
          carrier_tag: 'A',
          recorded_at: '2026-12-15T02:00:00Z',
          parent_receipt: null,
        },
      ),
    /Invalid field value/,
  );
  assert.throws(
    () =>
      reconcile(
        receiptModel,
        'receipt',
        { qty: 1 },
        { qty: 1 },
        ['qty', 'qty'] as readonly ('qty')[],
      ),
    /Invalid reconciliation fields/,
  );

  // Verify preview() refuses conflicting same-type links identically to what Go emits.
  const dualLotModel = {
    namespace: 'shipment',
    version: 1,
    objects: {
      lot: { available: { type: 'int' } },
      pick: { primary_lot: { ref: 'lot' }, backup_lot: { ref: 'lot' }, qty: { type: 'int' } },
    },
    decisions: {
      verify_pick: { on: 'pick', via: ['primary_lot', 'backup_lot'], answer: { ok: { type: 'bool' } } },
    },
  } as const satisfies Model;
  const pickGrant: Grant = {
    ...grant,
    decision: 'verify_pick',
    modelDigest: modelDigest(dualLotModel),
  };
  const conflict = preview(
    dualLotModel,
    'verify_pick',
    pickGrant,
    1_000,
    {
      subject: { tenant_id: 1, entity_id: 2, id: 50, revision: 'a1', primary_lot: 9, backup_lot: 9, qty: 2 },
      links: {
        primary_lot: { tenant_id: 1, entity_id: 2, id: 9, revision: 'r1', available: 10 },
        backup_lot: { tenant_id: 1, entity_id: 2, id: 9, revision: 'r2', available: 10 },
      },
    },
    {
      version: 'v1',
      decide: () => ({ kind: 'answer', value: { ok: true }, reason: 'Checked.' }),
    },
  );
  assert.equal(conflict.kind, 'need');
  assert.equal(conflict.code, 'conflicting_evidence');
});
