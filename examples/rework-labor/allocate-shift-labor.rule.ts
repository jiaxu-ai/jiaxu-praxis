import { count, sum } from '@jiaxu/modeling';
import type { Rules } from '../../build/rework-labor/contract.ts';

// Multi-machine operator shift labor-pool conservation:
// forbids rework labor booking without a registered rework order against held rework quantity,
// rejects naive 1:1 unallocated machine-time estimates, and enforces sum(allocated) == pool (>= 0).
export const allocate_shift_labor: Rules['allocate_shift_labor'] = (
  { subject: s, links: l, collections: c },
  nowUs,
) => {
  if (
    s.operator_id <= 0 ||
    s.shift_pool_minutes <= 0 ||
    s.shift_pool_minutes > 1440 ||
    s.allocated_minutes < 0 ||
    s.allocated_minutes > 1440 ||
    s.unallocated_minutes < 0 ||
    s.unallocated_minutes > 1440 ||
    s.shift_wage_pool_cents < 0 ||
    s.shift_wage_pool_cents > 10000000 ||
    s.allocated_wage_cents < 0 ||
    s.allocated_wage_cents > 10000000 ||
    s.unallocated_wage_cents < 0 ||
    s.unallocated_wage_cents > 10000000 ||
    s.request_minutes < 0 ||
    s.request_minutes > 1440 ||
    s.request_wage_cents < 0 ||
    s.request_wage_cents > 10000000
  ) {
    return { kind: 'deny', code: 'invalid_labor_pool', reason: 'Shift labor pool minutes and wages must be valid.' };
  }
  if (
    s.is_rework_labor &&
    (l.rework_order_id === null ||
      !l.rework_order_id.registered ||
      l.lot_id === null ||
      l.lot_id.lot_qty <= 0 ||
      l.lot_id.held_rework_qty <= 0 ||
      l.lot_id.held_rework_qty > l.lot_id.lot_qty ||
      l.rework_order_id.authorized_qty <= 0 ||
      l.rework_order_id.authorized_qty > l.lot_id.held_rework_qty ||
      l.rework_order_id.rework_operator_id !== s.operator_id)
  ) {
    return {
      kind: 'deny',
      code: 'unregistered_rework_labor',
      reason: 'Rework labor booking is forbidden without a registered rework order backed by held quantity.',
    };
  }
  const total_minutes = s.allocated_minutes + s.unallocated_minutes;
  const total_wage = s.allocated_wage_cents + s.unallocated_wage_cents;
  if (total_minutes !== s.shift_pool_minutes || total_wage !== s.shift_wage_pool_cents) {
    return {
      kind: 'deny',
      code: 'pool_conservation_mismatch',
      reason: 'Allocated and unallocated shift labor must sum to the operator shift pool.',
    };
  }
  const concurrent_runs = count(c.runs);
  const committed_minutes = sum(c.runs, 'allocated_minutes');
  const committed_wage = sum(c.runs, 'allocated_wage_cents');
  const naive_minutes = sum(c.runs, 'naive_machine_minutes');
  if (committed_minutes !== s.allocated_minutes || committed_wage !== s.allocated_wage_cents || naive_minutes < 0) {
    return {
      kind: 'deny',
      code: 'run_allocation_mismatch',
      reason: 'Concurrent run allocations must reconcile with the operator shift pool ledger.',
    };
  }
  if (s.naive_1to1_estimate) {
    return {
      kind: 'deny',
      code: 'naive_1to1_estimate_rejected',
      reason: 'Naive 1:1 unallocated machine-runtime labor estimates violate multi-machine shift conservation.',
    };
  }
  if (s.request_minutes === 0 && s.request_wage_cents === 0) {
    const naive_overcount = naive_minutes - s.allocated_minutes;
    if (s.unallocated_minutes > 0 || s.unallocated_wage_cents > 0) {
      return {
        kind: 'answer',
        value: {
          pool_conserved: false,
          concurrent_runs: concurrent_runs,
          remaining_minutes: s.unallocated_minutes,
          remaining_wage_cents: s.unallocated_wage_cents,
          naive_overcount_minutes: naive_overcount,
        },
        reason: 'Operator shift labor pool has unallocated balance remaining across concurrent runs.',
      };
    }
    return {
      kind: 'answer',
      value: {
        pool_conserved: true,
        concurrent_runs: concurrent_runs,
        remaining_minutes: 0,
        remaining_wage_cents: 0,
        naive_overcount_minutes: naive_overcount,
      },
      reason: 'Allocated labor across concurrent runs strictly equals the operator shift pool.',
    };
  }
  if (s.request_minutes === 0 || (s.shift_wage_pool_cents > 0 && s.request_wage_cents === 0)) {
    return {
      kind: 'deny',
      code: 'incomplete_labor_allocation',
      reason: 'Concurrent labor allocation must specify both minutes and proportional wage cents.',
    };
  }
  if (s.request_minutes > s.unallocated_minutes || s.request_wage_cents > s.unallocated_wage_cents) {
    return {
      kind: 'deny',
      code: 'labor_pool_exceeded',
      reason: 'Requested labor exceeds remaining operator shift pool capacity.',
    };
  }
  return {
    kind: 'propose',
    intent: 'book_concurrent_labor',
    params: {
      minutes: s.request_minutes,
      wage_cents: s.request_wage_cents,
      concurrent_runs: concurrent_runs,
    },
    reason: 'Allocate bounded conserved operator shift labor to concurrent machine run.',
  };
};
