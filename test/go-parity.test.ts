// Compile, vet and run the generated Go next to preview(). TS/Go agreement only shows that the
// compiler preserved the rule. The expectations below are written independently of both, and
// they include the predicted state changes, which agreement alone can never check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { modelDigest, preview, simulate, type Model } from '@jiaxu/modeling';
import { compileGo } from '@jiaxu/modeling/go';

const go = (() => {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
// CI must run these. A contributor without Go still gets every other test.
const skip = !go && !process.env.CI ? 'Go is not installed' : false;

const max = Number.MAX_SAFE_INTEGER;
// The runner lives in its own Go file. It is copied next to each generated policy.
const runner = readFileSync(new URL('./go-runner/main.go', import.meta.url), 'utf8');

type Case = { nowUs: number; subject: Record<string, number | boolean>; expect?: unknown };
type TrajectoryCase = {
  clocksUs: number[];
  subject: Record<string, number | boolean>;
  expectSteps?: unknown[];
};

async function compare(model: Model, rule: string, cases: Case[], trajectories: TrajectoryCase[] = []) {
  const source = 'export default ' + JSON.stringify(model) + ' as const;';
  const { go: program, manifest } = compileGo(source, rule);
  const dir = mkdtempSync(join(tmpdir(), 'praxis-go-'));
  try {
    writeFileSync(join(dir, 'go.mod'), 'module parity\n\ngo 1.24\n');
    execFileSync('mkdir', [join(dir, 'policy')]);
    writeFileSync(join(dir, 'policy/generated.go'), program);
    writeFileSync(join(dir, 'main.go'), runner);
    writeFileSync(join(dir, 'rule.mts'), rule);
    const env = { ...process.env, GOWORK: 'off', GOPROXY: 'off', GOFLAGS: '-mod=mod' };
    execFileSync('gofmt', ['-l', '.'], { cwd: dir, env });
    execFileSync('go', ['vet', './...'], { cwd: dir, env, stdio: 'pipe' });
    const payload = [
      ...cases.map((c) => ({ NowUs: c.nowUs, Subject: c.subject })),
      ...trajectories.map((t) => ({ ClocksUs: t.clocksUs, Subject: t.subject })),
    ];
    const results = JSON.parse(
      execFileSync('go', ['run', '.'], {
        cwd: dir,
        env,
        input: JSON.stringify(payload),
        encoding: 'utf8',
      }),
    ) as Record<string, unknown>[];
    const decide = (await import(pathToFileURL(join(dir, 'rule.mts')).href))[manifest.decision];
    const identity = { tenant_id: 1, entity_id: 1, id: 1, revision: 'r1' };
    const grant = {
      ...identity,
      actor: 'fixture',
      namespace: model.namespace,
      version: model.version,
      modelDigest: manifest.modelDigest,
      ruleVersion: manifest.digest,
      decision: manifest.decision,
      expiresUs: max,
    };
    cases.forEach((c, i) => {
      const ts = preview(
        model,
        manifest.decision,
        grant,
        c.nowUs,
        { subject: { ...identity, ...c.subject }, links: {} },
        { version: manifest.digest, decide },
      );
      const { trace, mode, evidence, ...outcome } = ts as Record<string, unknown>;
      const context = JSON.stringify(c);
      assert.deepEqual(results[i], {
        Next: { ...c.subject, ...(ts.changes ?? {}) },
        Decision: outcome,
      }, context);
      if (c.expect) assert.deepEqual(outcome, c.expect, context);
    });
    trajectories.forEach((t, j) => {
      const baseline = structuredClone({ subject: { ...identity, ...t.subject }, links: {} });
      const tsSteps = simulate(
        model,
        manifest.decision,
        grant,
        t.clocksUs,
        baseline,
        { version: manifest.digest, decide },
      );
      // Verify TS baseline remained completely untouched.
      assert.deepEqual(baseline, { subject: { ...identity, ...t.subject }, links: {} });
      const normalizedTsSteps = tsSteps.map((s) => {
        const { trace, mode, evidence, ...decision } = s.decision as Record<string, unknown>;
        const { tenant_id, entity_id, id, revision, ...next } = (s.next ?? {}) as Record<string, unknown>;
        return {
          step: s.step,
          nowUs: s.nowUs,
          hypothetical: s.hypothetical,
          next,
          decision,
        };
      });
      const goEntry = results[cases.length + j] as { Steps?: unknown[] };
      const goSteps = goEntry.Steps ?? [];
      const context = JSON.stringify(t);
      assert.deepEqual(goSteps, normalizedTsSteps, context);
      if (t.expectSteps) assert.deepEqual(normalizedTsSteps, t.expectSteps, context);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const tool = {
  namespace: 'workcell',
  version: 1,
  objects: { tool: { used: { type: 'int' }, limit: { type: 'int' }, ready: { type: 'bool' } } },
  decisions: {
    index: {
      on: 'tool',
      answer: { left: { type: 'int' } },
      intents: { rotate: { next: { type: 'int' } } },
      transitions: { rotate: { used: 'next' } },
    },
  },
} as const satisfies Model;
const index = `export const index = ({ subject: s }, nowUs: number) => {
  if (!s.ready) return { kind: 'need', code: 'setup', reason: 'Check setup.' };
  const next = s.used + 1;
  if (next > s.limit) return { kind: 'answer', value: { left: 0 }, reason: 'At the limit.' };
  const left = s.limit - next;
  if (left < 1) return { kind: 'propose', intent: 'rotate', params: { next: next }, reason: 'Last position.' };
  return { kind: 'propose', intent: 'rotate', params: { next: next }, reason: 'Index one position.' };
};`;
const rotate = (next: number, reason: string) => ({
  kind: 'propose',
  intent: 'rotate',
  params: { next },
  changes: { used: next },
  reason,
});

test('generated Go compiles, vets and matches preview() including the predicted change', { skip }, async () => {
  const at = (used: number, limit: number, ready = true, nowUs = 1) => ({ nowUs, subject: { used, limit, ready } });
  const cases: Case[] = [
    { ...at(2, 8), expect: rotate(3, 'Index one position.') },
    { ...at(7, 8), expect: rotate(8, 'Last position.') },
    { ...at(8, 8), expect: { kind: 'answer', value: { left: 0 }, reason: 'At the limit.' } },
    { ...at(2, 8, false), expect: { kind: 'need', code: 'setup', reason: 'Check setup.' } },
    // used + 1 is 2^53, above any safe limit: both compare the exact double and answer.
    { ...at(max, max), expect: { kind: 'answer', value: { left: 0 }, reason: 'At the limit.' } },
    { ...at(2 ** 53, 8), expect: { kind: 'deny', code: 'invalid_subject_shape', reason: 'invalid_subject_shape' } },
    { ...at(2, 8, true, 2 ** 53), expect: { kind: 'deny', code: 'not_authorized', reason: 'not_authorized' } },
  ];
  for (const used of [-max, -1, 0, 1, max - 1, max])
    for (const limit of [-max, 0, 1, 2, max]) for (const ready of [false, true]) cases.push(at(used, limit, ready));
  await compare(tool, index, cases);
});

test('an intermediate value beyond 2^53 gives the same decision in TS and Go', { skip }, async () => {
  const machine = {
    namespace: 'cycle_demo',
    version: 1,
    objects: { machine: { cycles: { type: 'int' }, previous_cycles: { type: 'int' } } },
    decisions: {
      review: {
        on: 'machine',
        answer: { due: { type: 'bool' }, elapsed: { type: 'int' } },
        intents: { request_review: { cap: { type: 'int' } } },
      },
    },
  } as const satisfies Model;
  const review = `export const review = ({ subject: s }, nowUs: number) => {
  const elapsed = s.cycles - s.previous_cycles;
  if (elapsed >= 50) return { kind: 'propose', intent: 'request_review', params: { cap: 50 }, reason: 'Review due.' };
  return { kind: 'answer', value: { due: false, elapsed: elapsed }, reason: 'Below threshold.' };
};`;
  const at = (cycles: number, previous_cycles: number) => ({ nowUs: 1, subject: { cycles, previous_cycles } });
  // 2^53 is exact in a double; JavaScript proposes, and Go no longer refuses.
  const due = { kind: 'propose', intent: 'request_review', params: { cap: 50 }, reason: 'Review due.' };
  const cases: Case[] = [
    { ...at(max, -1), expect: due },
    { ...at(max, -max), expect: due },
    { ...at(60, 20), expect: { kind: 'answer', value: { due: false, elapsed: 40 }, reason: 'Below threshold.' } },
    // The answer would carry -2^54 + 2: TS rejects that result, and so does Go.
    { ...at(-max, max), expect: { kind: 'deny', code: 'invalid_result', reason: 'invalid_result' } },
  ];
  for (const cycles of [-max, -2, 0, 49, 50, max]) for (const previous of [-max, -1, 0, max]) cases.push(at(cycles, previous));
  await compare(machine, review, cases);
});

test(
  'increment transitions, conservation invariants, structured needs, gap answers and multi-step Simulate match in TS and Go',
  { skip },
  async () => {
    const stock = {
      namespace: 'inventory',
      version: 1,
      objects: {
        bin: {
          free: { type: 'int' },
          reserved: { type: 'int' },
          requested: { type: 'int' },
          counted: { type: 'bool' },
        },
      },
      invariants: {
        bin: {
          nonNegative: ['free', 'reserved'],
          conserve: [['free', 'reserved']],
        },
      },
      decisions: {
        allocate: {
          on: 'bin',
          needs: {
            cycle_count: {
              missing: ['counted', 'free'],
              suppliedBy: 'warehouse_counter',
            },
          },
          answer: {
            confirmable: { type: 'int' },
            gap: { type: 'int' },
            missing_fact: { type: 'text' },
          },
          intents: {
            reserve_stock: { qty: { type: 'int' } },
          },
          transitions: {
            reserve_stock: {
              free: { sub: 'qty' },
              reserved: { add: 'qty' },
            },
          },
        },
      },
    } as const satisfies Model;

    const allocate = `export const allocate = ({ subject: s }, nowUs: number) => {
  if (!s.counted) return { kind: 'need', code: 'cycle_count', reason: 'Verify physical count.' };
  if (s.requested <= 0) return { kind: 'deny', code: 'invalid_request', reason: 'Request must be positive.' };
  if (s.free < s.requested) {
    if (s.free <= 0) {
      return {
        kind: 'answer',
        value: { confirmable: 0, gap: s.requested, missing_fact: 'replenishment_receipt' },
        reason: 'No free stock remaining.',
      };
    }
    const confirmable = s.free;
    const gap = s.requested - confirmable;
    return {
      kind: 'answer',
      value: { confirmable: confirmable, gap: gap, missing_fact: 'replenishment_receipt' },
      reason: 'Partial stock available.',
    };
  }
  return { kind: 'propose', intent: 'reserve_stock', params: { qty: s.requested }, reason: 'Reserve stock.' };
};`;

    const bin = (free: number, reserved: number, requested: number, counted = true, nowUs = 10) => ({
      nowUs,
      subject: { free, reserved, requested, counted },
    });

    const cases: Case[] = [
      {
        ...bin(10, 2, 4),
        expect: {
          kind: 'propose',
          intent: 'reserve_stock',
          params: { qty: 4 },
          changes: { free: 6, reserved: 6 },
          reason: 'Reserve stock.',
        },
      },
      {
        ...bin(10, 2, 4, false),
        expect: {
          kind: 'need',
          code: 'cycle_count',
          missing: ['counted', 'free'],
          suppliedBy: 'warehouse_counter',
          reason: 'Verify physical count.',
        },
      },
      {
        ...bin(3, 5, 10),
        expect: {
          kind: 'answer',
          value: { confirmable: 3, gap: 7, missing_fact: 'replenishment_receipt' },
          reason: 'Partial stock available.',
        },
      },
      {
        ...bin(0, 8, 5),
        expect: {
          kind: 'answer',
          value: { confirmable: 0, gap: 5, missing_fact: 'replenishment_receipt' },
          reason: 'No free stock remaining.',
        },
      },
      // Reserved delta overflows MAX_SAFE_INTEGER -> refused as invalid_result in both TS and Go.
      {
        ...bin(10, max, 1),
        expect: { kind: 'deny', code: 'invalid_result', reason: 'invalid_result' },
      },
      // Initial reserved < 0 still violates post-state nonNegative -> refused as invariant_violated.
      {
        ...bin(10, -5, 2),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
    ];

    const trajectories: TrajectoryCase[] = [
      // Empty clock sequence
      { clocksUs: [], subject: { free: 10, reserved: 2, requested: 4, counted: true }, expectSteps: [] },
      // Two valid reservations followed by a gap-aware answer that halts before clock 400
      {
        clocksUs: [100, 200, 300, 400],
        subject: { free: 10, reserved: 2, requested: 4, counted: true },
        expectSteps: [
          {
            step: 0,
            nowUs: 100,
            hypothetical: false,
            next: { free: 6, reserved: 6, requested: 4, counted: true },
            decision: {
              kind: 'propose',
              intent: 'reserve_stock',
              params: { qty: 4 },
              changes: { free: 6, reserved: 6 },
              reason: 'Reserve stock.',
            },
          },
          {
            step: 1,
            nowUs: 200,
            hypothetical: true,
            next: { free: 2, reserved: 10, requested: 4, counted: true },
            decision: {
              kind: 'propose',
              intent: 'reserve_stock',
              params: { qty: 4 },
              changes: { free: 2, reserved: 10 },
              reason: 'Reserve stock.',
            },
          },
          {
            step: 2,
            nowUs: 300,
            hypothetical: true,
            next: { free: 2, reserved: 10, requested: 4, counted: true },
            decision: {
              kind: 'answer',
              value: { confirmable: 2, gap: 2, missing_fact: 'replenishment_receipt' },
              reason: 'Partial stock available.',
            },
          },
        ],
      },
      // Halts immediately on step 0 structured need
      {
        clocksUs: [100, 200],
        subject: { free: 10, reserved: 2, requested: 4, counted: false },
        expectSteps: [
          {
            step: 0,
            nowUs: 100,
            hypothetical: false,
            next: { free: 10, reserved: 2, requested: 4, counted: false },
            decision: {
              kind: 'need',
              code: 'cycle_count',
              missing: ['counted', 'free'],
              suppliedBy: 'warehouse_counter',
              reason: 'Verify physical count.',
            },
          },
        ],
      },
      // Halts on step 1 unsafe clock
      {
        clocksUs: [100, 2 ** 53, 300],
        subject: { free: 10, reserved: 2, requested: 4, counted: true },
      },
    ];

    await compare(stock, allocate, cases, trajectories);
  },
);

test(
  'non-conserving transitions and > 2^53 conservation discrepancies are caught identically in TS and Go',
  { skip },
  async () => {
    const faultyStock = {
      namespace: 'inventory',
      version: 1,
      objects: {
        bin: { free: { type: 'int' }, reserved: { type: 'int' }, out_qty: { type: 'int' }, in_qty: { type: 'int' } },
      },
      decisions: {
        transfer: {
          on: 'bin',
          intents: {
            move: { out_qty: { type: 'int' }, in_qty: { type: 'int' } },
          },
          transitions: {
            // Faulty mapping: free subtracts out_qty while reserved adds in_qty.
            move: {
              free: { sub: 'out_qty' },
              reserved: { add: 'in_qty' },
            },
          },
          invariants: {
            nonNegative: ['free', 'reserved'],
            conserve: [['free', 'reserved']],
          },
        },
      },
    } as const satisfies Model;

    const transfer = `export const transfer = ({ subject: s }, nowUs: number) => {
  return { kind: 'propose', intent: 'move', params: { out_qty: s.out_qty, in_qty: s.in_qty }, reason: 'Move stock.' };
};`;

    const at = (free: number, reserved: number, out_qty: number, in_qty: number) => ({
      nowUs: 1,
      subject: { free, reserved, out_qty, in_qty },
    });

    const cases: Case[] = [
      // Equal quantities conserve total and stay non-negative.
      {
        ...at(10, 2, 4, 4),
        expect: {
          kind: 'propose',
          intent: 'move',
          params: { out_qty: 4, in_qty: 4 },
          changes: { free: 6, reserved: 6 },
          reason: 'Move stock.',
        },
      },
      // Non-conserving quantities caught by conserve invariant.
      {
        ...at(10, 2, 4, 3),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
      // Conserved sum, but free drops below 0 -> caught by nonNegative invariant.
      {
        ...at(3, 5, 4, 4),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
      // Above 2^53 where float64 loses 1 unit: MAX_SAFE_INTEGER + 2 -> MAX_SAFE_INTEGER + 1 caught!
      {
        ...at(max, 2, 0, -1),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
      // Above 2^53 exact conserving transfer succeeds in both TS and Go!
      {
        ...at(max, 2, 1, 1),
        expect: {
          kind: 'propose',
          intent: 'move',
          params: { out_qty: 1, in_qty: 1 },
          changes: { free: max - 1, reserved: 3 },
          reason: 'Move stock.',
        },
      },
    ];

    const trajectories: TrajectoryCase[] = [
      // Step 0 reserves 4 (free=6, reserved=6); step 1 reserves 4 (free=2, reserved=10);
      // step 2 tries to reserve 4 -> free=-2 violates nonNegative -> halts at step 2 with free=2, reserved=10!
      {
        clocksUs: [10, 20, 30, 40],
        subject: { free: 10, reserved: 2, out_qty: 4, in_qty: 4 },
        expectSteps: [
          {
            step: 0,
            nowUs: 10,
            hypothetical: false,
            next: { free: 6, reserved: 6, out_qty: 4, in_qty: 4 },
            decision: {
              kind: 'propose',
              intent: 'move',
              params: { out_qty: 4, in_qty: 4 },
              changes: { free: 6, reserved: 6 },
              reason: 'Move stock.',
            },
          },
          {
            step: 1,
            nowUs: 20,
            hypothetical: true,
            next: { free: 2, reserved: 10, out_qty: 4, in_qty: 4 },
            decision: {
              kind: 'propose',
              intent: 'move',
              params: { out_qty: 4, in_qty: 4 },
              changes: { free: 2, reserved: 10 },
              reason: 'Move stock.',
            },
          },
          {
            step: 2,
            nowUs: 30,
            hypothetical: true,
            next: { free: 2, reserved: 10, out_qty: 4, in_qty: 4 },
            decision: {
              kind: 'deny',
              code: 'invariant_violated',
              reason: 'invariant_violated',
            },
          },
        ],
      },
    ];

    await compare(faultyStock, transfer, cases, trajectories);
  },
);
