import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  count,
  describe,
  digestOf,
  effectiveInvariants,
  modelDigest,
  preview,
  projectBoundRow,
  reconcile,
  simulate,
  sum,
  validate,
  type Facts,
  type Grant,
  type Model,
  type Rule,
} from '@jiaxu/modeling';
import { compile, compileContract, readModel } from '@jiaxu/modeling/compiler';
import { compileGo } from '@jiaxu/modeling/go';

function grantFor<M extends Model>(
  model: M,
  decision: string,
  overrides: Partial<Grant> = {},
): Grant {
  return {
    tenant_id: 1,
    entity_id: 2,
    id: 10,
    revision: 'lot-r1',
    actor: 'planner',
    namespace: model.namespace,
    version: model.version,
    modelDigest: modelDigest(model),
    ruleVersion: 'v1',
    decision,
    expiresUs: 1_000_000,
    ...overrides,
  };
}

test('invariants.bounds validates bounds, merges object and decision limits, and enforces range post-states', () => {
  const thermalModel = {
    namespace: 'workcell',
    version: 1,
    objects: {
      chamber: {
        setpoint_c: { type: 'int' },
        trim_c: { type: 'int' },
        label: { type: 'text' },
        optional_c: { type: 'int', nullable: true },
        armed: { type: 'bool' },
      },
    },
    invariants: {
      chamber: {
        bounds: {
          setpoint_c: { min: -40, max: 200 },
          trim_c: { min: -20 },
        },
      },
    },
    decisions: {
      adjust: {
        on: 'chamber',
        select: { chamber: ['setpoint_c', 'trim_c', 'armed'] },
        invariants: {
          bounds: {
            // Tightens object [-40, 200] to [10, 120] and adds upper bound 15 to trim_c [-20, 15].
            setpoint_c: { min: 10, max: 120 },
            trim_c: { max: 15 },
          },
        },
        intents: {
          shift: { delta_setpoint: { type: 'int' }, next_trim: { type: 'int' } },
        },
        transitions: {
          shift: {
            setpoint_c: { add: 'delta_setpoint' },
            trim_c: 'next_trim',
          },
        },
      },
      inspect_label: {
        // Read-only decision may omit bounded fields from select.
        on: 'chamber',
        select: { chamber: ['label'] },
        answer: { label: { type: 'text' } },
      },
    },
  } as const satisfies Model;

  const merged = effectiveInvariants(thermalModel, thermalModel.decisions.adjust);
  assert.deepEqual(merged, {
    bounds: {
      setpoint_c: { min: 10, max: 120 },
      trim_c: { min: -20, max: 15 },
    },
  });

  const grant = grantFor(thermalModel, 'adjust', { revision: 'c1' });
  const info = describe(thermalModel, 'adjust', grant, 100);
  assert.deepEqual(info?.invariants, merged);

  const tryShift = (setpoint_c: number, trim_c: number, delta_setpoint: number, next_trim: number) =>
    preview(
      thermalModel,
      'adjust',
      grant,
      100,
      {
        subject: {
          tenant_id: 1,
          entity_id: 2,
          id: 10,
          revision: 'c1',
          setpoint_c,
          trim_c,
          armed: true,
        },
        links: {},
      },
      {
        version: 'v1',
        decide: () => ({
          kind: 'propose',
          intent: 'shift' as const,
          params: { delta_setpoint, next_trim },
          reason: 'Adjust chamber.',
        }),
      },
    );

  // Exact lower and upper merged boundaries succeed.
  const atLower = tryShift(25, 0, -15, -20);
  assert.equal(atLower.kind, 'propose');
  assert.deepEqual(atLower.changes, { setpoint_c: 10, trim_c: -20 });

  const atUpper = tryShift(100, 0, 20, 15);
  assert.equal(atUpper.kind, 'propose');
  assert.deepEqual(atUpper.changes, { setpoint_c: 120, trim_c: 15 });

  // Crossing decision-tightened min (9 < 10, even though >= object min -40) refuses as invariant_violated.
  const belowMin = tryShift(25, 0, -16, 0);
  assert.equal(belowMin.kind, 'deny');
  assert.equal(belowMin.code, 'invariant_violated');
  assert.equal(belowMin.changes, undefined);
  assert.equal(belowMin.trace, null);

  // Crossing decision-tightened max (121 > 120), object min (-21 < -20), or decision max (16 > 15) refuses.
  for (const [sp, tr, dSp, nTr] of [
    [100, 0, 21, 0],
    [50, 0, 0, -21],
    [50, 0, 0, 16],
  ] as const) {
    const res = tryShift(sp, tr, dSp, nTr);
    assert.equal(res.kind, 'deny');
    assert.equal(res.code, 'invariant_violated');
    assert.equal(res.changes, undefined);
  }

  // Multi-step simulate halts cleanly when step 2 exceeds max bound, leaving step 1 state intact.
  const stepRule: Rule<typeof thermalModel, 'adjust'> = () => ({
    kind: 'propose',
    intent: 'shift',
    params: { delta_setpoint: 40, next_trim: 0 },
    reason: 'Step up 40C.',
  });
  const steps = simulate(
    thermalModel,
    'adjust',
    grant,
    [100, 200, 300, 400],
    {
      subject: { tenant_id: 1, entity_id: 2, id: 10, revision: 'c1', setpoint_c: 30, trim_c: 0, armed: true },
      links: {},
    },
    { version: 'v1', decide: stepRule },
  );
  assert.equal(steps.length, 3);
  assert.deepEqual(steps[0]?.decision.changes, { setpoint_c: 70, trim_c: 0 });
  assert.deepEqual(steps[1]?.decision.changes, { setpoint_c: 110, trim_c: 0 });
  assert.equal(steps[2]?.decision.kind, 'deny');
  if (steps[2]?.decision.kind === 'deny') {
    assert.equal(steps[2].decision.code, 'invariant_violated');
  }
  assert.equal(steps[2]?.next?.setpoint_c, 110);

  // readModel parses negative literal bounds cleanly.
  const parsed = readModel(`export default {
    namespace: 'workcell',
    version: 1,
    objects: { chamber: { setpoint_c: { type: 'int' } } },
    invariants: { chamber: { bounds: { setpoint_c: { min: -40, max: 0 } } } },
    decisions: {},
  };`);
  assert.deepEqual(parsed.invariants?.chamber?.bounds?.setpoint_c, { min: -40, max: 0 });

  // Invalid bounds and contradictory object + decision bounds are rejected at validation time.
  for (const badBounds of [
    {},
    { setpoint_c: {} },
    { setpoint_c: { min: 50, max: 49 } },
    { setpoint_c: { min: 1.5 } },
    { setpoint_c: { max: 2 ** 53 } },
    { setpoint_c: { min: Number.NaN } },
    { setpoint_c: { min: 0, step: 5 } },
    { label: { min: 0 } },
    { optional_c: { min: 0 } },
    { armed: { max: 1 } },
    { unknown_field: { min: 0 } },
  ]) {
    assert.throws(() =>
      validate({
        namespace: 'workcell',
        version: 1,
        objects: thermalModel.objects,
        invariants: { chamber: { bounds: badBounds } },
        decisions: {},
      }),
    );
  }

  // Contradictory object-level [60, 200] vs decision-level [-10, 50] is rejected.
  assert.throws(
    () =>
      validate({
        namespace: 'workcell',
        version: 1,
        objects: { chamber: { setpoint_c: { type: 'int' } } },
        invariants: { chamber: { bounds: { setpoint_c: { min: 60, max: 200 } } } },
        decisions: {
          adjust: {
            on: 'chamber',
            invariants: { bounds: { setpoint_c: { min: -10, max: 50 } } },
          },
        },
      }),
    /Incompatible bounds/,
  );

  // Transitioning decision hiding a bounded field via select is rejected.
  assert.throws(
    () =>
      validate({
        namespace: 'workcell',
        version: 1,
        objects: { chamber: { setpoint_c: { type: 'int' }, trim_c: { type: 'int' } } },
        invariants: { chamber: { bounds: { trim_c: { min: -10, max: 10 } } } },
        decisions: {
          adjust: {
            on: 'chamber',
            select: { chamber: ['setpoint_c'] },
            intents: { set: { v: { type: 'int' } } },
            transitions: { set: { setpoint_c: 'v' } },
          },
        },
      }),
    /Invalid invariant field: trim_c/,
  );
});

