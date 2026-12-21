import assert from 'node:assert/strict';
import { instantToUs, preview, projectBoundRow, reconcile, type Grant } from '@jiaxu/modeling';
import { digest, model } from '../build/rework-labor/contract.ts';
import { allocate_shift_labor } from './rework-labor/allocate-shift-labor.rule.ts';
import { execute_rework } from './rework-labor/execute-rework.rule.ts';
import { rework_release } from './rework-labor/rework-release.rule.ts';

// Fictional demonstration of rework order registration, zero-double-counting lot conservation,
// independent re-inspection, and multi-machine operator shift labor-pool conservation.
const clockUs = instantToUs('2026-12-17T09:15:00Z')!;

function grantFor(decision: string, id = 301, revision = 'lot-c1'): Grant {
  return {
    tenant_id: 10,
    entity_id: 2,
    id,
    revision,
    actor: 'demo-quality-lead',
    namespace: model.namespace,
    version: model.version,
    modelDigest: digest,
    ruleVersion: 'v1',
    decision,
    expiresUs: clockUs + 3_600_000_000,
  };
}

export function runReworkLaborDemo() {
  const registeredOrder = projectBoundRow(
    model,
    'rework_order',
    {
      tenant_id: 10,
      entity_id: 2,
      id: 41,
      revision: 'rw-1',
      registered_at_us: clockUs,
      rework_ticket_no: 'RW-DEMO-41',
      is_registered: true,
      approved_rework_qty: 6,
      assigned_operator_id: 701,
      is_work_finished: true,
    },
    'rework_release',
  )!;

  // 1. Unregistered rework execution is refused.
  const unregisteredExec = preview(
    model,
    'execute_rework',
    grantFor('execute_rework'),
    clockUs,
    {
      subject: {
        tenant_id: 10,
        entity_id: 2,
        id: 301,
        revision: 'lot-c1',
        rework_order_id: null,
        lot_qty: 50,
        good_primary_qty: 42,
        good_reworked_qty: 0,
        held_rework_qty: 6,
        scrapped_qty: 2,
        rework_executed_qty: 0,
        request_rework_qty: 3,
      },
      links: { rework_order_id: null },
    },
    { version: 'v1', decide: execute_rework },
  );
  assert.equal(unregisteredExec.kind, 'deny');

  // 2. Self re-inspection (inspector_id == rework_operator_id) is refused; distinct inspector converts held -> good/scrap conserving lot_qty.
  const selfReinspect = preview(
    model,
    'rework_release',
    grantFor('rework_release'),
    clockUs,
    {
      subject: {
        tenant_id: 10,
        entity_id: 2,
        id: 301,
        revision: 'lot-c1',
        rework_order_id: 41,
        lot_qty: 50,
        good_primary_qty: 42,
        good_reworked_qty: 0,
        held_rework_qty: 6,
        scrapped_qty: 2,
        rework_executed_qty: 6,
        reinspect_pass_qty: 5,
        reinspect_scrap_qty: 1,
        inspector_id: 701,
      },
      links: { rework_order_id: registeredOrder },
    },
    { version: 'v1', decide: rework_release },
  );
  assert.equal(selfReinspect.kind, 'deny');

  const independentRelease = preview(
    model,
    'rework_release',
    grantFor('rework_release'),
    clockUs,
    {
      subject: {
        tenant_id: 10,
        entity_id: 2,
        id: 301,
        revision: 'lot-c1',
        rework_order_id: 41,
        lot_qty: 50,
        good_primary_qty: 42,
        good_reworked_qty: 0,
        held_rework_qty: 6,
        scrapped_qty: 2,
        rework_executed_qty: 6,
        reinspect_pass_qty: 5,
        reinspect_scrap_qty: 1,
        inspector_id: 808,
      },
      links: { rework_order_id: registeredOrder },
    },
    { version: 'v1', decide: rework_release },
  );
  assert.equal(independentRelease.kind, 'propose');

  // 3. Multi-machine shift labor pool rejects naive 1:1 unallocated estimates and confirms 3-machine conserved settlement.
  const settledPool = preview(
    model,
    'allocate_shift_labor',
    grantFor('allocate_shift_labor', 600, 'pool-r1'),
    clockUs,
    {
      subject: {
        tenant_id: 10,
        entity_id: 2,
        id: 600,
        revision: 'pool-r1',
        rework_order_id: 41,
        lot_id: 301,
        operator_id: 701,
        shift_pool_minutes: 480,
        allocated_minutes: 480,
        unallocated_minutes: 0,
        shift_wage_pool_cents: 24000,
        allocated_wage_cents: 24000,
        unallocated_wage_cents: 0,
        request_minutes: 0,
        request_wage_cents: 0,
        is_rework_labor: true,
        naive_1to1_estimate: false,
      },
      links: {
        rework_order_id: {
          tenant_id: 10,
          entity_id: 2,
          id: 41,
          revision: 'rw-1',
          registered: true,
          authorized_qty: 6,
          rework_operator_id: 701,
        },
        lot_id: {
          tenant_id: 10,
          entity_id: 2,
          id: 301,
          revision: 'lot-c1',
          lot_qty: 50,
          held_rework_qty: 6,
        },
      },
      collections: {
        runs: {
          complete: true,
          items: [
            { tenant_id: 10, entity_id: 2, id: 1, revision: 'run-1', pool_id: 600, naive_machine_minutes: 420, allocated_minutes: 200, allocated_wage_cents: 10000 },
            { tenant_id: 10, entity_id: 2, id: 2, revision: 'run-2', pool_id: 600, naive_machine_minutes: 380, allocated_minutes: 160, allocated_wage_cents: 8000 },
            { tenant_id: 10, entity_id: 2, id: 3, revision: 'run-3', pool_id: 600, naive_machine_minutes: 300, allocated_minutes: 120, allocated_wage_cents: 6000 },
          ],
        },
      },
    },
    { version: 'v1', decide: allocate_shift_labor },
  );
  assert.equal(settledPool.kind, 'answer');

  const poolDrift = reconcile(
    model,
    'containment_lot',
    { good_primary_qty: 42, good_reworked_qty: 5, held_rework_qty: 0, scrapped_qty: 3 },
    { good_primary_qty: 42, good_reworked_qty: 4, held_rework_qty: 0, scrapped_qty: 4 },
    ['good_primary_qty', 'good_reworked_qty', 'held_rework_qty', 'scrapped_qty'],
  );
  assert.equal(poolDrift.matched, false);

  return { unregisteredExec, selfReinspect, independentRelease, settledPool, poolDrift };
}

if (import.meta.main) {
  console.log(JSON.stringify(runReworkLaborDemo(), null, 2));
}
