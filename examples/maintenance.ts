import { instantToUs, preview, type Grant } from '@jiaxu/modeling';
import { digest, model, type Rows, type Rules } from '../build/maintenance/contract.ts';

// Fictional cycle counts for a read-only example. No equipment instructions or service scheduling.
export const reviewDue: Rules['review_due'] = ({ subject, links }) => {
  const interval = links.plan_id.review_interval_cycles;
  const { current_cycles: current, last_service_cycles: previous } = subject;
  if (interval <= 0)
    return { kind: 'deny', code: 'invalid_interval', reason: 'The review interval must be positive.' };
  if (current === null || previous === null)
    return { kind: 'need', code: 'missing_counters', reason: 'Both counter readings are required.' };
  if (current < 0 || previous < 0)
    return { kind: 'deny', code: 'invalid_counter', reason: 'Cycle counts cannot be negative.' };
  if (current < previous)
    return {
      kind: 'need',
      code: 'counter_reset',
      reason: 'Check the counter history for a reset or replacement.',
    };
  const elapsed = current - previous;
  return {
    kind: 'answer',
    value: {
      review_due: elapsed >= interval,
      elapsed_cycles: elapsed,
      remaining_cycles: Math.max(0, interval - elapsed),
    },
    reason: elapsed >= interval ? 'Review point reached.' : 'Review point not reached.',
  };
};

const at = instantToUs('2026-01-15T09:00:00Z')!;
const scope = { tenant_id: 1, entity_id: 2 };
export const machine: Rows['machine'] = {
  ...scope,
  id: 21,
  revision: 'm1',
  plan_id: 7,
  current_cycles: 350,
  last_service_cycles: 300,
};
export const plan: Rows['plan'] = { ...scope, id: 7, revision: 'p1', review_interval_cycles: 50 };
const grant: Grant = {
  ...scope,
  id: machine.id,
  revision: machine.revision,
  modelDigest: digest,
  ruleVersion: 'v1',
  actor: 'demo-planner',
  namespace: model.namespace,
  version: model.version,
  decision: 'review_due',
  expiresUs: at + 60_000_000,
};

export function demo(subject = machine, policy = plan) {
  return preview(
    model,
    'review_due',
    grant,
    at,
    { subject, links: { plan_id: policy } },
    { version: 'v1', decide: reviewDue },
  );
}

if (import.meta.main) console.log(JSON.stringify(demo(), null, 2));