const cleanLotModel = {
  namespace: 'inventory',
  version: 1,
  shared: ['catalog_item'],
  objects: {
    catalog_item: {
      active: { type: 'bool' },
      part_code: { type: 'text' },
    },
    lot: {
      catalog_id: { ref: 'catalog_item' },
      pinned_reservation: { ref: 'reservation', nullable: true },
      on_hand: { type: 'int' },
      allocated: { type: 'int' },
      requested: { type: 'int' },
      max_reservations: { type: 'int' },
      bin_code: { type: 'text' },
    },
    reservation: {
      lot_id: { ref: 'lot' },
      qty: { type: 'int' },
      expedited: { type: 'bool' },
      requester_note: { type: 'text', nullable: true },
    },
  },
  bindings: {
    catalog_item: {
      source: 'master.catalog_item_v1',
      scope: 'tenant',
      asOf: 'published_at',
      fields: {
        active: 'is_active',
        part_code: 'sku_code',
      },
    },
    lot: {
      source: 'inventory.lot_balance_v1',
      scope: 'entity',
      asOf: 'snapshot_at_us',
      fields: {
        catalog_id: 'catalog_item_id',
        pinned_reservation: 'pinned_res_id',
        on_hand: 'balance.on_hand_qty',
        allocated: 'balance.allocated_qty',
        requested: 'request_qty',
        max_reservations: 'max_active_lines',
        bin_code: 'storage_bin',
      },
    },
    reservation: {
      source: 'inventory.active_reservation_v1',
      scope: 'entity',
      asOf: 'captured_at_us',
      fields: {
        lot_id: 'parent_lot_id',
        qty: 'reserved_qty',
        expedited: 'is_expedited',
        requester_note: 'memo_text',
      },
    },
  },
  invariants: {
    lot: {
      bounds: {
        allocated: { min: 0, max: 100 },
      },
    },
  },
  decisions: {
    reserve_from_lot: {
      on: 'lot',
      via: ['catalog_id', 'pinned_reservation'],
      select: {
        lot: ['catalog_id', 'pinned_reservation', 'on_hand', 'allocated', 'requested', 'max_reservations'],
        catalog_item: ['active'],
        reservation: ['lot_id', 'qty', 'expedited'],
      },
      collections: {
        reservations: { of: 'reservation', via: 'lot_id' },
      },
      answer: {
        active_lines: { type: 'int' },
        committed: { type: 'int' },
        confirmable: { type: 'int' },
        gap: { type: 'int' },
      },
      intents: {
        commit_allocation: { qty: { type: 'int' } },
      },
      transitions: {
        commit_allocation: {
          allocated: { add: 'qty' },
        },
      },
    },
    bin_lookup: {
      on: 'lot',
      select: { lot: ['bin_code'] },
      answer: { bin_code: { type: 'text' } },
    },
  },
} as const satisfies Model;

