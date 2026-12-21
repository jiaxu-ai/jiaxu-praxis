import type { Model } from '@jiaxu/modeling';

// Fictional shop-floor execution model across day and night shifts with a shared
// shift metrology resource calendar and quality-gated customer shipment release.
export default {
  namespace: 'shift_metrology',
  version: 1,
  objects: {
    metrology_window: {
      shift_code: { type: 'text' },
      is_night_shift: { type: 'bool' },
      window_open: { type: 'bool' },
      capacity_minutes: { type: 'int' },
      used_minutes: { type: 'int' },
      free_minutes: { type: 'int' },
      requested_minutes: { type: 'int' },
      next_day_window_id: { type: 'int' },
    },
    inspection_slot: {
      window_id: { ref: 'metrology_window' },
      slot_kind: { type: 'text' },
      booked_minutes: { type: 'int' },
      cmm_required: { type: 'bool' },
    },
    production_lot: {
      window_id: { ref: 'metrology_window' },
      lot_code: { type: 'text' },
      planned_qty: { type: 'int' },
      remaining_machining_qty: { type: 'int' },
      machined_qty: { type: 'int' },
      pending_qc_qty: { type: 'int' },
      qc_released_qty: { type: 'int' },
      qc_available_qty: { type: 'int' },
      shipped_qty: { type: 'int' },
      request_qty: { type: 'int' },
      inspection_minutes_needed: { type: 'int' },
      operator_self_checked: { type: 'bool' },
      machine_telemetry_ok: { type: 'bool' },
      first_piece_verified: { type: 'bool' },
      gauge_verified: { type: 'bool' },
      cmm_ready: { type: 'bool' },
      cmm_verified: { type: 'bool' },
      qc_released: { type: 'bool' },
      queued_window_id: { type: 'int' },
    },
  },
  bindings: {
    metrology_window: {
      source: 'quality.shift_metrology_calendar_v1',
      scope: 'entity',
      asOf: 'snapshot_at_us',
      fields: {
        shift_code: 'shift_name',
        is_night_shift: 'night_window',
        window_open: 'is_open',
        capacity_minutes: 'total_capacity_min',
        used_minutes: 'booked_capacity_min',
        free_minutes: 'available_capacity_min',
        requested_minutes: 'request_duration_min',
        next_day_window_id: 'next_open_day_window_id',
      },
    },
    inspection_slot: {
      source: 'quality.metrology_slot_booking_v1',
      scope: 'entity',
      asOf: 'booked_at_us',
      fields: {
        window_id: 'calendar_window_id',
        slot_kind: 'inspection_stage',
        booked_minutes: 'reserved_min',
        cmm_required: 'uses_cmm',
      },
    },
    production_lot: {
      source: 'shopfloor.production_lot_ledger_v1',
      scope: 'entity',
      asOf: 'updated_at_us',
      fields: {
        window_id: 'active_window_id',
        lot_code: 'lot_number',
        planned_qty: 'target_qty',
        remaining_machining_qty: 'unmachined_qty',
        machined_qty: 'completed_machining_qty',
        pending_qc_qty: 'awaiting_qc_qty',
        qc_released_qty: 'formal_qc_released_qty',
        qc_available_qty: 'unshipped_qc_released_qty',
        shipped_qty: 'dispatched_qty',
        request_qty: 'requested_step_qty',
        inspection_minutes_needed: 'required_metrology_min',
        operator_self_checked: 'self_check_logged',
        machine_telemetry_ok: 'spindle_telemetry_nominal',
        first_piece_verified: 'first_article_passed',
        gauge_verified: 'calibrated_gauge_passed',
        cmm_ready: 'cmm_program_measured',
        cmm_verified: 'cmm_signed_off',
        qc_released: 'formal_qc_signed_off',
        queued_window_id: 'deferred_to_window_id',
      },
    },
  },
  invariants: {
    metrology_window: {
      nonNegative: ['capacity_minutes', 'used_minutes', 'free_minutes'],
      conserve: [['used_minutes', 'free_minutes']],
      bounds: {
        capacity_minutes: { min: 0, max: 480 },
        used_minutes: { min: 0, max: 480 },
        free_minutes: { min: 0, max: 480 },
      },
    },
    production_lot: {
      nonNegative: [
        'planned_qty',
        'remaining_machining_qty',
        'machined_qty',
        'pending_qc_qty',
        'qc_released_qty',
        'qc_available_qty',
        'shipped_qty',
        'queued_window_id',
      ],
      conserve: [
        ['remaining_machining_qty', 'pending_qc_qty', 'qc_available_qty', 'shipped_qty'],
        ['remaining_machining_qty', 'machined_qty'],
      ],
      bounds: {
        planned_qty: { min: 0, max: 1000000 },
        remaining_machining_qty: { min: 0, max: 1000000 },
        machined_qty: { min: 0, max: 1000000 },
        pending_qc_qty: { min: 0, max: 1000000 },
        qc_released_qty: { min: 0, max: 1000000 },
        qc_available_qty: { min: 0, max: 1000000 },
        shipped_qty: { min: 0, max: 1000000 },
      },
    },
  },
  decisions: {
    record_machining_progress: {
      on: 'production_lot',
      via: ['window_id'],
      select: {
        production_lot: [
          'window_id',
          'planned_qty',
          'remaining_machining_qty',
          'machined_qty',
          'pending_qc_qty',
          'qc_released_qty',
          'qc_available_qty',
          'shipped_qty',
          'request_qty',
          'operator_self_checked',
          'machine_telemetry_ok',
          'cmm_verified',
          'qc_released',
          'queued_window_id',
        ],
        metrology_window: ['is_night_shift', 'window_open', 'capacity_minutes'],
      },
      needs: {
        operator_self_check: {
          missing: ['operator_self_checked'],
          suppliedBy: 'machine_operator',
        },
      },
      answer: {
        remaining_to_machine: { type: 'int' },
        pending_qc_qty: { type: 'int' },
        night_shift: { type: 'bool' },
      },
      intents: {
        advance_machining: {
          qty: { type: 'int' },
          self_checked: { type: 'bool' },
        },
      },
      transitions: {
        advance_machining: {
          remaining_machining_qty: { sub: 'qty' },
          machined_qty: { add: 'qty' },
          pending_qc_qty: { add: 'qty' },
          operator_self_checked: 'self_checked',
        },
      },
    },
    book_metrology_capacity: {
      on: 'metrology_window',
      collections: {
        slots: { of: 'inspection_slot', via: 'window_id' },
      },
      select: {
        metrology_window: [
          'is_night_shift',
          'window_open',
          'capacity_minutes',
          'used_minutes',
          'free_minutes',
          'requested_minutes',
          'next_day_window_id',
        ],
        inspection_slot: ['window_id', 'booked_minutes', 'cmm_required'],
      },
      answer: {
        bookable_minutes: { type: 'int' },
        shortfall_minutes: { type: 'int' },
        active_bookings: { type: 'int' },
        queued_to_window_id: { type: 'int' },
      },
      intents: {
        reserve_metrology_slot: {
          minutes: { type: 'int' },
          active_bookings: { type: 'int' },
        },
      },
      transitions: {
        reserve_metrology_slot: {
          used_minutes: { add: 'minutes' },
          free_minutes: { sub: 'minutes' },
        },
      },
    },
    release_lot_quality: {
      on: 'production_lot',
      via: ['window_id'],
      select: {
        production_lot: [
          'window_id',
          'planned_qty',
          'remaining_machining_qty',
          'machined_qty',
          'pending_qc_qty',
          'qc_released_qty',
          'qc_available_qty',
          'shipped_qty',
          'request_qty',
          'inspection_minutes_needed',
          'operator_self_checked',
          'machine_telemetry_ok',
          'first_piece_verified',
          'gauge_verified',
          'cmm_ready',
          'cmm_verified',
          'qc_released',
          'queued_window_id',
        ],
        metrology_window: [
          'is_night_shift',
          'window_open',
          'capacity_minutes',
          'used_minutes',
          'free_minutes',
          'next_day_window_id',
        ],
      },
      needs: {
        first_piece_inspection: {
          missing: ['first_piece_verified'],
          suppliedBy: 'metrology_inspector',
        },
        gauge_verification: {
          missing: ['gauge_verified'],
          suppliedBy: 'metrology_inspector',
        },
        cmm_measurement: {
          missing: ['cmm_ready'],
          suppliedBy: 'cmm_inspector',
        },
      },
      answer: {
        releasable_qty: { type: 'int' },
        pending_gap_qty: { type: 'int' },
        queued_to_window_id: { type: 'int' },
      },
      intents: {
        approve_quality_release: {
          qty: { type: 'int' },
          cmm_ok: { type: 'bool' },
          released: { type: 'bool' },
          cleared_window_id: { type: 'int' },
        },
        queue_for_day_shift: {
          next_window_id: { type: 'int' },
        },
      },
      transitions: {
        approve_quality_release: {
          pending_qc_qty: { sub: 'qty' },
          qc_available_qty: { add: 'qty' },
          qc_released_qty: { add: 'qty' },
          cmm_verified: 'cmm_ok',
          qc_released: 'released',
          queued_window_id: 'cleared_window_id',
        },
        queue_for_day_shift: {
          queued_window_id: 'next_window_id',
        },
      },
    },
    release_customer_shipment: {
      on: 'production_lot',
      via: ['window_id'],
      select: {
        production_lot: [
          'window_id',
          'planned_qty',
          'remaining_machining_qty',
          'machined_qty',
          'pending_qc_qty',
          'qc_released_qty',
          'qc_available_qty',
          'shipped_qty',
          'request_qty',
          'operator_self_checked',
          'machine_telemetry_ok',
          'cmm_verified',
          'qc_released',
          'queued_window_id',
        ],
        metrology_window: ['is_night_shift', 'window_open'],
      },
      needs: {
        formal_quality_release: {
          missing: ['qc_released', 'cmm_verified', 'qc_released_qty'],
          suppliedBy: 'quality_inspector',
        },
      },
      answer: {
        shippable_qty: { type: 'int' },
        unreleased_gap_qty: { type: 'int' },
      },
      intents: {
        ship_released_lot: {
          qty: { type: 'int' },
        },
      },
      transitions: {
        ship_released_lot: {
          qc_available_qty: { sub: 'qty' },
          shipped_qty: { add: 'qty' },
        },
      },
    },
  },
} as const satisfies Model;
