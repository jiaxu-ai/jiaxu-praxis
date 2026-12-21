import assert from 'node:assert/strict';
import { instantToUs, preview, projectBoundRow, reconcile, simulate, type Grant } from '@jiaxu/modeling';
import { digest, model } from '../build/shift-metrology/contract.ts';
import { book_metrology_capacity } from './shift-metrology/book-metrology-capacity.rule.ts';
import { record_machining_progress } from './shift-metrology/record-machining-progress.rule.ts';
import { release_customer_shipment } from './shift-metrology/release-customer-shipment.rule.ts';
import { release_lot_quality } from './shift-metrology/release-lot-quality.rule.ts';

// Fictional demonstration of shift-gated quality release, shared metrology resource
// calendar capacity & queueing, and quality-gated customer shipment release.
const clockUs = instantToUs('2026-12-16T22:30:00Z')!;

function grantFor(decision: string, id = 501, revision = 'lot-r1'): Grant {
  return {
    tenant_id: 10,
    entity_id: 2,
    id,
    revision,
    actor: 'demo-supervisor',
    namespace: model.namespace,
    version: model.version,
    modelDigest: digest,
    ruleVersion: 'v1',
    decision,
    expiresUs: clockUs + 86_400_000_000,
  };
}

export function runShiftMetrologyDemo() {
  const nightWindow = projectBoundRow(
    model,
    'metrology_window',
    {
      tenant_id: 10,
      entity_id: 2,
      id: 80,
      revision: 'win-night-1',
      snapshot_at_us: clockUs,
      shift_name: 'night',
      night_window: true,
      is_open: false,
      total_capacity_min: 0,
      booked_capacity_min: 0,
      available_capacity_min: 0,
      request_duration_min: 45,
      next_open_day_window_id: 81,
    },
    'release_lot_quality',
  )!;

  const dayWindow = {
    tenant_id: 10,
    entity_id: 2,
    id: 81,
    revision: 'win-day-1',
    is_night_shift: false,
    window_open: true,
    capacity_minutes: 240,
    used_minutes: 150,
    free_minutes: 90,
    requested_minutes: 60,
    next_day_window_id: 82,
  };

  const baseLot = {
    tenant_id: 10,
    entity_id: 2,
    id: 501,
    revision: 'lot-r1',
    window_id: 80,
    planned_qty: 20,
    remaining_machining_qty: 8,
    machined_qty: 12,
    pending_qc_qty: 12,
    qc_released_qty: 0,
    qc_available_qty: 0,
    shipped_qty: 0,
    request_qty: 8,
    inspection_minutes_needed: 60,
    operator_self_checked: true,
    machine_telemetry_ok: true,
    first_piece_verified: true,
    gauge_verified: true,
    cmm_ready: false,
    cmm_verified: false,
    qc_released: false,
    queued_window_id: 0,
  };

  // 1. Night shift permits machining progress and operator self-check observation.
  const nightMachining = preview(
    model,
    'record_machining_progress',
    grantFor('record_machining_progress'),
    clockUs,
    {
      subject: {
        tenant_id: 10,
        entity_id: 2,
        id: 501,
        revision: 'lot-r1',
        window_id: 80,
        planned_qty: 20,
        remaining_machining_qty: 8,
        machined_qty: 12,
        pending_qc_qty: 12,
        qc_released_qty: 0,
        qc_available_qty: 0,
        shipped_qty: 0,
        request_qty: 8,
        operator_self_checked: true,
        machine_telemetry_ok: true,
        cmm_verified: false,
        qc_released: false,
        queued_window_id: 0,
      },
      links: {
        window_id: {
          tenant_id: 10,
          entity_id: 2,
          id: 80,
          revision: 'win-night-1',
          is_night_shift: true,
          window_open: false,
          capacity_minutes: 0,
        },
      },
    },
    { version: 'v1', decide: record_machining_progress },
  );
  assert.equal(nightMachining.kind, 'propose');

  // 2. Night shift hard-blocks CMM signoff / quality release and queues unqueued lots to window 81.
  const nightTrajectory = simulate(
    model,
    'release_lot_quality',
    grantFor('release_lot_quality'),
    [clockUs, clockUs + 1_000_000],
    {
      subject: { ...baseLot, remaining_machining_qty: 0, machined_qty: 20, pending_qc_qty: 20, request_qty: 20 },
      links: { window_id: nightWindow },
    },
    { version: 'v1', decide: release_lot_quality },
  );
  assert.equal(nightTrajectory.length, 2);
  assert.equal(nightTrajectory[0]?.decision.kind, 'propose');
  assert.equal(nightTrajectory[1]?.decision.kind, 'deny');

  // 3. Shared day-shift metrology calendar enforces set-complete bookings and bounded capacity.
  const calendarBooking = preview(
    model,
    'book_metrology_capacity',
    grantFor('book_metrology_capacity', 81, 'win-day-1'),
    clockUs + 36_000_000_000,
    {
      subject: dayWindow,
      links: {},
      collections: {
        slots: {
          complete: true,
          items: [
            { tenant_id: 10, entity_id: 2, id: 901, revision: 'slot-1', window_id: 81, booked_minutes: 90, cmm_required: true },
            { tenant_id: 10, entity_id: 2, id: 902, revision: 'slot-2', window_id: 81, booked_minutes: 60, cmm_required: false },
          ],
        },
      },
    },
    { version: 'v1', decide: book_metrology_capacity },
  );
  assert.equal(calendarBooking.kind, 'propose');

  // 4. Shipment never substitutes operator observation or telemetry for formal QC release.
  const blockedShipment = preview(
    model,
    'release_customer_shipment',
    grantFor('release_customer_shipment'),
    clockUs + 36_000_000_000,
    {
      subject: {
        tenant_id: 10,
        entity_id: 2,
        id: 501,
        revision: 'lot-r1',
        window_id: 81,
        planned_qty: 20,
        remaining_machining_qty: 0,
        machined_qty: 20,
        pending_qc_qty: 20,
        qc_released_qty: 0,
        qc_available_qty: 0,
        shipped_qty: 0,
        request_qty: 10,
        operator_self_checked: true,
        machine_telemetry_ok: true,
        cmm_verified: false,
        qc_released: false,
        queued_window_id: 81,
      },
      links: {
        window_id: {
          tenant_id: 10,
          entity_id: 2,
          id: 81,
          revision: 'win-day-1',
          is_night_shift: false,
          window_open: true,
        },
      },
    },
    { version: 'v1', decide: release_customer_shipment },
  );
  assert.equal(blockedShipment.kind, 'need');

  const drift = reconcile(
    model,
    'metrology_window',
    { used_minutes: 210, free_minutes: 30 },
    { used_minutes: 225, free_minutes: 15 },
    ['used_minutes', 'free_minutes'],
  );
  assert.equal(drift.matched, false);

  return { nightMachining, nightTrajectory, calendarBooking, blockedShipment, drift };
}

if (import.meta.main) {
  console.log(JSON.stringify(runShiftMetrologyDemo(), null, 2));
}
