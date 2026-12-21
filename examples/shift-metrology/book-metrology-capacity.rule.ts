import { count, sum } from '@jiaxu/modeling';
import type { Rules } from '../../build/shift-metrology/contract.ts';

// Shared shift metrology resource calendar: night shift capacity is zero and deterministically
// queues pending inspections to next_day_window_id; day shift enforces used_minutes <= capacity_minutes.
export const book_metrology_capacity: Rules['book_metrology_capacity'] = (
  { subject: s, collections: c },
  nowUs,
) => {
  if (
    s.capacity_minutes < 0 ||
    s.capacity_minutes > 480 ||
    s.used_minutes < 0 ||
    s.used_minutes > 480 ||
    s.free_minutes < 0 ||
    s.free_minutes > 480 ||
    s.requested_minutes <= 0 ||
    s.requested_minutes > 480
  ) {
    return {
      kind: 'deny',
      code: 'invalid_metrology_minutes',
      reason: 'Metrology calendar minutes must stay within [0, 480].',
    };
  }
  const active_bookings = count(c.slots);
  const booked_sum = sum(c.slots, 'booked_minutes');
  if (s.is_night_shift) {
    if (s.capacity_minutes !== 0 || s.used_minutes !== 0 || s.free_minutes !== 0 || booked_sum !== 0 || active_bookings !== 0) {
      return {
        kind: 'deny',
        code: 'night_capacity_must_be_zero',
        reason: 'Night-shift metrology resource capacity and bookings must be zero.',
      };
    }
    if (s.next_day_window_id <= 0) {
      return {
        kind: 'deny',
        code: 'missing_next_day_window',
        reason: 'A valid next open day-shift window identifier is required to queue night-shift lots.',
      };
    }
    return {
      kind: 'answer',
      value: {
        bookable_minutes: 0,
        shortfall_minutes: s.requested_minutes,
        active_bookings: 0,
        queued_to_window_id: s.next_day_window_id,
      },
      reason: 'Night-shift metrology is closed; queue inspection to the next open day-shift window.',
    };
  }
  const total_window = s.used_minutes + s.free_minutes;
  if (total_window !== s.capacity_minutes || s.used_minutes > s.capacity_minutes) {
    return {
      kind: 'deny',
      code: 'calendar_conservation_mismatch',
      reason: 'Used and free metrology minutes must sum to shift capacity.',
    };
  }
  if (booked_sum !== s.used_minutes) {
    return {
      kind: 'deny',
      code: 'slot_sum_mismatch',
      reason: 'Booked inspection slots must reconcile with used metrology minutes.',
    };
  }
  if (!s.window_open) {
    if (s.next_day_window_id <= 0) {
      return {
        kind: 'deny',
        code: 'missing_next_day_window',
        reason: 'Closed metrology window requires a valid next open day-shift window.',
      };
    }
    return {
      kind: 'answer',
      value: {
        bookable_minutes: 0,
        shortfall_minutes: s.requested_minutes,
        active_bookings: active_bookings,
        queued_to_window_id: s.next_day_window_id,
      },
      reason: 'Day-shift window is closed; queue inspection to the next open day-shift window.',
    };
  }
  if (s.free_minutes < s.requested_minutes) {
    if (s.next_day_window_id <= 0) {
      return {
        kind: 'deny',
        code: 'missing_next_day_window',
        reason: 'Exhausted metrology window requires a valid next open day-shift window.',
      };
    }
    const shortfall = s.requested_minutes - s.free_minutes;
    return {
      kind: 'answer',
      value: {
        bookable_minutes: s.free_minutes,
        shortfall_minutes: shortfall,
        active_bookings: active_bookings,
        queued_to_window_id: s.next_day_window_id,
      },
      reason: 'Insufficient day-shift metrology capacity; queue lot to next open day-shift window.',
    };
  }
  return {
    kind: 'propose',
    intent: 'reserve_metrology_slot',
    params: { minutes: s.requested_minutes, active_bookings: active_bookings },
    reason: 'Reserve bounded metrology capacity on the open day-shift calendar.',
  };
};
