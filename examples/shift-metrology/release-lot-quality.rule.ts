import type { Rules } from '../../build/shift-metrology/contract.ts';

// Final quality release and CMM signoff are hard-blocked during night-shift windows;
// unqueued pending-QC lots queue deterministically to next_day_window_id, and day-shift
// release requires independent first-piece, gauge, and CMM verification within bounded capacity.
export const release_lot_quality: Rules['release_lot_quality'] = ({ subject: s, links: l }, nowUs) => {
  if (
    s.planned_qty < 0 ||
    s.remaining_machining_qty < 0 ||
    s.machined_qty < 0 ||
    s.pending_qc_qty < 0 ||
    s.qc_released_qty < 0 ||
    s.qc_available_qty < 0 ||
    s.shipped_qty < 0 ||
    s.request_qty <= 0 ||
    s.inspection_minutes_needed <= 0 ||
    s.inspection_minutes_needed > 480 ||
    s.queued_window_id < 0 ||
    s.queued_window_id > 1000000 ||
    s.planned_qty > 1000000 ||
    s.remaining_machining_qty > 1000000 ||
    s.machined_qty > 1000000 ||
    s.pending_qc_qty > 1000000 ||
    s.qc_released_qty > 1000000 ||
    s.qc_available_qty > 1000000 ||
    s.shipped_qty > 1000000 ||
    s.request_qty > 1000000
  ) {
    return { kind: 'deny', code: 'invalid_quantity', reason: 'Lot quantities and inspection minutes must be valid.' };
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
  if (
    l.window_id.capacity_minutes < 0 ||
    l.window_id.capacity_minutes > 480 ||
    l.window_id.used_minutes < 0 ||
    l.window_id.used_minutes > 480 ||
    l.window_id.free_minutes < 0 ||
    l.window_id.free_minutes > 480
  ) {
    return {
      kind: 'deny',
      code: 'invalid_metrology_window',
      reason: 'Metrology calendar minutes must stay within [0, 480].',
    };
  }
  const window_sum = l.window_id.used_minutes + l.window_id.free_minutes;
  if (window_sum !== l.window_id.capacity_minutes) {
    return {
      kind: 'deny',
      code: 'invalid_metrology_window',
      reason: 'Metrology calendar used and free minutes must equal capacity.',
    };
  }
  if (l.window_id.is_night_shift) {
    if (l.window_id.capacity_minutes !== 0) {
      return {
        kind: 'deny',
        code: 'night_capacity_must_be_zero',
        reason: 'Night-shift metrology capacity must be zero.',
      };
    }
    if (
      s.cmm_ready ||
      s.cmm_verified ||
      s.pending_qc_qty <= 0 ||
      l.window_id.next_day_window_id <= 0 ||
      l.window_id.next_day_window_id > 1000000 ||
      s.queued_window_id === l.window_id.next_day_window_id
    ) {
      return {
        kind: 'deny',
        code: 'night_shift_qc_blocked',
        reason: 'Final quality release and CMM signoff are hard-blocked during night-shift windows.',
      };
    }
    return {
      kind: 'propose',
      intent: 'queue_for_day_shift',
      params: { next_window_id: l.window_id.next_day_window_id },
      reason: 'Queue night-shift pending-QC lot deterministically to next open day-shift window.',
    };
  }
  if (!l.window_id.window_open || l.window_id.free_minutes < s.inspection_minutes_needed) {
    if (l.window_id.next_day_window_id <= 0 || l.window_id.next_day_window_id > 1000000) {
      return {
        kind: 'deny',
        code: 'metrology_capacity_exhausted',
        reason: 'Day-shift metrology capacity exhausted without a next open day-shift window.',
      };
    }
    if (s.pending_qc_qty > 0 && s.queued_window_id !== l.window_id.next_day_window_id) {
      return {
        kind: 'propose',
        intent: 'queue_for_day_shift',
        params: { next_window_id: l.window_id.next_day_window_id },
        reason: 'Day-shift metrology capacity insufficient; queue lot to next open day-shift window.',
      };
    }
    return {
      kind: 'answer',
      value: {
        releasable_qty: 0,
        pending_gap_qty: s.request_qty,
        queued_to_window_id: l.window_id.next_day_window_id,
      },
      reason: 'Lot remains queued for the next open day-shift metrology window.',
    };
  }
  if (!s.first_piece_verified) {
    return {
      kind: 'need',
      code: 'first_piece_inspection',
      reason: 'Independent first-piece metrology verification is required.',
    };
  }
  if (!s.gauge_verified) {
    return {
      kind: 'need',
      code: 'gauge_verification',
      reason: 'Calibrated gauge verification is required.',
    };
  }
  if (!s.cmm_ready) {
    return {
      kind: 'need',
      code: 'cmm_measurement',
      reason: 'Precision CMM measurement evidence is required before quality release.',
    };
  }
  if (s.pending_qc_qty < s.request_qty) {
    const gap = s.request_qty - s.pending_qc_qty;
    return {
      kind: 'answer',
      value: {
        releasable_qty: s.pending_qc_qty,
        pending_gap_qty: gap,
        queued_to_window_id: 0,
      },
      reason: 'Machined pending-QC quantity does not cover the requested release.',
    };
  }
  return {
    kind: 'propose',
    intent: 'approve_quality_release',
    params: { qty: s.request_qty, cmm_ok: true, released: true, cleared_window_id: 0 },
    reason: 'Record CMM signoff and formal day-shift quality release.',
  };
};
