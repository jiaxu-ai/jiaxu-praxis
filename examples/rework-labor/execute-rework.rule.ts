import type { Rules } from '../../build/rework-labor/contract.ts';

// Rework execution is forbidden unless an explicit rework order is registered
// against held non-conforming quantity, preserving lot piece conservation.
export const execute_rework: Rules['execute_rework'] = ({ subject: s, links: l }, nowUs) => {
  if (
    s.lot_qty <= 0 ||
    s.good_primary_qty < 0 ||
    s.good_reworked_qty < 0 ||
    s.held_rework_qty < 0 ||
    s.scrapped_qty < 0 ||
    s.rework_executed_qty < 0 ||
    s.request_rework_qty <= 0 ||
    s.lot_qty > 1000000 ||
    s.good_primary_qty > 1000000 ||
    s.good_reworked_qty > 1000000 ||
    s.held_rework_qty > 1000000 ||
    s.scrapped_qty > 1000000 ||
    s.rework_executed_qty > 1000000 ||
    s.request_rework_qty > 1000000
  ) {
    return { kind: 'deny', code: 'invalid_quantity', reason: 'Containment lot quantities must be valid.' };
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
      reason: 'Rework execution is forbidden without a registered rework order.',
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
      reason: 'Registered rework order quantity must be backed by held non-conforming quantity.',
    };
  }
  if (l.rework_order_id.rework_operator_id <= 0) {
    return {
      kind: 'deny',
      code: 'invalid_rework_operator',
      reason: 'Rework order must identify a positive rework operator identifier.',
    };
  }
  const after_executed = s.rework_executed_qty + s.request_rework_qty;
  if (s.rework_executed_qty > l.rework_order_id.authorized_qty || after_executed > l.rework_order_id.authorized_qty) {
    return {
      kind: 'deny',
      code: 'exceeds_authorized_rework',
      reason: 'Requested rework execution exceeds authorized rework order quantity.',
    };
  }
  return {
    kind: 'propose',
    intent: 'record_rework_execution',
    params: { qty: s.request_rework_qty },
    reason: 'Record rework execution against registered held non-conforming pieces.',
  };
};