// Static TypeScript contract checks for Facts<M, K>, count() and sum().
function checkStaticCollectionTypes(
  withCols: Facts<typeof cleanLotModel, 'reserve_from_lot'>,
  withoutCols: Facts<typeof cleanLotModel, 'bin_lookup'>,
) {
  const n: number = count(withCols.collections.reservations);
  const s: number = sum(withCols.collections.reservations, 'qty');
  // @ts-expect-error boolean field cannot be summed
  sum(withCols.collections.reservations, 'expedited');
  // @ts-expect-error revision string cannot be summed
  sum(withCols.collections.reservations, 'revision');
  // @ts-expect-error unprojected field cannot be summed
  sum(withCols.collections.reservations, 'requester_note');
  // @ts-expect-error decision without collections does not expose collections
  void withoutCols.collections;
  const plainFacts: Facts<typeof cleanLotModel, 'bin_lookup'> = {
    subject: withoutCols.subject,
    links: {},
  };
  void n;
  void s;
  void plainFacts;
}
void checkStaticCollectionTypes;

const reserveRule: Rule<typeof cleanLotModel, 'reserve_from_lot'> = (
  { subject: s, links: l, collections: c },
) => {
  if (!l.catalog_id.active) {
    return { kind: 'deny', code: 'catalog_inactive', reason: 'Catalog item is inactive.' };
  }
  const activeLines = count(c.reservations);
  const committed = sum(c.reservations, 'qty');
  if (activeLines >= s.max_reservations) {
    return { kind: 'deny', code: 'line_limit_reached', reason: 'Maximum reservation lines reached.' };
  }
  const remaining = s.on_hand - committed;
  if (remaining < s.requested) {
    const confirmable = remaining > 0 ? remaining : 0;
    return {
      kind: 'answer',
      value: {
        active_lines: activeLines,
        committed,
        confirmable,
        gap: s.requested - confirmable,
      },
      reason: 'Competing reservations leave insufficient free stock.',
    };
  }
  return {
    kind: 'propose',
    intent: 'commit_allocation',
    params: { qty: s.requested },
    reason: 'Commit allocation against complete reservation set.',
  };
};

