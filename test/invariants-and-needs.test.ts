import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describe,
  modelDigest,
  preview,
  simulate,
  validate,
  type Grant,
  type Model,
  type Rule,
} from '@jiaxu/modeling';
import { compileContract } from '@jiaxu/modeling/compiler';

const inventoryModel = {
  namespace: 'inventory',
  version: 1,
  objects: {
    bin: {
      sku: { type: 'text' },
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
      select: { bin: ['free', 'reserved', 'requested', 'counted'] },
      needs: {
        cycle_count: {
          missing: ['counted', 'free'],
          suppliedBy: 'warehouse_counter',
        },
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
    sku_lookup: {
      on: 'bin',
      select: { bin: ['sku'] },
      answer: { sku: { type: 'text' } },
    },
  },
} as const satisfies Model;

const allocateRule: Rule<typeof inventoryModel, 'allocate'> = ({ subject: s }) => {
  if (!s.counted) {
    return { kind: 'need', code: 'cycle_count', reason: 'Physical count required before reservation.' };
  }
  if (s.requested <= 0) {
    return { kind: 'deny', code: 'invalid_request', reason: 'Requested quantity must be positive.' };
  }
  if (s.free < s.requested) {
    const confirmable = Math.max(0, s.free);
    return {
      kind: 'answer',
      value: {
        confirmable,
        gap: s.requested - confirmable,
        missing_fact: 'replenishment_receipt',
      },
      reason: 'Only part of the requested quantity is currently on hand.',
    };
  }
  return {
    kind: 'propose',
    intent: 'reserve_stock',
    params: { qty: s.requested },
    reason: 'Reserve requested units from free stock.',
  };
};

// Compile-time check: declared needs restrict rule need codes while keeping deny codes open.
function checkTypedNeedCodes() {
  const validDeny: Rule<typeof inventoryModel, 'allocate'> = () => ({
    kind: 'deny',
    code: 'arbitrary_deny_code',
    reason: 'Allowed.',
  });
  const invalidNeed: Rule<typeof inventoryModel, 'allocate'> = () => ({
    kind: 'need',
    // @ts-expect-error undeclared need code is rejected at compile time when needs is declared
    code: 'undeclared_need',
    reason: 'Must fail typecheck.',
  });
  void validDeny;
  void invalidNeed;
}
void checkTypedNeedCodes;

const baseBin = {
  tenant_id: 1,
  entity_id: 2,
  id: 10,
  revision: 'r1',
  free: 10,
  reserved: 2,
  requested: 4,
  counted: true,
};

function grantFor<M extends Model>(model: M, decision: string, id = 10): Grant {
  return {
    tenant_id: 1,
    entity_id: 2,
    id,
    revision: 'r1',
    actor: 'planner',
    namespace: model.namespace,
    version: model.version,
    modelDigest: modelDigest(model),
    ruleVersion: 'v1',
    decision,
    expiresUs: 1_000_000,
  };
}

test('increment transitions, structured needs and gap-aware answers evaluate and discover cleanly', () => {
  const grant = grantFor(inventoryModel, 'allocate');
  const binding = { version: 'v1', decide: allocateRule };

  const proposed = preview(inventoryModel, 'allocate', grant, 100, { subject: baseBin, links: {} }, binding);
  assert.equal(proposed.kind, 'propose');
  assert.deepEqual(proposed.changes, { free: 6, reserved: 6 });
  assert.ok(Object.isFrozen(proposed.changes));
  assert.equal(baseBin.free, 10);
  assert.equal(baseBin.reserved, 2);

  const missingCount = preview(
    inventoryModel,
    'allocate',
    grant,
    100,
    { subject: { ...baseBin, counted: false }, links: {} },
    binding,
  );
  assert.equal(missingCount.kind, 'need');
  assert.equal(missingCount.code, 'cycle_count');
  assert.deepEqual(missingCount.missing, ['counted', 'free']);
  assert.equal(missingCount.suppliedBy, 'warehouse_counter');
  assert.ok(Object.isFrozen(missingCount.missing));

  // Untyped JS rule returning an undeclared need code is rejected at runtime.
  const badNeed = preview(
    inventoryModel,
    'allocate',
    grant,
    100,
    { subject: baseBin, links: {} },
    {
      version: 'v1',
      decide: (() => ({ kind: 'need', code: 'unlisted', reason: 'Unlisted.' })) as unknown as Rule<
        typeof inventoryModel,
        'allocate'
      >,
    },
  );
  assert.equal(badNeed.kind, 'deny');
  assert.equal(badNeed.code, 'invalid_result');

  const partial = preview(
    inventoryModel,
    'allocate',
    grant,
    100,
    { subject: { ...baseBin, free: 3, requested: 10 }, links: {} },
    binding,
  );
  assert.equal(partial.kind, 'answer');
  if (partial.kind === 'answer') {
    assert.deepEqual(partial.value, {
      confirmable: 3,
      gap: 7,
      missing_fact: 'replenishment_receipt',
    });
  }

  // A read-only decision on the same object can project fields without including invariant columns.
  const lookupGrant = grantFor(inventoryModel, 'sku_lookup');
  const lookedUp = preview(
    inventoryModel,
    'sku_lookup',
    lookupGrant,
    100,
    { subject: { tenant_id: 1, entity_id: 2, id: 10, revision: 'r1', sku: 'PART-01' }, links: {} },
    { version: 'v1', decide: ({ subject }) => ({ kind: 'answer', value: { sku: subject.sku }, reason: 'Read.' }) },
  );
  assert.equal(lookedUp.kind, 'answer');

  const info = describe(inventoryModel, 'allocate', grant, 100);
  assert.deepEqual(info?.transitions, inventoryModel.decisions.allocate.transitions);
  assert.deepEqual(info?.invariants, inventoryModel.invariants.bin);
  assert.deepEqual(info?.needs, inventoryModel.decisions.allocate.needs);

  const contract = compileContract('export default ' + JSON.stringify(inventoryModel));
  assert.ok(contract.types.includes('"cycle_count"'));
  assert.ok(contract.types.includes('"conserve"'));
});

test('invariants refuse nonNegative violations, safe-integer overflows and non-conserving faults', () => {
  // Rule without a guard so post-state invariants are exercised directly as the safety net.
  const unguardedModel = {
    namespace: 'inventory',
    version: 1,
    objects: {
      bin: { free: { type: 'int' }, reserved: { type: 'int' } },
    },
    decisions: {
      transfer: {
        on: 'bin',
        intents: {
          move: { out_qty: { type: 'int' }, in_qty: { type: 'int' } },
        },
        transitions: {
          move: {
            free: { sub: 'out_qty' },
            reserved: { add: 'in_qty' },
          },
        },
        invariants: {
          nonNegative: ['free', 'reserved'],
          conserve: [['free', 'reserved']],
        },
      },
    },
  } as const satisfies Model;

  const grant = grantFor(unguardedModel, 'transfer');
  const tryMove = (free: number, reserved: number, out_qty: number, in_qty: number) =>
    preview(
      unguardedModel,
      'transfer',
      grant,
      100,
      {
        subject: { tenant_id: 1, entity_id: 2, id: 10, revision: 'r1', free, reserved },
        links: {},
      },
      {
        version: 'v1',
        decide: () => ({
          kind: 'propose',
          intent: 'move' as const,
          params: { out_qty, in_qty },
          reason: 'Attempt stock transfer.',
        }),
      },
    );

  // Conserved and non-negative succeeds.
  const valid = tryMove(10, 2, 4, 4);
  assert.equal(valid.kind, 'propose');
  assert.deepEqual(valid.changes, { free: 6, reserved: 6 });

  // Conserved sum (12 === -1 + 13), but after.free < 0 violates nonNegative.
  const negativeFree = tryMove(10, 2, 11, 11);
  assert.equal(negativeFree.kind, 'deny');
  assert.equal(negativeFree.code, 'invariant_violated');
  assert.equal(negativeFree.changes, undefined);
  assert.equal(negativeFree.trace, null);

  // Fault injection: non-conserving parameter mapping (out_qty !== in_qty) caught automatically.
  const leaked = tryMove(10, 2, 4, 3);
  assert.equal(leaked.kind, 'deny');
  assert.equal(leaked.code, 'invariant_violated');
  assert.equal(leaked.changes, undefined);

  // Safe-integer overflow on additive delta (> 2^53 - 1) is rejected as invalid_result.
  const overflow = tryMove(10, Number.MAX_SAFE_INTEGER, 1, 1);
  assert.equal(overflow.kind, 'deny');
  assert.equal(overflow.code, 'invalid_result');
  assert.equal(overflow.changes, undefined);

  // Exact integer conservation check above 2^53 where IEEE 754 float64 addition loses 1 unit:
  // MAX_SAFE_INTEGER + 2 and MAX_SAFE_INTEGER + 1 both round to 2^53 in float64,
  // yet exact conservation must still catch a 1-unit loss and allow an exact transfer.
  const exactConserved = tryMove(Number.MAX_SAFE_INTEGER, 2, 1, 1);
  assert.equal(exactConserved.kind, 'propose');
  assert.deepEqual(exactConserved.changes, {
    free: Number.MAX_SAFE_INTEGER - 1,
    reserved: 3,
  });

  const floatRoundingTrap = tryMove(Number.MAX_SAFE_INTEGER, 2, 0, -1);
  assert.equal(floatRoundingTrap.kind, 'deny');
  assert.equal(floatRoundingTrap.code, 'invariant_violated');
});

test('multi-step simulate advances hypothetical copies and halts on answer, need or refusal', () => {
  const grant = grantFor(inventoryModel, 'allocate');
  const binding = { version: 'v1', decide: allocateRule };
  const snapshot = structuredClone({ subject: baseBin, links: {} });

  // free=10, reserved=2, requested=4:
  // step 0 (t=100): baseline -> propose reserve 4 -> next free=6, reserved=6
  // step 1 (t=200): hypothetical -> propose reserve 4 -> next free=2, reserved=10
  // step 2 (t=300): hypothetical -> free=2 < requested=4 -> gap-aware answer (confirmable=2, gap=2), halts!
  // step 3 (t=400): must NOT execute.
  const steps = simulate(inventoryModel, 'allocate', grant, [100, 200, 300, 400], snapshot, binding);
  assert.equal(steps.length, 3);
  assert.ok(Object.isFrozen(steps));

  assert.equal(steps[0]?.step, 0);
  assert.equal(steps[0]?.nowUs, 100);
  assert.equal(steps[0]?.hypothetical, false);
  assert.equal(steps[0]?.decision.kind, 'propose');
  assert.deepEqual(steps[0]?.next, { ...baseBin, free: 6, reserved: 6 });

  assert.equal(steps[1]?.step, 1);
  assert.equal(steps[1]?.nowUs, 200);
  assert.equal(steps[1]?.hypothetical, true);
  assert.equal(steps[1]?.decision.kind, 'propose');
  assert.deepEqual(steps[1]?.next, { ...baseBin, free: 2, reserved: 10 });
  assert.notEqual(steps[0]?.decision.trace?.inputDigest, steps[1]?.decision.trace?.inputDigest);

  assert.equal(steps[2]?.step, 2);
  assert.equal(steps[2]?.nowUs, 300);
  assert.equal(steps[2]?.hypothetical, true);
  assert.equal(steps[2]?.decision.kind, 'answer');
  if (steps[2]?.decision.kind === 'answer') {
    assert.deepEqual(steps[2].decision.value, {
      confirmable: 2,
      gap: 2,
      missing_fact: 'replenishment_receipt',
    });
  }
  // Post-state on non-propose step stays at the last valid state.
  assert.deepEqual(steps[2]?.next, { ...baseBin, free: 2, reserved: 10 });

  // Baseline snapshot is completely untouched.
  assert.deepEqual(snapshot, { subject: baseBin, links: {} });

  // Empty clock list produces zero steps without touching baseline.
  assert.deepEqual(simulate(inventoryModel, 'allocate', grant, [], snapshot, binding), []);

  // Halts immediately on step 0 structured need.
  const haltedOnNeed = simulate(
    inventoryModel,
    'allocate',
    grant,
    [100, 200],
    { subject: { ...baseBin, counted: false }, links: {} },
    binding,
  );
  assert.equal(haltedOnNeed.length, 1);
  assert.equal(haltedOnNeed[0]?.hypothetical, false);
  assert.equal(haltedOnNeed[0]?.decision.kind, 'need');
  if (haltedOnNeed[0]?.decision.kind === 'need') {
    assert.deepEqual(haltedOnNeed[0].decision.missing, ['counted', 'free']);
    assert.equal(haltedOnNeed[0].decision.suppliedBy, 'warehouse_counter');
  }

  // Halts mid-trajectory on invariant_violated when an unguarded rule over-draws free stock.
  const blindRule: Rule<typeof inventoryModel, 'allocate'> = ({ subject: s }) => ({
    kind: 'propose',
    intent: 'reserve_stock',
    params: { qty: s.requested },
    reason: 'Blindly reserve without checking available stock.',
  });
  const haltedOnInvariant = simulate(
    inventoryModel,
    'allocate',
    grant,
    [100, 200, 300, 400],
    snapshot,
    { version: 'v1', decide: blindRule },
  );
  assert.equal(haltedOnInvariant.length, 3);
  assert.equal(haltedOnInvariant[2]?.hypothetical, true);
  assert.equal(haltedOnInvariant[2]?.decision.kind, 'deny');
  if (haltedOnInvariant[2]?.decision.kind === 'deny') {
    assert.equal(haltedOnInvariant[2].decision.code, 'invariant_violated');
  }
  assert.deepEqual(haltedOnInvariant[2]?.next, { ...baseBin, free: 2, reserved: 10 });
});

test('validate rejects malformed increment transitions, invariants and structured needs', () => {
  const baseObjects = {
    bin: {
      free: { type: 'int' },
      reserved: { type: 'int' },
      note: { type: 'int', nullable: true },
      counted: { type: 'bool' },
      label: { type: 'text' },
      site_id: { type: 'int' },
      partner_id: { ref: 'bin', entityField: 'site_id' },
    },
  } as const;

  // Invalid increment transitions
  for (const badTransition of [
    { counted: { add: 'qty' } }, // bool target
    { free: { add: 'flag' } }, // bool param
    { note: { add: 'qty' } }, // nullable target
    { free: { add: 'opt_qty' } }, // nullable param
    { site_id: { add: 'qty' } }, // protected scope entityField
    { partner_id: { add: 'qty' } }, // ref field
    { free: { add: 'missing_param' } }, // unknown param
    { free: { add: 'qty', sub: 'qty' } }, // ambiguous delta
    { free: { mul: 'qty' } }, // unsupported operator
    { free: {} }, // empty spec
  ]) {
    assert.throws(
      () =>
        validate({
          namespace: 'inventory',
          version: 1,
          objects: baseObjects,
          decisions: {
            adjust: {
              on: 'bin',
              intents: {
                change: {
                  qty: { type: 'int' },
                  opt_qty: { type: 'int', nullable: true },
                  flag: { type: 'bool' },
                },
              },
              transitions: { change: badTransition },
            },
          },
        }),
      /transition/,
    );
  }

  // Invalid invariants (decision-level and object-level)
  for (const badInvariants of [
    {},
    { nonNegative: [] },
    { nonNegative: ['free', 'free'] },
    { nonNegative: ['counted'] },
    { nonNegative: ['note'] },
    { nonNegative: ['partner_id'] },
    { nonNegative: ['unknown'] },
    { conserve: [] },
    { conserve: [['free']] },
    { conserve: [['free', 'free']] },
    { conserve: [['free', 'counted']] },
    { conserve: [['free', 'note']] },
    { extra: ['free'] },
  ]) {
    assert.throws(() =>
      validate({
        namespace: 'inventory',
        version: 1,
        objects: baseObjects,
        decisions: {
          adjust: { on: 'bin', invariants: badInvariants },
        },
      }),
    );
    assert.throws(() =>
      validate({
        namespace: 'inventory',
        version: 1,
        objects: baseObjects,
        invariants: { bin: badInvariants },
        decisions: {},
      }),
    );
  }

  // Object invariants on unknown object or empty map
  assert.throws(() =>
    validate({
      namespace: 'inventory',
      version: 1,
      objects: baseObjects,
      invariants: {},
      decisions: {},
    }),
  );
  assert.throws(() =>
    validate({
      namespace: 'inventory',
      version: 1,
      objects: baseObjects,
      invariants: { unknown_obj: { nonNegative: ['free'] } },
      decisions: {},
    }),
  );

  // A transitioning decision cannot hide an object-level or decision-level invariant field via select
  assert.throws(
    () =>
      validate({
        namespace: 'inventory',
        version: 1,
        objects: { bin: { free: { type: 'int' }, reserved: { type: 'int' } } },
        invariants: { bin: { conserve: [['free', 'reserved']] } },
        decisions: {
          leak: {
            on: 'bin',
            select: { bin: ['free'] },
            intents: { take: { qty: { type: 'int' } } },
            transitions: { take: { free: { sub: 'qty' } } },
          },
        },
      }),
    /invariant/,
  );

  // Invalid needs declarations
  for (const badNeeds of [
    {},
    { BadCode: { missing: ['free'], suppliedBy: 'warehouse' } },
    { recount: { missing: [], suppliedBy: 'warehouse' } },
    { recount: { missing: ['free', 'free'], suppliedBy: 'warehouse' } },
    { recount: { missing: ['bad field'], suppliedBy: 'warehouse' } },
    { recount: { missing: [''], suppliedBy: 'warehouse' } },
    { recount: { missing: ['free'], suppliedBy: '' } },
    { recount: { missing: ['free'], suppliedBy: '   ' } },
    { recount: { missing: ['free'], suppliedBy: 'warehouse', extra: true } },
  ]) {
    assert.throws(() =>
      validate({
        namespace: 'inventory',
        version: 1,
        objects: baseObjects,
        decisions: {
          check: { on: 'bin', needs: badNeeds },
        },
      }),
    );
  }

  // Dotted link.field path in missing is valid
  assert.doesNotThrow(() =>
    validate({
      namespace: 'inventory',
      version: 1,
      objects: baseObjects,
      decisions: {
        check: {
          on: 'bin',
          needs: {
            partner_count: { missing: ['partner_id.free', 'counted'], suppliedBy: 'partner_warehouse' },
          },
        },
      },
    }),
  );
});
