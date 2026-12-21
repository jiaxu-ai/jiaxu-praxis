import type { Rules } from '../../build/rework-labor/contract.ts';

// Rework release enforces registered rework order backing, zero-double-counting conservation
// (good_primary_qty + good_reworked_qty + held_rework_qty + scrapped_qty == lot_qty),
// and independent re-inspection (inspector_id != rework_operator_id).
export const rework_release: Rules['rework_release'] = ({ subject: s, links: l }, nowUs) => {
  if (
    s.lot_qty <= 0 ||
    s.good_primary_qty < 0 ||
    s.good_reworked_qty < 0 ||
    s.held_rework_qty < 0 ||
    s.scrapped_qty < 0 ||
    s.rework_executed_qty < 0 ||
    s.reinspect_pass_qty < 0 ||
    s.reinspect_scrap_qty < 0 ||
    s.inspector_id < 0 ||
    s.lot_qty > 1000000 ||
    s.good_primary_qty > 1000000 ||
    s.good_reworked_qty > 1000000 ||
    s.held_rework_qty > 1000000 ||
    s.scrapped_qty > 1000000 ||
    s.rework_executed_qty > 1000000 ||
    s.reinspect_pass_qty > 1000000 ||
    s.reinspect_scrap_qty > 1000000
  ) {
    return { kind: 'deny', code: 'invalid_quantity', reason: 'Rework disposition quantities must be valid.' };
  }
  const good_sum = s.good_primary_qty + s.good_reworked_qty;
  const good_and_held = good_sum + s.held_rework_qty;
  const accounted = good_and_held + s.scrapped_qty;
  if (accounted !== s.lot_qty) {
    return {
      kind: 'deny',
      code: 'lot_conservation_mismatch',
      reason: 'Primary good, reworked good, held rework, and scrap quantities must equal physical lot quantity.',
    };
  }
  if (l.rework_order_id === null || !l.rework_order_id.registered) {
    return {
      kind: 'deny',
      code: 'unregistered_rework_order',
      reason: 'Rework release requires a registered rework order.',
    };
  }
  if (
    s.held_rework_qty <= 0 ||
    l.rework_order_id.authorized_qty <= 0 ||
    l.rework_order_id.authorized_qty > s.held_rework_qty
  ) {
    return {
      kind: 'deny',
      code: 'rework_not_backed_by_hold',
      reason: 'Registered rework order must be backed by held non-conforming quantity.',
    };
  }
  if (l.rework_order_id.rework_operator_id <= 0) {
    return {
      kind: 'deny',
      code: 'invalid_rework_operator',
      reason: 'Rework order must record a valid rework operator identifier.',
    };
  }
  if (!l.rework_order_id.execution_completed) {
    return {
      kind: 'need',
      code: 'rework_execution_complete',
      reason: 'Rework execution must finish before re-inspection release.',
    };
  }
  if (s.inspector_id === 0) {
    return {
      kind: 'need',
      code: 'independent_reinspection',
      reason: 'Assign an independent quality inspector to verify reworked pieces.',
    };
  }
  if (s.inspector_id === l.rework_order_id.rework_operator_id) {
    return {
      kind: 'deny',
      code: 'self_reinspection_forbidden',
      reason: 'Rework release requires an inspector distinct from the rework operator.',
    };
  }
  const disposition_qty = s.reinspect_pass_qty + s.reinspect_scrap_qty;
  if (disposition_qty <= 0) {
    return {
      kind: 'deny',
      code: 'empty_reinspection_disposition',
      reason: 'Re-inspection disposition must classify at least one reworked piece.',
    };
  }
  if (
    disposition_qty > l.rework_order_id.authorized_qty ||
    disposition_qty > s.rework_executed_qty ||
    disposition_qty > s.held_rework_qty
  ) {
    return {
      kind: 'deny',
      code: 'disposition_exceeds_held_rework',
      reason: 'Re-inspection disposition cannot exceed authorized, executed, or held rework quantity.',
    };
  }
  const executed_after = s.rework_executed_qty - disposition_qty;
  return {
    kind: 'propose',
    intent: 'complete_rework_release',
    params: {
      good_delta: s.reinspect_pass_qty,
      scrap_delta: s.reinspect_scrap_qty,
      held_delta: disposition_qty,
      executed_after: executed_after,
    },
    reason: 'Convert held rework pieces into reworked good and scrap without double-counting.',
  };
};