test('collections enforce set-completeness gate, FK/revision integrity, evidence witnesses and safe aggregations', () => {
  const grant = grantFor(cleanLotModel, 'reserve_from_lot');
  const subject = {
    tenant_id: 1,
    entity_id: 2,
    id: 10,
    revision: 'lot-r1',
    catalog_id: 5,
    pinned_reservation: null,
    on_hand: 30,
    allocated: 12,
    requested: 10,
    max_reservations: 4,
  };
  const catalog = { tenant_id: 1, id: 5, revision: 'cat-r1', active: true };
  const resItem = (id: number, qty: number, revision = `res-r${id}`, lot_id = 10) => ({
    tenant_id: 1,
    entity_id: 2,
    id,
    revision,
    lot_id,
    qty,
    expedited: false,
  });

  // 1. Complete set with two reservations totaling 12 -> 30 - 12 = 18 >= 10 -> proposes commit_allocation.
  const ok = preview(
    cleanLotModel,
    'reserve_from_lot',
    grant,
    500,
    {
      subject,
      links: { catalog_id: catalog, pinned_reservation: null },
      collections: {
        reservations: {
          complete: true,
          items: [resItem(101, 7), resItem(102, 5)],
        },
      },
    },
    { version: 'v1', decide: reserveRule },
  );
  assert.equal(ok.kind, 'propose');
  assert.deepEqual(ok.changes, { allocated: 22 });
  assert.deepEqual(ok.evidence, [
    { object: 'lot', via: null, tenant_id: 1, entity_id: 2, id: 10, revision: 'lot-r1' },
    { object: 'catalog_item', via: 'catalog_id', tenant_id: 1, id: 5, revision: 'cat-r1' },
    { object: 'reservation', via: 'reservations', tenant_id: 1, entity_id: 2, id: 101, revision: 'res-r101' },
    { object: 'reservation', via: 'reservations', tenant_id: 1, entity_id: 2, id: 102, revision: 'res-r102' },
  ]);

  // 2. Competing reservations leave only 6 confirmable out of 10 -> returns gap answer.
  const partial = preview(
    cleanLotModel,
    'reserve_from_lot',
    grant,
    500,
    {
      subject,
      links: { catalog_id: catalog, pinned_reservation: null },
      collections: {
        reservations: {
          complete: true,
          items: [resItem(101, 15), resItem(102, 9)],
        },
      },
    },
    { version: 'v1', decide: reserveRule },
  );
  assert.equal(partial.kind, 'answer');
  if (partial.kind === 'answer') {
    assert.deepEqual(partial.value, { active_lines: 2, committed: 24, confirmable: 6, gap: 4 });
  }

  // 3. Consistent same-ID witness across links.pinned_reservation and collections.reservations succeeds.
  const pinnedSubject = { ...subject, pinned_reservation: 101 };
  const sharedWitness = resItem(101, 7);
  const consistentPinned = preview(
    cleanLotModel,
    'reserve_from_lot',
    grant,
    500,
    {
      subject: pinnedSubject,
      links: { catalog_id: catalog, pinned_reservation: sharedWitness },
      collections: {
        reservations: { complete: true, items: [sharedWitness, resItem(102, 5)] },
      },
    },
    { version: 'v1', decide: reserveRule },
  );
  assert.equal(consistentPinned.kind, 'propose');

  // 4. Preflight gates MUST stop before invoking the rule callback.
  let ruleCalls = 0;
  const mustNotRun = (input: unknown) =>
    preview(cleanLotModel, 'reserve_from_lot', grant, 500, input, {
      version: 'v1',
      decide: (f, t) => {
        ruleCalls++;
        return reserveRule(f, t);
      },
    });

  // Set-Completeness Gate: complete === false -> need / incomplete_set (both non-empty and empty).
  for (const items of [[resItem(101, 7)], []]) {
    const incomplete = mustNotRun({
      subject,
      links: { catalog_id: catalog, pinned_reservation: null },
      collections: { reservations: { complete: false, items } },
    });
    assert.equal(incomplete.kind, 'need');
    assert.equal(incomplete.code, 'incomplete_set');
    assert.equal(incomplete.reason, 'incomplete_set');
    assert.equal(incomplete.trace, null);
    assert.deepEqual(incomplete.evidence, []);
  }

  // Missing top-level collections envelope -> need / invalid_snapshot; extra collections on non-collection decision -> need / invalid_snapshot.
  const missingTop = mustNotRun({ subject, links: { catalog_id: catalog, pinned_reservation: null } });
  assert.equal(missingTop.kind, 'need');
  assert.equal(missingTop.code, 'invalid_snapshot');

  const extraTop = preview(
    cleanLotModel,
    'bin_lookup',
    grantFor(cleanLotModel, 'bin_lookup'),
    500,
    {
      subject: { tenant_id: 1, entity_id: 2, id: 10, revision: 'lot-r1', bin_code: 'A-01' },
      links: {},
      collections: {},
    },
    {
      version: 'v1',
      decide: ({ subject: s }) => ({ kind: 'answer', value: { bin_code: s.bin_code }, reason: 'Read.' }),
    },
  );
  assert.equal(extraTop.kind, 'need');
  assert.equal(extraTop.code, 'invalid_snapshot');

  // Container shape errors, FK mismatch, duplicate identical ID in same set, and malformed item fields -> deny / invalid_reference_shape.
  for (const badCollections of [
    {},
    { reservations: null },
    { reservations: { complete: 'yes', items: [] } },
    { reservations: { complete: true, items: null } },
    { reservations: { complete: true, items: [], extra: 1 } },
    { reservations: { complete: true, items: [] }, other: { complete: true, items: [] } },
    { reservations: { complete: true, items: [resItem(101, 5, 'res-r101', 999)] } }, // FK lot_id !== subject.id
    { reservations: { complete: true, items: [resItem(0, 5)] } }, // id <= 0
    { reservations: { complete: true, items: [resItem(101, 5, '   ')] } }, // blank revision
    { reservations: { complete: true, items: [resItem(101, 2 ** 53)] } }, // unsafe int
    { reservations: { complete: true, items: [resItem(101, 5), resItem(101, 5)] } }, // duplicate primary key in same set
  ]) {
    const res = mustNotRun({
      subject,
      links: { catalog_id: catalog, pinned_reservation: null },
      collections: badCollections,
    });
    assert.equal(res.kind, 'deny');
    assert.equal(res.code, 'invalid_reference_shape');
  }

  // Conflicting revision or field across items or between links and collections -> need / conflicting_evidence.
  const conflictInSet = mustNotRun({
    subject,
    links: { catalog_id: catalog, pinned_reservation: null },
    collections: {
      reservations: {
        complete: true,
        items: [resItem(101, 5, 'res-r1'), resItem(101, 5, 'res-r2')],
      },
    },
  });
  assert.equal(conflictInSet.kind, 'need');
  assert.equal(conflictInSet.code, 'conflicting_evidence');

  const conflictWithLink = mustNotRun({
    subject: pinnedSubject,
    links: { catalog_id: catalog, pinned_reservation: resItem(101, 5, 'res-r1') },
    collections: {
      reservations: {
        complete: true,
        items: [resItem(101, 5, 'res-r2')],
      },
    },
  });
  assert.equal(conflictWithLink.kind, 'need');
  assert.equal(conflictWithLink.code, 'conflicting_evidence');

  // Tenant or entity scope mismatch on collection item -> deny / reference_mismatch.
  for (const badScopeItem of [
    { ...resItem(101, 5), tenant_id: 99 },
    { ...resItem(101, 5), entity_id: 99 },
  ]) {
    const res = mustNotRun({
      subject,
      links: { catalog_id: catalog, pinned_reservation: null },
      collections: { reservations: { complete: true, items: [badScopeItem] } },
    });
    assert.equal(res.kind, 'deny');
    assert.equal(res.code, 'reference_mismatch');
  }

  assert.equal(ruleCalls, 0);

  // Safe-integer overflow in sum() (both final and intermediate partial sum!) -> deny / invalid_result.
  const max = Number.MAX_SAFE_INTEGER;
  for (const overflowItems of [
    [resItem(101, max), resItem(102, 1)],
    [resItem(101, max), resItem(102, 2), resItem(103, -2)],
    [resItem(101, -max), resItem(102, -1)],
  ]) {
    const res = preview(
      cleanLotModel,
      'reserve_from_lot',
      grant,
      500,
      {
        subject,
        links: { catalog_id: catalog, pinned_reservation: null },
        collections: { reservations: { complete: true, items: overflowItems } },
      },
      { version: 'v1', decide: reserveRule },
    );
    assert.equal(res.kind, 'deny');
    assert.equal(res.code, 'invalid_result');
  }
  assert.throws(() => sum({ items: [{ qty: max }, { qty: 1 }] }, 'qty'), RangeError);
});

