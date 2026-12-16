import type { Model } from '@jiaxu/modeling';

export default {
  namespace: 'maintenance',
  version: 1,
  objects: {
    plan: { review_interval_cycles: { type: 'int' } },
    machine: {
      plan_id: { ref: 'plan' },
      current_cycles: { type: 'int', nullable: true },
      last_service_cycles: { type: 'int', nullable: true },
    },
  },
  decisions: {
    review_due: { on: 'machine', via: ['plan_id'] },
  },
} as const satisfies Model;
