import type { Rules } from '../../build/shift-metrology/contract.ts';

// Machining progress and operator self-check observation are permitted across day and night shifts,
// without ever transitioning cmm_verified or qc_released.
export const record_machining_progress: Rules['record_machining_progress'] = (
  { subject: s, links: l },
  nowUs,
) => {
  if (
    s.planned_qty < 0 ||
    s.remaining_machining_qty < 0 ||
    s.machined_qty < 0 ||
    s.pending_qc_qty < 0 ||
    s.qc_released_qty < 0 ||
    s.qc_available_qty < 0 ||
    s.shipped_qty < 0 ||
    s.request_qty <= 0 ||
    s.queued_window_id < 0 ||
    s.planned_qty > 1000000 ||
    s.remaining_machining_qty > 1000000 ||
    s.machined_qty > 1000000 ||
    s.pending_qc_qty > 1000000 ||
    s.qc_released_qty > 1000000 ||
    s.qc_available_qty > 1000000 ||
    s.shipped_qty > 1000000 ||
    s.request_qty > 1000000
  ) {
    return { kind: 'deny', code: 'invalid_quantity', reason: 'Lot quantities must be bounded positive integers.' };
  }
  const qc_accounted = s.shipped_qty + s.qc_available_qty;
  const mach_accounted = s.qc_released_qty + s.pending_qc_qty;
  const plan_accounted = s.machined_qty + s.remaining_machining_qty;
  if (
    qc_accounted !== s.qc_released_qty ||
    mach_accounted !== s.machined_qty ||
    plan_accounted !== s.planned_qty ||
    s.shipped_qty > s.qc_released_qty ||
    s.qc_released_qty > s.machined_qty ||
    s.machined_qty > s.planned_qty
  ) {
    return {
      kind: 'deny',
      code: 'quantity_hierarchy_violated',
      reason: 'Lot ledger violates shipped <= qc_released <= machined <= planned conservation.',
    };
  }
  if (l.window_id.is_night_shift && l.window_id.capacity_minutes !== 0) {
    return {
      kind: 'deny',
      code: 'night_capacity_must_be_zero',
      reason: 'Night-shift metrology capacity must remain zero.',
    };
  }
  if (!s.operator_self_checked) {
    return {
      kind: 'need',
      code: 'operator_self_check',
      reason: 'Record operator self-check observation before logging machining progress.',
    };
  }
  if (s.remaining_machining_qty < s.request_qty) {
    return {
      kind: 'answer',
      value: {
        remaining_to_machine: s.remaining_machining_qty,
        pending_qc_qty: s.pending_qc_qty,
        night_shift: l.window_id.is_night_shift,
      },
      reason: 'Remaining unmachined quantity is smaller than the requested step.',
    };
  }
  return {
    kind: 'propose',
    intent: 'advance_machining',
    params: { qty: s.request_qty, self_checked: true },
    reason: 'Record machining progress and operator self-check observation.',
  };
};