test('validate rejects malformed collection declarations and missing back-reference projections', () => {
  const baseObjects = {
    lot: { free: { type: 'int' } },
    order: { total: { type: 'int' } },
    reservation: {
      lot_id: { ref: 'lot' },
      order_id: { ref: 'order' },
      site_id: { type: 'int' },
      cross_lot_id: { ref: 'lot', entityField: 'site_id' },
      qty: { type: 'int' },
    },
  } as const;

  for (const badDecision of [
    { on: 'lot', collections: {} },
    { on: 'lot', collections: { BadName: { of: 'reservation', via: 'lot_id' } } },
    { on: 'lot', collections: { reservations: { of: 'unknown', via: 'lot_id' } } },
    { on: 'lot', collections: { reservations: { of: 'reservation', via: 'unknown' } } },
    { on: 'lot', collections: { reservations: { of: 'reservation', via: 'qty' } } }, // non-ref field
    { on: 'lot', collections: { reservations: { of: 'reservation', via: 'order_id' } } }, // points to order, not lot
    { on: 'lot', collections: { reservations: { of: 'reservation', via: 'lot_id', extra: true } } },
    // select omits collection target type
    {
      on: 'lot',
      collections: { reservations: { of: 'reservation', via: 'lot_id' } },
      select: { lot: ['free'] },
    },
    // select omits back-reference column lot_id on collection target
    {
      on: 'lot',
      collections: { reservations: { of: 'reservation', via: 'lot_id' } },
      select: { lot: ['free'], reservation: ['qty'] },
    },
    // select omits entityField site_id required by cross_lot_id
    {
      on: 'lot',
      collections: { reservations: { of: 'reservation', via: 'cross_lot_id' } },
      select: { lot: ['free'], reservation: ['cross_lot_id', 'qty'] },
    },
  ]) {
    assert.throws(() =>
      validate({
        namespace: 'inventory',
        version: 1,
        objects: baseObjects,
        decisions: { allocate: badDecision },
      }),
    );
  }
});

