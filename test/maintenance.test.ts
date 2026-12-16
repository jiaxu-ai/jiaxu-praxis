import assert from 'node:assert/strict';
import test from 'node:test';
import { demo, machine, plan } from '../examples/maintenance.ts';

test('maintenance review compares elapsed cycles, including the threshold, without an intent', () => {
  for (const current_cycles of [349, 350, 351]) {
    const result = demo({ ...machine, current_cycles });
    assert.equal(result.kind, 'answer');
    assert.deepEqual(result.value, {
      review_due: current_cycles >= 350,
      elapsed_cycles: current_cycles - 300,
      remaining_cycles: Math.max(0, 350 - current_cycles),
    });
    assert.equal(
      result.reason,
      current_cycles < 350 ? 'Review point not reached.' : 'Review point reached.',
    );
    assert.equal('intent' in result, false);
  }
  assert.equal(demo({ ...machine, current_cycles: 0, last_service_cycles: 0 }).kind, 'answer');
});

test('missing readings and counter rollback require evidence', () => {
  assert.equal(demo({ ...machine, current_cycles: null }).kind, 'need');
  assert.equal(demo({ ...machine, last_service_cycles: null }).kind, 'need');
  const reset = demo({ ...machine, current_cycles: 299 });
  assert.equal(reset.kind, 'need');
  assert.match(reset.reason, /reset/);
});

test('negative counters, invalid intervals and unrelated plans are refused', () => {
  assert.equal(demo({ ...machine, current_cycles: -1 }).kind, 'deny');
  assert.equal(demo({ ...machine, last_service_cycles: -1 }).kind, 'deny');
  assert.equal(demo(machine, { ...plan, review_interval_cycles: 0 }).kind, 'deny');
  assert.equal(demo(machine, { ...plan, id: plan.id + 1 }).kind, 'deny');
});
