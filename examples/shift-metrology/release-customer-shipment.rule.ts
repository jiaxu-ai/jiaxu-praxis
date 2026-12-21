import type { Rules } from '../../build/shift-metrology/contract.ts';

// Customer shipment release requires independent quality release covering shipped quantity
// (shipped_qty <= qc_released_qty <= machined_qty <= planned_qty), never substituting
// operator self-check observation or machine telemetry for formal quality release.
export const release_customer_shipment: Rules['release_customer_shipment'] = (
  { subject: s },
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
    return { kind: 'deny', code: 'invalid_quantity', reason: 'Shipment and lot quantities must be valid.' };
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
  if (!s.qc_released || !s.cmm_verified || s.qc_released_qty <= 0) {
    return {
      kind: 'need',
      code: 'formal_quality_release',
      reason: 'Operator observation and machine telemetry cannot substitute for formal quality release.',
    };
  }
  if (s.qc_available_qty < s.request_qty) {
    const unreleased_gap = s.request_qty - s.qc_available_qty;
    return {
      kind: 'answer',
      value: {
        shippable_qty: s.qc_available_qty,
        unreleased_gap_qty: unreleased_gap,
      },
      reason: 'Independent quality release quantity does not cover the requested customer shipment.',
    };
  }
  return {
    kind: 'propose',
    intent: 'ship_released_lot',
    params: { qty: s.request_qty },
    reason: 'Release formally QC-approved quantity for customer shipment.',
  };
};
