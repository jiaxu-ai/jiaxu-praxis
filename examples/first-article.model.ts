import type { Model } from '@jiaxu/modeling';

// All dimensions are integer micrometres. This model describes a single
// measured characteristic, not acceptance of a part, batch or customer delivery.
export default {
  namespace: 'machining',
  version: 1,
  objects: {
    specification: {
      drawing_ref: { type: 'text' },
      feature: { type: 'text' },
      lower_um: { type: 'int' },
      upper_um: { type: 'int' },
    },
    reading: {
      specification_id: { ref: 'specification' },
      drawing_ref: { type: 'text' },
      feature: { type: 'text' },
      measured_um: { type: 'int', nullable: true },
      gauge_valid_at_measurement: { type: 'bool', nullable: true },
      measured_on: { type: 'date' },
    },
  },
  decisions: {
    inspect: {
      on: 'reading',
      via: ['specification_id'],
      answer: { within_limits: { type: 'bool' } },
      intents: {
        request_remeasurement: { measured_um: { type: 'int' }, feature: { type: 'text' } },
      },
    },
    lookup: {
      on: 'reading',
      select: { reading: ['feature', 'drawing_ref'] },
      answer: { feature: { type: 'text' } },
    },
  },
} as const satisfies Model;