test('bindings validate completeness and scope, surface metadata, and projectBoundRow round-trips into preview()', () => {
  const source = 'export default ' + JSON.stringify(cleanLotModel) + ' as const;';
  const compiled = compile(source);
  const contract = compileContract(source);
  assert.equal(compiled.digest, modelDigest(cleanLotModel));
  assert.equal(contract.digest, compiled.digest);

  const goRule = `import { count, sum } from '@jiaxu/modeling';
export const reserve_from_lot = ({ subject: s, links: l, collections: c }, nowUs: number) => {
  if (!l.catalog_id.active) return { kind: 'deny', code: 'catalog_inactive', reason: 'Inactive.' };
  const activeLines = count(c.reservations);
  const committed = sum(c.reservations, 'qty');
  if (activeLines >= s.max_reservations) return { kind: 'deny', code: 'line_limit', reason: 'Too many lines.' };
  const remaining = s.on_hand - committed;
  if (remaining < s.requested) {
    if (remaining <= 0) {
      return { kind: 'answer', value: { active_lines: activeLines, committed: committed, confirmable: 0, gap: s.requested }, reason: 'Depleted.' };
    }
    const gap = s.requested - remaining;
    return { kind: 'answer', value: { active_lines: activeLines, committed: committed, confirmable: remaining, gap: gap }, reason: 'Partial.' };
  }
  return { kind: 'propose', intent: 'commit_allocation', params: { qty: s.requested }, reason: 'Commit.' };
};`;

  const goArtifact = compileGo(source, goRule, 'reserve_from_lot');
  assert.doesNotMatch(goArtifact.go, /\bimport\b/);
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const expectedBindingsDigest = digestOf(cleanLotModel.bindings);
  assert.equal(goArtifact.manifest.bindingsDigest, expectedBindingsDigest);
  // bin_code and requester_note are withheld from reserve_from_lot's select, so manifest.bindings narrows them out!
  assert.deepEqual(goArtifact.manifest.bindings, {
    lot: {
      source: 'inventory.lot_balance_v1',
      scope: 'entity',
      asOf: 'snapshot_at_us',
      fields: {
        catalog_id: 'catalog_item_id',
        pinned_reservation: 'pinned_res_id',
        on_hand: 'balance.on_hand_qty',
        allocated: 'balance.allocated_qty',
        requested: 'request_qty',
        max_reservations: 'max_active_lines',
      },
    },
    catalog_item: {
      source: 'master.catalog_item_v1',
      scope: 'tenant',
      asOf: 'published_at',
      fields: { active: 'is_active' },
    },
    reservation: {
      source: 'inventory.active_reservation_v1',
      scope: 'entity',
      asOf: 'captured_at_us',
      fields: {
        lot_id: 'parent_lot_id',
        qty: 'reserved_qty',
        expedited: 'is_expedited',
      },
    },
  });
  const { digest, ...manifestMeta } = goArtifact.manifest;
  assert.equal(digest, sha(JSON.stringify(manifestMeta)));

  const grant = grantFor(cleanLotModel, 'reserve_from_lot');
  const info = describe(cleanLotModel, 'reserve_from_lot', grant, 500);
  assert.equal(info?.bindingsDigest, expectedBindingsDigest);
  assert.deepEqual(info?.bindings, goArtifact.manifest.bindings);
  assert.deepEqual(info?.collections, cleanLotModel.decisions.reserve_from_lot.collections);
  assert.doesNotMatch(JSON.stringify(info), /storage_bin|memo_text|sku_code/);

  // projectBoundRow projects raw authoritative host records (including nested dotted paths + extra host columns)
  // directly into full normalized rows or decision-selected views ready for preview() and reconcile()!
  const rawCatalog = {
    tenant_id: 1,
    id: 5,
    revision: 'cat-r1',
    published_at: '2026-12-15T17:00:00+08:00',
    is_active: true,
    sku_code: 'WIDGET-42',
    extra_erp_column: 'ignored',
  };
  const fullCatalog = projectBoundRow(cleanLotModel, 'catalog_item', rawCatalog);
  assert.deepEqual(fullCatalog, {
    tenant_id: 1,
    id: 5,
    revision: 'cat-r1',
    active: true,
    part_code: 'WIDGET-42',
  });
  assert.ok(Object.isFrozen(fullCatalog));

  const projectedCatalog = projectBoundRow(cleanLotModel, 'catalog_item', rawCatalog, 'reserve_from_lot');
  const projectedLot = projectBoundRow(
    cleanLotModel,
    'lot',
    {
      tenant_id: 1,
      entity_id: 2,
      id: 10,
      revision: 'lot-r1',
      snapshot_at_us: 450,
      catalog_item_id: 5,
      pinned_res_id: null,
      balance: { on_hand_qty: 25, allocated_qty: 10 },
      request_qty: 8,
      max_active_lines: 5,
      storage_bin: 'BIN-09',
      internal_audit_user: 'system',
    },
    'reserve_from_lot',
  );
  const projectedRes1 = projectBoundRow(
    cleanLotModel,
    'reservation',
    {
      tenant_id: 1,
      entity_id: 2,
      id: 201,
      revision: 'res-r1',
      captured_at_us: 450,
      parent_lot_id: 10,
      reserved_qty: 6,
      is_expedited: true,
    },
    'reserve_from_lot',
  );
  const projectedRes2 = projectBoundRow(
    cleanLotModel,
    'reservation',
    {
      tenant_id: 1,
      entity_id: 2,
      id: 202,
      revision: 'res-r2',
      captured_at_us: 450,
      parent_lot_id: 10,
      reserved_qty: 4,
      is_expedited: false,
    },
    'reserve_from_lot',
  );
  assert.ok(projectedCatalog && projectedLot && projectedRes1 && projectedRes2);

  const outcome = preview(
    cleanLotModel,
    'reserve_from_lot',
    grant,
    500,
    {
      subject: projectedLot,
      links: { catalog_id: projectedCatalog, pinned_reservation: null },
      collections: { reservations: { complete: true, items: [projectedRes1, projectedRes2] } },
    },
    { version: 'v1', decide: reserveRule },
  );
  assert.equal(outcome.kind, 'propose');
  assert.deepEqual(outcome.changes, { allocated: 18 });

  // Reconcile predicted post-state against a newly projected post-transaction authoritative host row!
  const predictedAfter = { ...projectedLot, ...outcome.changes };
  const observedFromHost = projectBoundRow(cleanLotModel, 'lot', {
    tenant_id: 1,
    entity_id: 2,
    id: 10,
    revision: 'lot-r2',
    snapshot_at_us: 600,
    catalog_item_id: 5,
    pinned_res_id: null,
    balance: { on_hand_qty: 25, allocated_qty: 18 },
    request_qty: 8,
    max_active_lines: 5,
    storage_bin: 'BIN-09',
  });
  assert.ok(observedFromHost);
  const rec = reconcile(
    cleanLotModel,
    'lot',
    predictedAfter,
    observedFromHost,
    cleanLotModel.decisions.reserve_from_lot.select.lot,
  );
  assert.equal(rec.matched, true);

  // Malformed raw host records return undefined cleanly.
  assert.equal(
    projectBoundRow(cleanLotModel, 'catalog_item', { ...rawCatalog, entity_id: 2 }),
    undefined,
  );
  assert.equal(
    projectBoundRow(cleanLotModel, 'catalog_item', { ...rawCatalog, published_at: 'not-an-instant' }),
    undefined,
  );
  assert.equal(
    projectBoundRow(cleanLotModel, 'catalog_item', { tenant_id: 1, id: 5, revision: 'cat-r1', is_active: true }),
    undefined,
  );

  // Compile-time binding validation rejects incomplete field mappings, extra fields, bad scopes and bad paths.
  const simpleModel = {
    namespace: 'inventory',
    version: 1,
    shared: ['spec'],
    objects: {
      spec: { code: { type: 'text' } },
      bin: { free: { type: 'int' }, reserved: { type: 'int' } },
    },
    decisions: {},
  } as const;

  for (const badBindings of [
    {},
    { unknown: { source: 'inv.v1', scope: 'entity', asOf: 'ts', fields: {} } },
    { spec: { source: 'inv.spec', scope: 'entity', asOf: 'ts', fields: { code: 'c' } } }, // shared requires tenant
    { bin: { source: 'inv.bin', scope: 'tenant', asOf: 'ts', fields: { free: 'f', reserved: 'r' } } }, // entity requires entity
    { bin: { source: 'inv.bin', scope: 'entity', asOf: 'ts', fields: { free: 'f' } } }, // missing reserved
    { bin: { source: 'inv.bin', scope: 'entity', asOf: 'ts', fields: { free: 'f', reserved: 'r', extra: 'x' } } },
    { bin: { source: '', scope: 'entity', asOf: 'ts', fields: { free: 'f', reserved: 'r' } } },
    { bin: { source: 'inv..bin', scope: 'entity', asOf: 'ts', fields: { free: 'f', reserved: 'r' } } },
    { bin: { source: 'inv.bin', scope: 'entity', asOf: 'bad asof', fields: { free: 'f', reserved: 'r' } } },
    { bin: { source: 'inv.bin', scope: 'entity', asOf: 'ts', fields: { free: 'f..1', reserved: 'r' } } },
    { bin: { source: 'inv.bin', scope: 'entity', asOf: 'ts', fields: { free: 'f', reserved: 'r' }, extra: 1 } },
  ]) {
    assert.throws(() => validate({ ...simpleModel, bindings: badBindings }));
  }

  // Invalid Go aggregation expressions and unauthorized imports are rejected at compileGo time.
  const sourceStr = source;
  for (const badGoRule of [
    `import { preview } from '@jiaxu/modeling';\n${goRule.slice(goRule.indexOf('export'))}`,
    `import 'node:fs';\n${goRule.slice(goRule.indexOf('export'))}`,
    goRule.replace("count(c.reservations)", "count(c.unknown_col)"),
    goRule.replace("sum(c.reservations, 'qty')", "sum(c.reservations, 'expedited')"),
    goRule.replace("sum(c.reservations, 'qty')", "sum(c.reservations, 'lot_id')"),
    goRule.replace("sum(c.reservations, 'qty')", "sum(c.reservations, 'unknown')"),
    goRule.replace('const activeLines =', 'const count = 1;\nconst activeLines ='),
  ]) {
    assert.throws(() => compileGo(sourceStr, badGoRule, 'reserve_from_lot'));
  }
});
