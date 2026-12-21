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
import { modelDigest, preview, projectBoundRow, reconcile, simulate, type Model } from '@jiaxu/modeling';
import { readModel } from '@jiaxu/modeling/compiler';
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

type LinkedRecord = Record<string, number | boolean | string> | null;
type LinkedCase = {
  nowUs: number;
  subject: Record<string, number | boolean>;
  links: Record<string, LinkedRecord>;
  expect?: unknown;
};
type LinkedTrajectoryCase = {
  clocksUs: number[];
  subject: Record<string, number | boolean>;
  links: Record<string, LinkedRecord>;
  expectSteps?: unknown[];
};
type ReconcileCase = {
  predicted: Record<string, number | boolean>;
  observed: Record<string, number | boolean>;
  links?: Record<string, LinkedRecord>;
  expect?: { matched: boolean; drifts: unknown[] };
};

async function compareLinkedAndReconcile(
  model: Model,
  rule: string,
  decisionKey: string,
  cases: LinkedCase[],
  trajectories: LinkedTrajectoryCase[],
  reconcileCases: ReconcileCase[],
) {
  const source = 'export default ' + JSON.stringify(model) + ' as const;';
  const { go: program, manifest } = compileGo(source, rule, decisionKey);
  assert.doesNotMatch(program, /\bimport\b/);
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

    const d = model.decisions[decisionKey]!;
    const via = d.via ?? [];
    const hasVia = via.length > 0;
    const toGoInput = (subject: Record<string, number | boolean>, links?: Record<string, LinkedRecord>) =>
      hasVia ? { ...subject, links: links ?? {} } : subject;

    const payload = [
      ...cases.map((c) => ({ NowUs: c.nowUs, Subject: toGoInput(c.subject, c.links) })),
      ...trajectories.map((t) => ({ ClocksUs: t.clocksUs, Subject: toGoInput(t.subject, t.links) })),
      ...reconcileCases.map((r) => ({
        Predicted: toGoInput(r.predicted, r.links),
        Observed: toGoInput(r.observed, r.links),
      })),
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

    const toTsSnapshot = (subject: Record<string, number | boolean>, links: Record<string, LinkedRecord>) => {
      const subjectRefs: Record<string, number | null> = {};
      const tsLinks: Record<string, unknown> = {};
      for (const [idx, edge] of via.entries()) {
        const refField = model.objects[d.on]![edge]!;
        const raw = links[edge];
        if (raw === null) {
          subjectRefs[edge] = refField.nullable ? null : idx + 100;
          tsLinks[edge] = null;
        } else {
          const fallbackId = idx + 100;
          const linkId =
            typeof raw?.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : fallbackId;
          subjectRefs[edge] = linkId;
          const isShared = 'ref' in refField && model.shared?.includes(refField.ref) === true;
          tsLinks[edge] = isShared
            ? { tenant_id: 1, ...raw }
            : { tenant_id: 1, entity_id: 1, ...raw };
        }
      }
      return {
        subject: { ...identity, ...subjectRefs, ...subject },
        links: tsLinks,
      };
    };

    cases.forEach((c, i) => {
      const ts = preview(model, manifest.decision, grant, c.nowUs, toTsSnapshot(c.subject, c.links), {
        version: manifest.digest,
        decide,
      });
      const { trace, mode, evidence, ...outcome } = ts as Record<string, unknown>;
      const context = JSON.stringify(c);
      assert.deepEqual(
        results[i],
        {
          Next: toGoInput({ ...c.subject, ...(ts.changes ?? {}) }, c.links),
          Decision: outcome,
        },
        context,
      );
      if (c.expect) assert.deepEqual(outcome, c.expect, context);
    });

    trajectories.forEach((t, j) => {
      const snapshot = toTsSnapshot(t.subject, t.links);
      const baseline = structuredClone(snapshot);
      const tsSteps = simulate(model, manifest.decision, grant, t.clocksUs, snapshot, {
        version: manifest.digest,
        decide,
      });
      assert.deepEqual(snapshot, baseline);
      const normalizedTsSteps = tsSteps.map((s) => {
        const { trace, mode, evidence, ...decision } = s.decision as Record<string, unknown>;
        const nextSubject: Record<string, number | boolean> = {};
        for (const k of Object.keys(t.subject)) {
          nextSubject[k] = (s.next as Record<string, number | boolean>)[k]!;
        }
        return {
          step: s.step,
          nowUs: s.nowUs,
          hypothetical: s.hypothetical,
          next: toGoInput(nextSubject, t.links),
          decision,
        };
      });
      const goEntry = results[cases.length + j] as { Steps?: unknown[] };
      const goSteps = goEntry.Steps ?? [];
      const context = JSON.stringify(t);
      assert.deepEqual(goSteps, normalizedTsSteps, context);
      if (t.expectSteps) assert.deepEqual(normalizedTsSteps, t.expectSteps, context);
    });

    const subjectProjection = (
      d.select ? d.select[d.on]! : Object.keys(model.objects[d.on]!).sort()
    ).filter((k) => !via.includes(k));

    reconcileCases.forEach((r, k) => {
      const goEntry = results[cases.length + trajectories.length + k] as {
        Reconciliation?: { matched: boolean; drifts?: unknown[] };
      };
      const goRec = {
        matched: goEntry.Reconciliation!.matched,
        drifts: goEntry.Reconciliation!.drifts ?? [],
      };
      const allSafe = [...Object.values(r.predicted), ...Object.values(r.observed)].every(
        (v) => typeof v === 'boolean' || Number.isSafeInteger(v),
      );
      if (allSafe) {
        const tsRec = reconcile(model, d.on, r.predicted, r.observed, subjectProjection);
        assert.deepEqual(goRec, { matched: tsRec.matched, drifts: tsRec.drifts }, JSON.stringify(r));
      }
      if (r.expect) assert.deepEqual(goRec, r.expect, JSON.stringify(r));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test(
  'read-only linked objects (required + nullable), multi-decision compileGo and Reconcile match in TS and Go',
  { skip },
  async () => {
    const shipmentModel = {
      namespace: 'shipment',
      version: 1,
      objects: {
        lot: {
          available: { type: 'int' },
          quarantined: { type: 'bool' },
          warehouse_tag: { type: 'text' },
        },
        review: {
          approved: { type: 'bool' },
          valid_until_us: { type: 'int' },
          reviewer: { type: 'text' },
        },
        allocation: {
          lot: { ref: 'lot' },
          review: { ref: 'review', nullable: true },
          free: { type: 'int' },
          reserved: { type: 'int' },
          requested: { type: 'int' },
          counted: { type: 'bool' },
          order_code: { type: 'text' },
        },
      },
      invariants: {
        allocation: {
          nonNegative: ['free', 'reserved'],
          conserve: [['free', 'reserved']],
        },
      },
      decisions: {
        release: {
          on: 'allocation',
          via: ['lot', 'review'],
          select: {
            allocation: ['lot', 'review', 'free', 'reserved', 'requested', 'counted'],
            lot: ['available', 'quarantined'],
            review: ['approved', 'valid_until_us'],
          },
          needs: {
            cycle_count: {
              missing: ['counted', 'free'],
              suppliedBy: 'warehouse_counter',
            },
            quality_review: {
              missing: ['review.approved', 'review.valid_until_us'],
              suppliedBy: 'quality_desk',
            },
          },
          answer: {
            confirmable: { type: 'int' },
            gap: { type: 'int' },
            lot_revision: { type: 'text' },
          },
          intents: {
            stage_shipment: { qty: { type: 'int' } },
          },
          transitions: {
            stage_shipment: {
              free: { sub: 'qty' },
              reserved: { add: 'qty' },
            },
          },
        },
        stock_check: {
          on: 'allocation',
          select: {
            allocation: ['free', 'reserved', 'counted'],
          },
          answer: {
            total: { type: 'int' },
          },
        },
      },
    } as const satisfies Model;

    const releaseRule = `export const release = ({ subject: s, links: l }, nowUs: number) => {
  if (!s.counted) return { kind: 'need', code: 'cycle_count', reason: 'Verify physical count.' };
  if (l.lot.quarantined) return { kind: 'deny', code: 'lot_quarantined', reason: 'Lot is under quarantine.' };
  if (l.review === null || !l.review.approved || l.review.valid_until_us < nowUs) {
    return { kind: 'need', code: 'quality_review', reason: 'Valid quality review required.' };
  }
  if (s.requested <= 0) return { kind: 'deny', code: 'invalid_request', reason: 'Request must be positive.' };
  if (l.lot.available < s.requested) {
    const gap = s.requested - l.lot.available;
    return {
      kind: 'answer',
      value: { confirmable: l.lot.available, gap: gap, lot_revision: l.lot.revision },
      reason: 'Lot quantity below request.',
    };
  }
  if (s.free < s.requested) {
    const gap = s.requested - s.free;
    return {
      kind: 'answer',
      value: { confirmable: s.free, gap: gap, lot_revision: l.lot.revision },
      reason: 'Free allocation below request.',
    };
  }
  return { kind: 'propose', intent: 'stage_shipment', params: { qty: s.requested }, reason: 'Stage shipment.' };
};`;

    const validLot = (available = 20, quarantined = false, revision = 'lot-r1', id = 100) => ({
      id,
      revision,
      available,
      quarantined,
    });
    const validReview = (approved = true, valid_until_us = 1_000, revision = 'rev-r1', id = 101) => ({
      id,
      revision,
      approved,
      valid_until_us,
    });
    const baseSubject = (free = 10, reserved = 2, requested = 4, counted = true) => ({
      free,
      reserved,
      requested,
      counted,
    });

    const cases: LinkedCase[] = [
      // Valid required lot + valid nullable review -> propose stage_shipment conserving free + reserved
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false), review: validReview(true, 1_000) },
        expect: {
          kind: 'propose',
          intent: 'stage_shipment',
          params: { qty: 4 },
          changes: { free: 6, reserved: 6 },
          reason: 'Stage shipment.',
        },
      },
      // Nullable review === null -> short-circuits safely and returns structured need
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false), review: null },
        expect: {
          kind: 'need',
          code: 'quality_review',
          missing: ['review.approved', 'review.valid_until_us'],
          suppliedBy: 'quality_desk',
          reason: 'Valid quality review required.',
        },
      },
      // Review present but unapproved -> structured need
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false), review: validReview(false, 1_000) },
        expect: {
          kind: 'need',
          code: 'quality_review',
          missing: ['review.approved', 'review.valid_until_us'],
          suppliedBy: 'quality_desk',
          reason: 'Valid quality review required.',
        },
      },
      // Review expired by 1 microsecond -> structured need; exact boundary valid_until_us === nowUs succeeds
      {
        nowUs: 1_001,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false), review: validReview(true, 1_000) },
        expect: {
          kind: 'need',
          code: 'quality_review',
          missing: ['review.approved', 'review.valid_until_us'],
          suppliedBy: 'quality_desk',
          reason: 'Valid quality review required.',
        },
      },
      {
        nowUs: 1_000,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false), review: validReview(true, 1_000) },
        expect: {
          kind: 'propose',
          intent: 'stage_shipment',
          params: { qty: 4 },
          changes: { free: 6, reserved: 6 },
          reason: 'Stage shipment.',
        },
      },
      // Quarantined lot -> deny
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, true), review: validReview(true, 1_000) },
        expect: {
          kind: 'deny',
          code: 'lot_quarantined',
          reason: 'Lot is under quarantine.',
        },
      },
      // Linked lot available below request -> gap-aware answer carrying linked lot revision
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 7, true),
        links: { lot: validLot(5, false, 'lot-r9'), review: validReview(true, 1_000) },
        expect: {
          kind: 'answer',
          value: { confirmable: 5, gap: 2, lot_revision: 'lot-r9' },
          reason: 'Lot quantity below request.',
        },
      },
      // Missing required link (lot: null) -> exact preview() refusal need / missing_reference (no need metadata)
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: null, review: validReview(true, 1_000) },
        expect: {
          kind: 'need',
          code: 'missing_reference',
          reason: 'missing_reference',
        },
      },
      // Invalid link IDs, empty/whitespace link revisions and unsafe link integers -> deny / invalid_reference_shape
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false, 'lot-r1', 0), review: validReview(true, 1_000) },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false, 'lot-r1', -3), review: validReview(true, 1_000) },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false, '   ', 100), review: validReview(true, 1_000) },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(2 ** 53, false, 'lot-r1', 100), review: validReview(true, 1_000) },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false, 'lot-r1', 100), review: validReview(true, 1_000, '', 101) },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false, 'lot-r1', 100), review: validReview(true, 2 ** 53, 'rev-r1', 101) },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      // Conservation / nonNegative subject invariant still enforced while reading link thresholds
      {
        nowUs: 500,
        subject: baseSubject(10, -5, 4, true),
        links: { lot: validLot(20, false), review: validReview(true, 1_000) },
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
    ];

    // Combinatorial sweep across subject & linked-object states (2 * 3 * 3 * 3 * 4 = 216 combinations)
    for (const counted of [false, true]) {
      for (const free of [0, 3, 10]) {
        for (const requested of [0, 4, 8]) {
          for (const lotAvail of [2, 6, 20]) {
            for (const reviewState of [
              null,
              validReview(false, 1_000),
              validReview(true, 400),
              validReview(true, 1_000),
            ]) {
              cases.push({
                nowUs: 500,
                subject: baseSubject(free, 2, requested, counted),
                links: { lot: validLot(lotAvail, false), review: reviewState },
              });
            }
          }
        }
      }
    }

    const trajectories: LinkedTrajectoryCase[] = [
      // Multi-step trajectory where review expires between step 1 (t=200) and step 2 (t=300), preserving Links untouched
      {
        clocksUs: [100, 200, 300, 400],
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false), review: validReview(true, 250) },
        expectSteps: [
          {
            step: 0,
            nowUs: 100,
            hypothetical: false,
            next: {
              free: 6,
              reserved: 6,
              requested: 4,
              counted: true,
              links: { lot: validLot(20, false), review: validReview(true, 250) },
            },
            decision: {
              kind: 'propose',
              intent: 'stage_shipment',
              params: { qty: 4 },
              changes: { free: 6, reserved: 6 },
              reason: 'Stage shipment.',
            },
          },
          {
            step: 1,
            nowUs: 200,
            hypothetical: true,
            next: {
              free: 2,
              reserved: 10,
              requested: 4,
              counted: true,
              links: { lot: validLot(20, false), review: validReview(true, 250) },
            },
            decision: {
              kind: 'propose',
              intent: 'stage_shipment',
              params: { qty: 4 },
              changes: { free: 2, reserved: 10 },
              reason: 'Stage shipment.',
            },
          },
          {
            step: 2,
            nowUs: 300,
            hypothetical: true,
            next: {
              free: 2,
              reserved: 10,
              requested: 4,
              counted: true,
              links: { lot: validLot(20, false), review: validReview(true, 250) },
            },
            decision: {
              kind: 'need',
              code: 'quality_review',
              missing: ['review.approved', 'review.valid_until_us'],
              suppliedBy: 'quality_desk',
              reason: 'Valid quality review required.',
            },
          },
        ],
      },
      // Multi-step trajectory halting on step 2 partial subject free stock while lot remains unchanged at 20
      {
        clocksUs: [100, 200, 300],
        subject: baseSubject(10, 2, 4, true),
        links: { lot: validLot(20, false, 'lot-r5'), review: validReview(true, 1_000) },
        expectSteps: [
          {
            step: 0,
            nowUs: 100,
            hypothetical: false,
            next: {
              free: 6,
              reserved: 6,
              requested: 4,
              counted: true,
              links: { lot: validLot(20, false, 'lot-r5'), review: validReview(true, 1_000) },
            },
            decision: {
              kind: 'propose',
              intent: 'stage_shipment',
              params: { qty: 4 },
              changes: { free: 6, reserved: 6 },
              reason: 'Stage shipment.',
            },
          },
          {
            step: 1,
            nowUs: 200,
            hypothetical: true,
            next: {
              free: 2,
              reserved: 10,
              requested: 4,
              counted: true,
              links: { lot: validLot(20, false, 'lot-r5'), review: validReview(true, 1_000) },
            },
            decision: {
              kind: 'propose',
              intent: 'stage_shipment',
              params: { qty: 4 },
              changes: { free: 2, reserved: 10 },
              reason: 'Stage shipment.',
            },
          },
          {
            step: 2,
            nowUs: 300,
            hypothetical: true,
            next: {
              free: 2,
              reserved: 10,
              requested: 4,
              counted: true,
              links: { lot: validLot(20, false, 'lot-r5'), review: validReview(true, 1_000) },
            },
            decision: {
              kind: 'answer',
              value: { confirmable: 2, gap: 2, lot_revision: 'lot-r5' },
              reason: 'Free allocation below request.',
            },
          },
        ],
      },
    ];

    const defaultLinks = { lot: validLot(20, false), review: validReview(true, 1_000) };
    const reconcileCases: ReconcileCase[] = [
      // Exact match
      {
        predicted: baseSubject(6, 6, 4, true),
        observed: baseSubject(6, 6, 4, true),
        links: defaultLinks,
        expect: { matched: true, drifts: [] },
      },
      // Multi-field integer + boolean drifts with signed positive and negative deltas
      {
        predicted: baseSubject(6, 6, 4, true),
        observed: baseSubject(8, 4, 4, false),
        links: defaultLinks,
        expect: {
          matched: false,
          drifts: [
            { field: 'free', predicted: 6, observed: 8, delta: 2 },
            { field: 'reserved', predicted: 6, observed: 4, delta: -2 },
            { field: 'counted', predicted: true, observed: false },
          ],
        },
      },
      // Exact MAX_SAFE_INTEGER delta vs overflowing delta (> MAX_SAFE_INTEGER omits delta)
      {
        predicted: baseSubject(0, max, 4, true),
        observed: baseSubject(max, 0, 4, true),
        links: defaultLinks,
        expect: {
          matched: false,
          drifts: [
            { field: 'free', predicted: 0, observed: max, delta: max },
            { field: 'reserved', predicted: max, observed: 0, delta: -max },
          ],
        },
      },
      {
        predicted: baseSubject(-max, max, 4, true),
        observed: baseSubject(max, -max, 4, true),
        links: defaultLinks,
        expect: {
          matched: false,
          drifts: [
            { field: 'free', predicted: -max, observed: max },
            { field: 'reserved', predicted: max, observed: -max },
          ],
        },
      },
    ];

    await compareLinkedAndReconcile(
      shipmentModel,
      releaseRule,
      'release',
      cases,
      trajectories,
      reconcileCases,
    );

    // Also verify the sibling flat decision on the same multi-decision model compiles and reconciles identically!
    const stockCheckRule = `export const stock_check = ({ subject: s }, nowUs: number) => {
  const total = s.free + s.reserved;
  return { kind: 'answer', value: { total: total }, reason: 'Counted.' };
};`;
    await compareLinkedAndReconcile(
      shipmentModel,
      stockCheckRule,
      'stock_check',
      [{ nowUs: 100, subject: { free: 6, reserved: 6, counted: true }, links: {}, expect: { kind: 'answer', value: { total: 12 }, reason: 'Counted.' } }],
      [],
      [
        {
          predicted: { free: 6, reserved: 6, counted: true },
          observed: { free: 5, reserved: 7, counted: false },
          expect: {
            matched: false,
            drifts: [
              { field: 'free', predicted: 6, observed: 5, delta: -1 },
              { field: 'reserved', predicted: 6, observed: 7, delta: 1 },
              { field: 'counted', predicted: true, observed: false },
            ],
          },
        },
      ],
    );

    // Same-type multiple via edges: consistent same-ID evidence succeeds; conflicting revision or field refuses identically.
    const dualLotModel = {
      namespace: 'shipment',
      version: 1,
      objects: {
        lot: { available: { type: 'int' } },
        pick: { primary_lot: { ref: 'lot' }, backup_lot: { ref: 'lot', nullable: true }, qty: { type: 'int' } },
      },
      decisions: {
        verify_pick: {
          on: 'pick',
          via: ['primary_lot', 'backup_lot'],
          answer: { combined: { type: 'int' } },
        },
      },
    } as const satisfies Model;
    const verifyPickRule = `export const verify_pick = ({ subject: s, links: l }, nowUs: number) => {
  if (l.backup_lot === null) {
    return { kind: 'answer', value: { combined: l.primary_lot.available }, reason: 'Primary only.' };
  }
  const combined = l.primary_lot.available + l.backup_lot.available;
  return { kind: 'answer', value: { combined: combined }, reason: 'Combined lots.' };
};`;
    await compareLinkedAndReconcile(
      dualLotModel,
      verifyPickRule,
      'verify_pick',
      [
        {
          nowUs: 100,
          subject: { qty: 5 },
          links: {
            primary_lot: { id: 9, revision: 'r1', available: 12 },
            backup_lot: { id: 9, revision: 'r1', available: 12 },
          },
          expect: { kind: 'answer', value: { combined: 24 }, reason: 'Combined lots.' },
        },
        {
          nowUs: 100,
          subject: { qty: 5 },
          links: {
            primary_lot: { id: 9, revision: 'r1', available: 12 },
            backup_lot: { id: 9, revision: 'r2', available: 12 },
          },
          expect: { kind: 'need', code: 'conflicting_evidence', reason: 'conflicting_evidence' },
        },
        {
          nowUs: 100,
          subject: { qty: 5 },
          links: {
            primary_lot: { id: 9, revision: 'r1', available: 12 },
            backup_lot: { id: 9, revision: 'r1', available: 15 },
          },
          expect: { kind: 'need', code: 'conflicting_evidence', reason: 'conflicting_evidence' },
        },
        {
          nowUs: 100,
          subject: { qty: 5 },
          links: {
            primary_lot: { id: 9, revision: 'r1', available: 12 },
            backup_lot: null,
          },
          expect: { kind: 'answer', value: { combined: 12 }, reason: 'Primary only.' },
        },
      ],
      [],
      [],
    );
  },
);

test(
  'bounded integer range invariants (invariants.bounds) and merged object+decision bounds match in TS and Go',
  { skip },
  async () => {
    const chamberModel = {
      namespace: 'workcell',
      version: 1,
      objects: {
        chamber: {
          setpoint_c: { type: 'int' },
          trim_c: { type: 'int' },
          delta_c: { type: 'int' },
          armed: { type: 'bool' },
        },
      },
      invariants: {
        chamber: {
          bounds: {
            setpoint_c: { min: -40, max: 200 },
            trim_c: { min: -15 },
          },
        },
      },
      decisions: {
        adjust: {
          on: 'chamber',
          invariants: {
            bounds: {
              // Tightens setpoint_c to [-10, 100] and adds max: 15 to trim_c [-15, 15].
              setpoint_c: { min: -10, max: 100 },
              trim_c: { max: 15 },
            },
          },
          intents: {
            shift: { delta_c: { type: 'int' }, trim_c: { type: 'int' } },
          },
          transitions: {
            shift: {
              setpoint_c: { add: 'delta_c' },
              trim_c: 'trim_c',
            },
          },
        },
      },
    } as const satisfies Model;

    const adjustRule = `export const adjust = ({ subject: s }, nowUs: number) => {
  if (!s.armed) return { kind: 'need', code: 'arm_chamber', reason: 'Arm chamber first.' };
  return { kind: 'propose', intent: 'shift', params: { delta_c: s.delta_c, trim_c: s.trim_c }, reason: 'Adjust.' };
};`;

    const at = (setpoint_c: number, trim_c: number, delta_c: number, armed = true) => ({
      nowUs: 100,
      subject: { setpoint_c, trim_c, delta_c, armed },
    });

    const cases: Case[] = [
      // Exact merged min boundary (-10 and -15) succeeds
      {
        ...at(5, -15, -15),
        expect: {
          kind: 'propose',
          intent: 'shift',
          params: { delta_c: -15, trim_c: -15 },
          changes: { setpoint_c: -10, trim_c: -15 },
          reason: 'Adjust.',
        },
      },
      // 1 unit below merged min (-11 < -10, even though >= object min -40) refuses as invariant_violated
      {
        ...at(5, 0, -16),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
      // Exact merged max boundary (100 and 15) succeeds
      {
        ...at(80, 15, 20),
        expect: {
          kind: 'propose',
          intent: 'shift',
          params: { delta_c: 20, trim_c: 15 },
          changes: { setpoint_c: 100, trim_c: 15 },
          reason: 'Adjust.',
        },
      },
      // 1 unit above merged max (101 > 100) or trim_c out of [-15, 15] refuses as invariant_violated
      {
        ...at(80, 0, 21),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
      {
        ...at(50, -16, 0),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
      {
        ...at(50, 16, 0),
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
      // Safe-integer overflow still refuses as invalid_result before bounds check
      {
        ...at(max, 0, 1),
        expect: { kind: 'deny', code: 'invalid_result', reason: 'invalid_result' },
      },
    ];

    const trajectories: TrajectoryCase[] = [
      // Advances 40 -> 70 -> 100, then halts on step 2 (130 > 100) with invariant_violated leaving setpoint_c at 100
      {
        clocksUs: [10, 20, 30, 40],
        subject: { setpoint_c: 40, trim_c: 5, delta_c: 30, armed: true },
        expectSteps: [
          {
            step: 0,
            nowUs: 10,
            hypothetical: false,
            next: { setpoint_c: 70, trim_c: 5, delta_c: 30, armed: true },
            decision: {
              kind: 'propose',
              intent: 'shift',
              params: { delta_c: 30, trim_c: 5 },
              changes: { setpoint_c: 70, trim_c: 5 },
              reason: 'Adjust.',
            },
          },
          {
            step: 1,
            nowUs: 20,
            hypothetical: true,
            next: { setpoint_c: 100, trim_c: 5, delta_c: 30, armed: true },
            decision: {
              kind: 'propose',
              intent: 'shift',
              params: { delta_c: 30, trim_c: 5 },
              changes: { setpoint_c: 100, trim_c: 5 },
              reason: 'Adjust.',
            },
          },
          {
            step: 2,
            nowUs: 30,
            hypothetical: true,
            next: { setpoint_c: 100, trim_c: 5, delta_c: 30, armed: true },
            decision: {
              kind: 'deny',
              code: 'invariant_violated',
              reason: 'invariant_violated',
            },
          },
        ],
      },
    ];

    await compare(chamberModel, adjustRule, cases, trajectories);
  },
);

type CollectionItemRecord = Record<string, number | boolean | string>;
type CollectionPayload = { complete: boolean; items: CollectionItemRecord[] | null } | null;
type CollectionCase = {
  nowUs: number;
  subjectId?: number;
  subject: Record<string, number | boolean>;
  links: Record<string, LinkedRecord>;
  collections: Record<string, CollectionPayload>;
  expect?: unknown;
};
type CollectionTrajectoryCase = {
  clocksUs: number[];
  subjectId?: number;
  subject: Record<string, number | boolean>;
  links: Record<string, LinkedRecord>;
  collections: Record<string, CollectionPayload>;
  expectSteps?: unknown[];
};

async function compareCollections(
  model: Model,
  rule: string,
  decisionKey: string,
  cases: CollectionCase[],
  trajectories: CollectionTrajectoryCase[],
  reconcileCases: ReconcileCase[],
) {
  const source = 'export default ' + JSON.stringify(model) + ' as const;';
  const { go: program, manifest } = compileGo(source, rule, decisionKey);
  assert.doesNotMatch(program, /\bimport\b/);
  const dir = mkdtempSync(join(tmpdir(), 'praxis-go-'));
  try {
    writeFileSync(join(dir, 'go.mod'), 'module parity\n\ngo 1.24\n');
    execFileSync('mkdir', [join(dir, 'policy')]);
    writeFileSync(join(dir, 'policy/generated.go'), program);
    writeFileSync(join(dir, 'main.go'), runner);
    const runtimeEntryUrl = new URL('../dist/index.js', import.meta.url).href;
    const runtimeRule = rule.replaceAll("'@jiaxu/modeling'", JSON.stringify(runtimeEntryUrl));
    writeFileSync(join(dir, 'rule.mts'), runtimeRule);
    const env = { ...process.env, GOWORK: 'off', GOPROXY: 'off', GOFLAGS: '-mod=mod' };
    execFileSync('gofmt', ['-l', '.'], { cwd: dir, env });
    execFileSync('go', ['vet', './...'], { cwd: dir, env, stdio: 'pipe' });

    const d = model.decisions[decisionKey]!;
    const via = d.via ?? [];
    const hasVia = via.length > 0;
    const toGoInput = (
      id: number,
      subject: Record<string, number | boolean>,
      links: Record<string, LinkedRecord>,
      collections: Record<string, CollectionPayload>,
    ) => ({
      id,
      ...subject,
      ...(hasVia ? { links } : {}),
      collections,
    });

    const defaultCols = Object.fromEntries(
      Object.keys(d.collections ?? {}).map((colKey) => [colKey, { complete: true, items: [] }]),
    );
    const payload = [
      ...cases.map((c) => ({
        NowUs: c.nowUs,
        Subject: toGoInput(c.subjectId ?? 1, c.subject, c.links, c.collections),
      })),
      ...trajectories.map((t) => ({
        ClocksUs: t.clocksUs,
        Subject: toGoInput(t.subjectId ?? 1, t.subject, t.links, t.collections),
      })),
      ...reconcileCases.map((r) => ({
        Predicted: toGoInput(1, r.predicted, r.links ?? {}, defaultCols),
        Observed: toGoInput(1, r.observed, r.links ?? {}, defaultCols),
      })),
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
    const baseIdentity = { tenant_id: 1, entity_id: 1, id: 1, revision: 'r1' };
    const grant = {
      ...baseIdentity,
      actor: 'fixture',
      namespace: model.namespace,
      version: model.version,
      modelDigest: manifest.modelDigest,
      ruleVersion: manifest.digest,
      decision: manifest.decision,
      expiresUs: max,
    };

    const toTsSnapshot = (
      subjectId: number,
      subject: Record<string, number | boolean>,
      links: Record<string, LinkedRecord>,
      collections: Record<string, CollectionPayload>,
    ) => {
      const subjectRefs: Record<string, number | null> = {};
      const tsLinks: Record<string, unknown> = {};
      for (const [idx, edge] of via.entries()) {
        const refField = model.objects[d.on]![edge]!;
        const raw = links[edge];
        if (raw === null) {
          subjectRefs[edge] = refField.nullable ? null : idx + 100;
          tsLinks[edge] = null;
        } else {
          const fallbackId = idx + 100;
          const linkId =
            typeof raw?.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : fallbackId;
          subjectRefs[edge] = linkId;
          const isShared = 'ref' in refField && model.shared?.includes(refField.ref) === true;
          tsLinks[edge] = isShared
            ? { tenant_id: 1, ...raw }
            : { tenant_id: 1, entity_id: 1, ...raw };
        }
      }
      const tsCollections: Record<string, unknown> = {};
      for (const [colKey, colVal] of Object.entries(collections)) {
        if (colVal === null) {
          tsCollections[colKey] = null;
        } else {
          const spec = d.collections?.[colKey];
          const isShared = spec ? model.shared?.includes(spec.of) === true : false;
          tsCollections[colKey] = {
            complete: colVal.complete,
            items: Array.isArray(colVal.items)
              ? colVal.items.map((item) =>
                  isShared ? { tenant_id: 1, ...item } : { tenant_id: 1, entity_id: 1, ...item },
                )
              : null,
          };
        }
      }
      return {
        subject: { ...baseIdentity, id: subjectId, ...subjectRefs, ...subject },
        links: tsLinks,
        collections: tsCollections,
      };
    };

    cases.forEach((c, i) => {
      const sid = c.subjectId ?? 1;
      const ts = preview(
        model,
        manifest.decision,
        grant,
        c.nowUs,
        toTsSnapshot(sid, c.subject, c.links, c.collections),
        { version: manifest.digest, decide },
      );
      const { trace, mode, evidence, ...outcome } = ts as Record<string, unknown>;
      const context = JSON.stringify(c);
      assert.deepEqual(
        results[i],
        {
          Next: toGoInput(sid, { ...c.subject, ...(ts.changes ?? {}) }, c.links, c.collections),
          Decision: outcome,
        },
        context,
      );
      if (c.expect) assert.deepEqual(outcome, c.expect, context);
    });

    trajectories.forEach((t, j) => {
      const sid = t.subjectId ?? 1;
      const snapshot = toTsSnapshot(sid, t.subject, t.links, t.collections);
      const baseline = structuredClone(snapshot);
      const tsSteps = simulate(model, manifest.decision, grant, t.clocksUs, snapshot, {
        version: manifest.digest,
        decide,
      });
      assert.deepEqual(snapshot, baseline);
      const normalizedTsSteps = tsSteps.map((s) => {
        const { trace, mode, evidence, ...decision } = s.decision as Record<string, unknown>;
        const nextSubject: Record<string, number | boolean> = {};
        for (const k of Object.keys(t.subject)) {
          nextSubject[k] = (s.next as Record<string, number | boolean>)[k]!;
        }
        return {
          step: s.step,
          nowUs: s.nowUs,
          hypothetical: s.hypothetical,
          next: toGoInput(sid, nextSubject, t.links, t.collections),
          decision,
        };
      });
      const goEntry = results[cases.length + j] as { Steps?: unknown[] };
      const goSteps = goEntry.Steps ?? [];
      const context = JSON.stringify(t);
      assert.deepEqual(goSteps, normalizedTsSteps, context);
      if (t.expectSteps) assert.deepEqual(normalizedTsSteps, t.expectSteps, context);
    });

    const subjectProjection = (
      d.select ? d.select[d.on]! : Object.keys(model.objects[d.on]!).sort()
    ).filter((k) => !via.includes(k));

    reconcileCases.forEach((r, k) => {
      const goEntry = results[cases.length + trajectories.length + k] as {
        Reconciliation?: { matched: boolean; drifts?: unknown[] };
      };
      const goRec = {
        matched: goEntry.Reconciliation!.matched,
        drifts: goEntry.Reconciliation!.drifts ?? [],
      };
      const tsRec = reconcile(model, d.on, r.predicted, r.observed, subjectProjection);
      assert.deepEqual(goRec, { matched: tsRec.matched, drifts: tsRec.drifts }, JSON.stringify(r));
      if (r.expect) assert.deepEqual(goRec, r.expect, JSON.stringify(r));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test(
  'set-complete 1-to-N collections, count/sum aggregations, FK/conflict checks, bounds and Simulate match in TS and Go',
  { skip },
  async () => {
    const sharedLotModel = {
      namespace: 'inventory',
      version: 1,
      objects: {
        hold: {
          blocked: { type: 'bool' },
          expires_us: { type: 'int' },
        },
        lot: {
          hold: { ref: 'hold', nullable: true },
          pinned_res: { ref: 'reservation', nullable: true },
          on_hand: { type: 'int' },
          allocated: { type: 'int' },
          requested: { type: 'int' },
          max_lines: { type: 'int' },
          warehouse_bin: { type: 'text' },
        },
        reservation: {
          lot_id: { ref: 'lot' },
          qty: { type: 'int' },
          firm: { type: 'bool' },
          order_note: { type: 'text' },
        },
      },
      bindings: {
        lot: {
          source: 'inventory.lot_v1',
          scope: 'entity',
          asOf: 'snapshot_at_us',
          fields: {
            hold: 'hold_id',
            pinned_res: 'pinned_reservation_id',
            on_hand: 'on_hand_qty',
            allocated: 'allocated_qty',
            requested: 'requested_qty',
            max_lines: 'max_active_lines',
            warehouse_bin: 'bin_code',
          },
        },
        reservation: {
          source: 'inventory.reservation_v1',
          scope: 'entity',
          asOf: 'captured_at_us',
          fields: {
            lot_id: 'lot_id',
            qty: 'reserved_qty',
            firm: 'is_firm',
            order_note: 'note_text',
          },
        },
      },
      invariants: {
        lot: {
          bounds: {
            allocated: { min: 0, max: 25 },
          },
        },
      },
      decisions: {
        allocate_lot: {
          on: 'lot',
          via: ['hold', 'pinned_res'],
          collections: {
            reservations: { of: 'reservation', via: 'lot_id' },
          },
          select: {
            lot: ['hold', 'pinned_res', 'on_hand', 'allocated', 'requested', 'max_lines'],
            hold: ['blocked', 'expires_us'],
            reservation: ['lot_id', 'qty', 'firm'],
          },
          answer: {
            active_lines: { type: 'int' },
            committed: { type: 'int' },
            confirmable: { type: 'int' },
            gap: { type: 'int' },
          },
          intents: {
            commit_lot: { qty: { type: 'int' } },
          },
          transitions: {
            commit_lot: {
              allocated: { add: 'qty' },
            },
          },
        },
      },
    } as const satisfies Model;

    const allocateLotRule = `import { count, sum } from '@jiaxu/modeling';
export const allocate_lot = ({ subject: s, links: l, collections: c }, nowUs: number) => {
  if (l.hold !== null && l.hold.blocked && l.hold.expires_us > nowUs) {
    return { kind: 'deny', code: 'lot_on_hold', reason: 'Active quality hold.' };
  }
  if (s.requested <= 0) {
    return { kind: 'deny', code: 'invalid_request', reason: 'Request must be positive.' };
  }
  const activeLines = count(c.reservations);
  const committed = sum(c.reservations, 'qty');
  if (activeLines >= s.max_lines) {
    return { kind: 'deny', code: 'max_lines_reached', reason: 'Reservation line limit reached.' };
  }
  const remaining = s.on_hand - committed;
  if (remaining < s.requested) {
    if (remaining <= 0) {
      return {
        kind: 'answer',
        value: { active_lines: activeLines, committed: committed, confirmable: 0, gap: s.requested },
        reason: 'Lot fully committed.',
      };
    }
    const gap = s.requested - remaining;
    return {
      kind: 'answer',
      value: { active_lines: activeLines, committed: committed, confirmable: remaining, gap: gap },
      reason: 'Partial free capacity.',
    };
  }
  return { kind: 'propose', intent: 'commit_lot', params: { qty: s.requested }, reason: 'Commit from lot.' };
};`;

    const res = (id: number, qty: number, revision = `res-r${id}`, lot_id = 1, firm = true) => ({
      id,
      revision,
      lot_id,
      qty,
      firm,
    });
    const baseLot = (on_hand = 30, allocated = 10, requested = 6, max_lines = 4) => ({
      on_hand,
      allocated,
      requested,
      max_lines,
    });
    const noLinks = { hold: null, pinned_res: null };

    const cases: CollectionCase[] = [
      // Empty complete collection -> count=0, sum=0 -> propose commit_lot
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [] } },
        expect: {
          kind: 'propose',
          intent: 'commit_lot',
          params: { qty: 6 },
          changes: { allocated: 16 },
          reason: 'Commit from lot.',
        },
      },
      // Multi-item complete collection leaving enough stock (30 - (8 + 7) = 15 >= 6) -> propose commit_lot
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 8), res(12, 7)] } },
        expect: {
          kind: 'propose',
          intent: 'commit_lot',
          params: { qty: 6 },
          changes: { allocated: 16 },
          reason: 'Commit from lot.',
        },
      },
      // Multi-item complete collection leaving partial stock (30 - (14 + 12) = 4 < 6) -> gap-aware answer
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 14), res(12, 12)] } },
        expect: {
          kind: 'answer',
          value: { active_lines: 2, committed: 26, confirmable: 4, gap: 2 },
          reason: 'Partial free capacity.',
        },
      },
      // count(c.reservations) >= s.max_lines -> deny / max_lines_reached
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 2),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 3), res(12, 4)] } },
        expect: {
          kind: 'deny',
          code: 'max_lines_reached',
          reason: 'Reservation line limit reached.',
        },
      },
      // Set-completeness gate: complete === false -> need / incomplete_set (both with items and empty)
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: false, items: [res(11, 5)] } },
        expect: { kind: 'need', code: 'incomplete_set', reason: 'incomplete_set' },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: false, items: [] } },
        expect: { kind: 'need', code: 'incomplete_set', reason: 'incomplete_set' },
      },
      // Missing collection or null items -> deny / invalid_reference_shape
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: null },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: null } },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      // Foreign-key mismatch (item.lot_id !== subject.id) -> deny / invalid_reference_shape
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 5, 'res-r11', 2)] } },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 5, 'res-r11', 0)] } },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      // Malformed item ID, blank revision or unsafe integer field -> deny / invalid_reference_shape
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(0, 5)] } },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 5, '  ')] } },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 2 ** 53)] } },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      // Duplicate item ID with DIFFERENT revision or field -> need / conflicting_evidence
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: {
          reservations: { complete: true, items: [res(11, 5, 'res-r1'), res(11, 5, 'res-r2')] },
        },
        expect: { kind: 'need', code: 'conflicting_evidence', reason: 'conflicting_evidence' },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: {
          reservations: { complete: true, items: [res(11, 5, 'res-r1'), res(11, 7, 'res-r1')] },
        },
        expect: { kind: 'need', code: 'conflicting_evidence', reason: 'conflicting_evidence' },
      },
      // Duplicate item ID with IDENTICAL fields in the same collection -> deny / invalid_reference_shape
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: {
          reservations: { complete: true, items: [res(11, 5, 'res-r1'), res(11, 5, 'res-r1')] },
        },
        expect: { kind: 'deny', code: 'invalid_reference_shape', reason: 'invalid_reference_shape' },
      },
      // Same-ID witness across links.pinned_res and collections.reservations: consistent succeeds, conflicting refuses
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: { hold: null, pinned_res: res(11, 5, 'res-r1') },
        collections: { reservations: { complete: true, items: [res(11, 5, 'res-r1')] } },
        expect: {
          kind: 'propose',
          intent: 'commit_lot',
          params: { qty: 6 },
          changes: { allocated: 16 },
          reason: 'Commit from lot.',
        },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: { hold: null, pinned_res: res(11, 5, 'res-r1') },
        collections: { reservations: { complete: true, items: [res(11, 5, 'res-r2')] } },
        expect: { kind: 'need', code: 'conflicting_evidence', reason: 'conflicting_evidence' },
      },
      // Safe-overflow in sum(c.reservations, 'qty'): BOTH final overflow and intermediate partial overflow -> deny / invalid_result!
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, max), res(12, 10)] } },
        expect: { kind: 'deny', code: 'invalid_result', reason: 'invalid_result' },
      },
      {
        nowUs: 500,
        subject: baseLot(30, 10, 6, 4),
        links: noLinks,
        collections: {
          reservations: { complete: true, items: [res(11, max), res(12, 2), res(13, -2)] },
        },
        expect: { kind: 'deny', code: 'invalid_result', reason: 'invalid_result' },
      },
      // Exact MAX_SAFE_INTEGER boundary in sum() succeeds cleanly without overflow!
      {
        nowUs: 500,
        subject: baseLot(max, 10, 5, 4),
        links: noLinks,
        collections: {
          reservations: { complete: true, items: [res(11, max - 10), res(12, 5)] },
        },
        expect: {
          kind: 'propose',
          intent: 'commit_lot',
          params: { qty: 5 },
          changes: { allocated: 15 },
          reason: 'Commit from lot.',
        },
      },
      // Post-state bounds.allocated.max = 25 enforced on propose -> deny / invariant_violated
      {
        nowUs: 500,
        subject: baseLot(30, 20, 6, 4),
        links: noLinks,
        collections: { reservations: { complete: true, items: [res(11, 5)] } },
        expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
      },
    ];

    const frozenCols = { reservations: { complete: true, items: [res(11, 4), res(12, 3)] } };
    const frozenLinks = { hold: { id: 50, revision: 'h1', blocked: false, expires_us: 1_000 }, pinned_res: null };

    const trajectories: CollectionTrajectoryCase[] = [
      // Multi-step Simulate preserves both Links and Collections untouched while advancing allocated: 10 -> 18 -> 26 (> 25 halts!)
      {
        clocksUs: [100, 200, 300],
        subject: baseLot(40, 10, 8, 5),
        links: frozenLinks,
        collections: frozenCols,
        expectSteps: [
          {
            step: 0,
            nowUs: 100,
            hypothetical: false,
            next: {
              id: 1,
              on_hand: 40,
              allocated: 18,
              requested: 8,
              max_lines: 5,
              links: frozenLinks,
              collections: frozenCols,
            },
            decision: {
              kind: 'propose',
              intent: 'commit_lot',
              params: { qty: 8 },
              changes: { allocated: 18 },
              reason: 'Commit from lot.',
            },
          },
          {
            step: 1,
            nowUs: 200,
            hypothetical: true,
            next: {
              id: 1,
              on_hand: 40,
              allocated: 18,
              requested: 8,
              max_lines: 5,
              links: frozenLinks,
              collections: frozenCols,
            },
            decision: {
              kind: 'deny',
              code: 'invariant_violated',
              reason: 'invariant_violated',
            },
          },
        ],
      },
    ];

    const reconcileCases: ReconcileCase[] = [
      {
        predicted: baseLot(40, 18, 8, 5),
        observed: baseLot(38, 18, 8, 5),
        links: frozenLinks,
        expect: {
          matched: false,
          drifts: [{ field: 'on_hand', predicted: 40, observed: 38, delta: -2 }],
        },
      },
    ];

    await compareCollections(
      sharedLotModel,
      allocateLotRule,
      'allocate_lot',
      cases,
      trajectories,
      reconcileCases,
    );
  },
);

test(
  'shift-gated metrology calendar, night-shift QC/CMM hard-block, deterministic queueing and quality-gated shipment match in TS and Go',
  { skip },
  async () => {
    const modelSource = readFileSync(new URL('../examples/shift-metrology.model.ts', import.meta.url), 'utf8');
    const shiftModel = readModel(modelSource);
    const machiningRule = readFileSync(
      new URL('../examples/shift-metrology/record-machining-progress.rule.ts', import.meta.url),
      'utf8',
    );
    const calendarRule = readFileSync(
      new URL('../examples/shift-metrology/book-metrology-capacity.rule.ts', import.meta.url),
      'utf8',
    );
    const qcReleaseRule = readFileSync(
      new URL('../examples/shift-metrology/release-lot-quality.rule.ts', import.meta.url),
      'utf8',
    );
    const shipmentRule = readFileSync(
      new URL('../examples/shift-metrology/release-customer-shipment.rule.ts', import.meta.url),
      'utf8',
    );

    // Verify source bindings round-trip via projectBoundRow.
    const projectedWindow = projectBoundRow(
      shiftModel,
      'metrology_window',
      {
        tenant_id: 1,
        entity_id: 1,
        id: 80,
        revision: 'w-night',
        snapshot_at_us: 1000,
        shift_name: 'night',
        night_window: true,
        is_open: false,
        total_capacity_min: 0,
        booked_capacity_min: 0,
        available_capacity_min: 0,
        request_duration_min: 30,
        next_open_day_window_id: 81,
      },
      'release_lot_quality',
    );
    assert.equal(projectedWindow?.is_night_shift, true);
    assert.equal(projectedWindow?.capacity_minutes, 0);
    assert.equal(projectedWindow?.next_day_window_id, 81);

    // 1. record_machining_progress: permitted on both night and day shifts with operator self-check, never touches qc_released/cmm_verified.
    const machLot = (overrides: Record<string, number | boolean> = {}) => ({
      planned_qty: 20,
      remaining_machining_qty: 8,
      machined_qty: 12,
      pending_qc_qty: 12,
      qc_released_qty: 0,
      qc_available_qty: 0,
      shipped_qty: 0,
      request_qty: 5,
      operator_self_checked: true,
      machine_telemetry_ok: true,
      cmm_verified: false,
      qc_released: false,
      queued_window_id: 0,
      ...overrides,
    });
    const nightMachWin = { id: 80, revision: 'wn1', is_night_shift: true, window_open: false, capacity_minutes: 0 };
    const dayMachWin = { id: 81, revision: 'wd1', is_night_shift: false, window_open: true, capacity_minutes: 480 };

    await compareLinkedAndReconcile(
      shiftModel,
      machiningRule,
      'record_machining_progress',
      [
        {
          nowUs: 100,
          subject: machLot(),
          links: { window_id: nightMachWin },
          expect: {
            kind: 'propose',
            intent: 'advance_machining',
            params: { qty: 5, self_checked: true },
            changes: { remaining_machining_qty: 3, machined_qty: 17, pending_qc_qty: 17, operator_self_checked: true },
            reason: 'Record machining progress and operator self-check observation.',
          },
        },
        {
          nowUs: 100,
          subject: machLot({ operator_self_checked: false }),
          links: { window_id: nightMachWin },
          expect: {
            kind: 'need',
            code: 'operator_self_check',
            missing: ['operator_self_checked'],
            suppliedBy: 'machine_operator',
            reason: 'Record operator self-check observation before logging machining progress.',
          },
        },
        {
          nowUs: 100,
          subject: machLot({ request_qty: 10 }),
          links: { window_id: nightMachWin },
          expect: {
            kind: 'answer',
            value: { remaining_to_machine: 8, pending_qc_qty: 12, night_shift: true },
            reason: 'Remaining unmachined quantity is smaller than the requested step.',
          },
        },
        {
          nowUs: 100,
          subject: machLot(),
          links: { window_id: { ...nightMachWin, capacity_minutes: 60 } },
          expect: {
            kind: 'deny',
            code: 'night_capacity_must_be_zero',
            reason: 'Night-shift metrology capacity must remain zero.',
          },
        },
        {
          nowUs: 100,
          subject: machLot({ qc_released_qty: 15, qc_available_qty: 15, pending_qc_qty: 0 }),
          links: { window_id: dayMachWin },
          expect: {
            kind: 'deny',
            code: 'quantity_hierarchy_violated',
            reason: 'Lot ledger violates shipped <= qc_released <= machined <= planned conservation.',
          },
        },
      ],
      [],
      [],
    );

    // 2. book_metrology_capacity: bounded used_minutes <= capacity_minutes (<= 480), night shift capacity 0, set-complete slots.
    const slot = (id: number, booked_minutes: number, cmm_required = true, window_id = 1) => ({
      id,
      revision: `s-${id}`,
      window_id,
      booked_minutes,
      cmm_required,
    });
    const calWin = (overrides: Record<string, number | boolean> = {}) => ({
      is_night_shift: false,
      window_open: true,
      capacity_minutes: 240,
      used_minutes: 150,
      free_minutes: 90,
      requested_minutes: 60,
      next_day_window_id: 82,
      ...overrides,
    });

    await compareCollections(
      shiftModel,
      calendarRule,
      'book_metrology_capacity',
      [
        // Day shift with open capacity books cleanly and preserves used + free == capacity.
        {
          nowUs: 200,
          subject: calWin(),
          links: {},
          collections: { slots: { complete: true, items: [slot(1, 90), slot(2, 60)] } },
          expect: {
            kind: 'propose',
            intent: 'reserve_metrology_slot',
            params: { minutes: 60, active_bookings: 2 },
            changes: { used_minutes: 210, free_minutes: 30 },
            reason: 'Reserve bounded metrology capacity on the open day-shift calendar.',
          },
        },
        // Day shift exceeding remaining free capacity queues deterministically to next_day_window_id.
        {
          nowUs: 200,
          subject: calWin({ requested_minutes: 120 }),
          links: {},
          collections: { slots: { complete: true, items: [slot(1, 90), slot(2, 60)] } },
          expect: {
            kind: 'answer',
            value: { bookable_minutes: 90, shortfall_minutes: 30, active_bookings: 2, queued_to_window_id: 82 },
            reason: 'Insufficient day-shift metrology capacity; queue lot to next open day-shift window.',
          },
        },
        // Night shift with capacity 0 deterministically queues to next_day_window_id.
        {
          nowUs: 200,
          subject: calWin({
            is_night_shift: true,
            window_open: false,
            capacity_minutes: 0,
            used_minutes: 0,
            free_minutes: 0,
            requested_minutes: 45,
            next_day_window_id: 81,
          }),
          links: {},
          collections: { slots: { complete: true, items: [] } },
          expect: {
            kind: 'answer',
            value: { bookable_minutes: 0, shortfall_minutes: 45, active_bookings: 0, queued_to_window_id: 81 },
            reason: 'Night-shift metrology is closed; queue inspection to the next open day-shift window.',
          },
        },
        // Night shift with non-zero capacity is refused.
        {
          nowUs: 200,
          subject: calWin({
            is_night_shift: true,
            window_open: true,
            capacity_minutes: 60,
            used_minutes: 0,
            free_minutes: 60,
            requested_minutes: 30,
          }),
          links: {},
          collections: { slots: { complete: true, items: [] } },
          expect: {
            kind: 'deny',
            code: 'night_capacity_must_be_zero',
            reason: 'Night-shift metrology resource capacity and bookings must be zero.',
          },
        },
        // Incomplete collection set is halted by set-completeness gate.
        {
          nowUs: 200,
          subject: calWin(),
          links: {},
          collections: { slots: { complete: false, items: [slot(1, 90)] } },
          expect: { kind: 'need', code: 'incomplete_set', reason: 'incomplete_set' },
        },
        // Out-of-bounds > 480 capacity is refused.
        {
          nowUs: 200,
          subject: calWin({ capacity_minutes: 500, free_minutes: 350 }),
          links: {},
          collections: { slots: { complete: true, items: [slot(1, 90), slot(2, 60)] } },
          expect: {
            kind: 'deny',
            code: 'invalid_metrology_minutes',
            reason: 'Metrology calendar minutes must stay within [0, 480].',
          },
        },
      ],
      [],
      [
        {
          predicted: calWin({ used_minutes: 210, free_minutes: 30 }),
          observed: calWin({ used_minutes: 220, free_minutes: 20 }),
          expect: {
            matched: false,
            drifts: [
              { field: 'used_minutes', predicted: 210, observed: 220, delta: 10 },
              { field: 'free_minutes', predicted: 30, observed: 20, delta: -10 },
            ],
          },
        },
      ],
    );

    // 3. release_lot_quality: night shift hard-blocks QC release & CMM signoff and queues to next open day shift.
    const qcLot = (overrides: Record<string, number | boolean> = {}) => ({
      planned_qty: 20,
      remaining_machining_qty: 0,
      machined_qty: 20,
      pending_qc_qty: 20,
      qc_released_qty: 0,
      qc_available_qty: 0,
      shipped_qty: 0,
      request_qty: 20,
      inspection_minutes_needed: 60,
      operator_self_checked: true,
      machine_telemetry_ok: true,
      first_piece_verified: true,
      gauge_verified: true,
      cmm_ready: true,
      cmm_verified: false,
      qc_released: false,
      queued_window_id: 0,
      ...overrides,
    });
    const nightQcWin = {
      id: 80,
      revision: 'wn1',
      is_night_shift: true,
      window_open: false,
      capacity_minutes: 0,
      used_minutes: 0,
      free_minutes: 0,
      next_day_window_id: 81,
    };
    const openDayQcWin = {
      id: 81,
      revision: 'wd1',
      is_night_shift: false,
      window_open: true,
      capacity_minutes: 240,
      used_minutes: 150,
      free_minutes: 90,
      next_day_window_id: 82,
    };
    const fullDayQcWin = {
      id: 81,
      revision: 'wd1-full',
      is_night_shift: false,
      window_open: true,
      capacity_minutes: 240,
      used_minutes: 210,
      free_minutes: 30,
      next_day_window_id: 82,
    };

    await compareLinkedAndReconcile(
      shiftModel,
      qcReleaseRule,
      'release_lot_quality',
      [
        // Night shift with cmm_ready=true is hard-blocked even when self-check, telemetry, first-piece & gauge are all true!
        {
          nowUs: 300,
          subject: qcLot({ cmm_ready: true }),
          links: { window_id: nightQcWin },
          expect: {
            kind: 'deny',
            code: 'night_shift_qc_blocked',
            reason: 'Final quality release and CMM signoff are hard-blocked during night-shift windows.',
          },
        },
        // Night shift unqueued pending-QC lot (cmm_ready=false) queues deterministically to next_day_window_id=81 without releasing!
        {
          nowUs: 300,
          subject: qcLot({ cmm_ready: false, queued_window_id: 0 }),
          links: { window_id: nightQcWin },
          expect: {
            kind: 'propose',
            intent: 'queue_for_day_shift',
            params: { next_window_id: 81 },
            changes: { queued_window_id: 81 },
            reason: 'Queue night-shift pending-QC lot deterministically to next open day-shift window.',
          },
        },
        // Day shift with full metrology capacity queues to next open day window 82.
        {
          nowUs: 400,
          subject: qcLot({ queued_window_id: 81 }),
          links: { window_id: fullDayQcWin },
          expect: {
            kind: 'propose',
            intent: 'queue_for_day_shift',
            params: { next_window_id: 82 },
            changes: { queued_window_id: 82 },
            reason: 'Day-shift metrology capacity insufficient; queue lot to next open day-shift window.',
          },
        },
        // Day shift missing CMM measurement routes structured need to cmm_inspector (self-check & telemetry never bypass).
        {
          nowUs: 400,
          subject: qcLot({ cmm_ready: false }),
          links: { window_id: openDayQcWin },
          expect: {
            kind: 'need',
            code: 'cmm_measurement',
            missing: ['cmm_ready'],
            suppliedBy: 'cmm_inspector',
            reason: 'Precision CMM measurement evidence is required before quality release.',
          },
        },
        // Day shift with sufficient metrology capacity and full metrology evidence approves quality release.
        {
          nowUs: 400,
          subject: qcLot({ queued_window_id: 81 }),
          links: { window_id: openDayQcWin },
          expect: {
            kind: 'propose',
            intent: 'approve_quality_release',
            params: { qty: 20, cmm_ok: true, released: true, cleared_window_id: 0 },
            changes: {
              pending_qc_qty: 0,
              qc_available_qty: 20,
              qc_released_qty: 20,
              cmm_verified: true,
              qc_released: true,
              queued_window_id: 0,
            },
            reason: 'Record CMM signoff and formal day-shift quality release.',
          },
        },
      ],
      [
        // Multi-step night-shift trajectory: step 0 queues to window 81, step 1 immediately hard-blocks on night_shift_qc_blocked.
        {
          clocksUs: [300, 310, 320],
          subject: qcLot({ cmm_ready: false, queued_window_id: 0 }),
          links: { window_id: nightQcWin },
          expectSteps: [
            {
              step: 0,
              nowUs: 300,
              hypothetical: false,
              next: { ...qcLot({ cmm_ready: false, queued_window_id: 81 }), links: { window_id: nightQcWin } },
              decision: {
                kind: 'propose',
                intent: 'queue_for_day_shift',
                params: { next_window_id: 81 },
                changes: { queued_window_id: 81 },
                reason: 'Queue night-shift pending-QC lot deterministically to next open day-shift window.',
              },
            },
            {
              step: 1,
              nowUs: 310,
              hypothetical: true,
              next: { ...qcLot({ cmm_ready: false, queued_window_id: 81 }), links: { window_id: nightQcWin } },
              decision: {
                kind: 'deny',
                code: 'night_shift_qc_blocked',
                reason: 'Final quality release and CMM signoff are hard-blocked during night-shift windows.',
              },
            },
          ],
        },
      ],
      [],
    );

    // 4. release_customer_shipment: enforces shipped_qty <= qc_released_qty <= machined_qty <= planned_qty, never trusts telemetry/self-check alone.
    const shipLot = (overrides: Record<string, number | boolean> = {}) => ({
      planned_qty: 20,
      remaining_machining_qty: 0,
      machined_qty: 20,
      pending_qc_qty: 8,
      qc_released_qty: 12,
      qc_available_qty: 12,
      shipped_qty: 0,
      request_qty: 10,
      operator_self_checked: true,
      machine_telemetry_ok: true,
      cmm_verified: true,
      qc_released: true,
      queued_window_id: 0,
      ...overrides,
    });
    const shipWin = { id: 81, revision: 'wd1', is_night_shift: false, window_open: true };

    await compareLinkedAndReconcile(
      shiftModel,
      shipmentRule,
      'release_customer_shipment',
      [
        // Machined 20 with operator_self_checked=true and machine_telemetry_ok=true, but qc_released=false -> need formal_quality_release!
        {
          nowUs: 500,
          subject: shipLot({
            pending_qc_qty: 20,
            qc_released_qty: 0,
            qc_available_qty: 0,
            cmm_verified: false,
            qc_released: false,
          }),
          links: { window_id: shipWin },
          expect: {
            kind: 'need',
            code: 'formal_quality_release',
            missing: ['qc_released', 'cmm_verified', 'qc_released_qty'],
            suppliedBy: 'quality_inspector',
            reason: 'Operator observation and machine telemetry cannot substitute for formal quality release.',
          },
        },
        // Requesting 15 when only 12 are formally QC-released (even though 20 are machined!) -> gap answer (shippable 12, gap 3).
        {
          nowUs: 500,
          subject: shipLot({ request_qty: 15 }),
          links: { window_id: shipWin },
          expect: {
            kind: 'answer',
            value: { shippable_qty: 12, unreleased_gap_qty: 3 },
            reason: 'Independent quality release quantity does not cover the requested customer shipment.',
          },
        },
        // Requesting 10 within 12 QC-released -> propose ship_released_lot conserving total planned_qty.
        {
          nowUs: 500,
          subject: shipLot({ request_qty: 10 }),
          links: { window_id: shipWin },
          expect: {
            kind: 'propose',
            intent: 'ship_released_lot',
            params: { qty: 10 },
            changes: { qc_available_qty: 2, shipped_qty: 10 },
            reason: 'Release formally QC-approved quantity for customer shipment.',
          },
        },
        // Corrupt ledger where shipped_qty > qc_released_qty -> deny quantity_hierarchy_violated.
        {
          nowUs: 500,
          subject: shipLot({ shipped_qty: 14, qc_available_qty: 0, qc_released_qty: 12, pending_qc_qty: 6 }),
          links: { window_id: shipWin },
          expect: {
            kind: 'deny',
            code: 'quantity_hierarchy_violated',
            reason: 'Lot ledger violates shipped <= qc_released <= machined <= planned conservation.',
          },
        },
      ],
      [],
      [],
    );
  },
);

test(
  'rework registration, zero-double-counting lot conservation, independent re-inspection and multi-machine labor-pool conservation match in TS and Go',
  { skip },
  async () => {
    const modelSource = readFileSync(new URL('../examples/rework-labor.model.ts', import.meta.url), 'utf8');
    const reworkModel = readModel(modelSource);
    const executeReworkRule = readFileSync(
      new URL('../examples/rework-labor/execute-rework.rule.ts', import.meta.url),
      'utf8',
    );
    const reworkReleaseRule = readFileSync(
      new URL('../examples/rework-labor/rework-release.rule.ts', import.meta.url),
      'utf8',
    );
    const allocateLaborRule = readFileSync(
      new URL('../examples/rework-labor/allocate-shift-labor.rule.ts', import.meta.url),
      'utf8',
    );

    const projectedLot = projectBoundRow(
      reworkModel,
      'containment_lot',
      {
        tenant_id: 1,
        entity_id: 1,
        id: 301,
        revision: 'cl-1',
        updated_at_us: 2000,
        active_rework_order_id: 41,
        batch_no: 'LOT-301',
        physical_lot_qty: 50,
        primary_accepted_qty: 42,
        rework_accepted_qty: 0,
        nonconforming_held_qty: 6,
        confirmed_scrap_qty: 2,
        completed_rework_qty: 6,
        step_rework_qty: 0,
        reinspection_good_qty: 5,
        reinspection_scrap_qty: 1,
        reinspection_inspector_id: 808,
      },
      'rework_release',
    );
    assert.equal(projectedLot?.lot_qty, 50);
    assert.equal(projectedLot?.held_rework_qty, 6);

    const orderLink = (overrides: Record<string, number | boolean | string> = {}) => ({
      id: 41,
      revision: 'rw-1',
      registered: true,
      authorized_qty: 6,
      rework_operator_id: 701,
      execution_completed: true,
      ...overrides,
    });

    // 1. execute_rework: forbidden unless rework order is registered against held_rework_qty.
    const execSubject = (overrides: Record<string, number> = {}) => ({
      lot_qty: 50,
      good_primary_qty: 42,
      good_reworked_qty: 0,
      held_rework_qty: 6,
      scrapped_qty: 2,
      rework_executed_qty: 2,
      request_rework_qty: 4,
      ...overrides,
    });

    await compareLinkedAndReconcile(
      reworkModel,
      executeReworkRule,
      'execute_rework',
      [
        {
          nowUs: 100,
          subject: execSubject(),
          links: { rework_order_id: null },
          expect: {
            kind: 'deny',
            code: 'unregistered_rework_order',
            reason: 'Rework execution is forbidden without a registered rework order.',
          },
        },
        {
          nowUs: 100,
          subject: execSubject(),
          links: { rework_order_id: orderLink({ registered: false }) },
          expect: {
            kind: 'deny',
            code: 'unregistered_rework_order',
            reason: 'Rework execution is forbidden without a registered rework order.',
          },
        },
        {
          nowUs: 100,
          subject: execSubject(),
          links: { rework_order_id: orderLink({ authorized_qty: 8 }) },
          expect: {
            kind: 'deny',
            code: 'rework_not_backed_by_hold',
            reason: 'Registered rework order quantity must be backed by held non-conforming quantity.',
          },
        },
        {
          nowUs: 100,
          subject: execSubject({ good_reworked_qty: 1 }),
          links: { rework_order_id: orderLink() },
          expect: {
            kind: 'deny',
            code: 'lot_conservation_mismatch',
            reason: 'Primary good, reworked good, held rework, and scrap quantities must equal physical lot quantity.',
          },
        },
        {
          nowUs: 100,
          subject: execSubject(),
          links: { rework_order_id: orderLink({ execution_completed: false }) },
          expect: {
            kind: 'propose',
            intent: 'record_rework_execution',
            params: { qty: 4 },
            changes: { rework_executed_qty: 6 },
            reason: 'Record rework execution against registered held non-conforming pieces.',
          },
        },
      ],
      [],
      [],
    );

    // 2. rework_release: zero-double-counting conservation + independent re-inspection (inspector_id != rework_operator_id).
    const releaseSubject = (overrides: Record<string, number> = {}) => ({
      lot_qty: 50,
      good_primary_qty: 42,
      good_reworked_qty: 0,
      held_rework_qty: 6,
      scrapped_qty: 2,
      rework_executed_qty: 6,
      reinspect_pass_qty: 5,
      reinspect_scrap_qty: 1,
      inspector_id: 808,
      ...overrides,
    });

    await compareLinkedAndReconcile(
      reworkModel,
      reworkReleaseRule,
      'rework_release',
      [
        // Missing rework order -> deny unregistered_rework_order.
        {
          nowUs: 200,
          subject: releaseSubject(),
          links: { rework_order_id: null },
          expect: {
            kind: 'deny',
            code: 'unregistered_rework_order',
            reason: 'Rework release requires a registered rework order.',
          },
        },
        // Execution incomplete -> structured need rework_execution_complete.
        {
          nowUs: 200,
          subject: releaseSubject(),
          links: { rework_order_id: orderLink({ execution_completed: false }) },
          expect: {
            kind: 'need',
            code: 'rework_execution_complete',
            missing: ['rework_order_id.execution_completed'],
            suppliedBy: 'rework_operator',
            reason: 'Rework execution must finish before re-inspection release.',
          },
        },
        // Missing inspector (0) -> structured need independent_reinspection.
        {
          nowUs: 200,
          subject: releaseSubject({ inspector_id: 0 }),
          links: { rework_order_id: orderLink() },
          expect: {
            kind: 'need',
            code: 'independent_reinspection',
            missing: ['inspector_id'],
            suppliedBy: 'quality_inspector',
            reason: 'Assign an independent quality inspector to verify reworked pieces.',
          },
        },
        // Self re-inspection (inspector_id == rework_operator_id == 701) -> deny self_reinspection_forbidden!
        {
          nowUs: 200,
          subject: releaseSubject({ inspector_id: 701 }),
          links: { rework_order_id: orderLink() },
          expect: {
            kind: 'deny',
            code: 'self_reinspection_forbidden',
            reason: 'Rework release requires an inspector distinct from the rework operator.',
          },
        },
        // Disposition exceeding held_rework_qty -> deny disposition_exceeds_held_rework.
        {
          nowUs: 200,
          subject: releaseSubject({ reinspect_pass_qty: 6, reinspect_scrap_qty: 1 }),
          links: { rework_order_id: orderLink() },
          expect: {
            kind: 'deny',
            code: 'disposition_exceeds_held_rework',
            reason: 'Re-inspection disposition cannot exceed authorized, executed, or held rework quantity.',
          },
        },
        // Independent inspector converts 6 held_rework_qty -> 5 good_reworked_qty + 1 scrapped_qty (42 + 5 + 0 + 3 == 50 conserved!).
        {
          nowUs: 200,
          subject: releaseSubject(),
          links: { rework_order_id: orderLink() },
          expect: {
            kind: 'propose',
            intent: 'complete_rework_release',
            params: { good_delta: 5, scrap_delta: 1, held_delta: 6, executed_after: 0 },
            changes: { held_rework_qty: 0, good_reworked_qty: 5, scrapped_qty: 3, rework_executed_qty: 0 },
            reason: 'Convert held rework pieces into reworked good and scrap without double-counting.',
          },
        },
      ],
      [],
      [
        {
          predicted: releaseSubject({ good_reworked_qty: 5, held_rework_qty: 0, scrapped_qty: 3, rework_executed_qty: 0 }),
          observed: releaseSubject({ good_reworked_qty: 4, held_rework_qty: 0, scrapped_qty: 4, rework_executed_qty: 0 }),
          links: { rework_order_id: orderLink() },
          expect: {
            matched: false,
            drifts: [
              { field: 'good_reworked_qty', predicted: 5, observed: 4, delta: -1 },
              { field: 'scrapped_qty', predicted: 3, observed: 4, delta: 1 },
            ],
          },
        },
      ],
    );

    // Fault-injection proof on double-counting transition: if held_rework_qty is NOT decremented when good_reworked_qty increases,
    // Praxis's declared conserve invariant [['good_primary_qty', 'good_reworked_qty', 'held_rework_qty', 'scrapped_qty']]
    // catches double-counting fail-closed with invariant_violated in both TS and Go!
    const faultyDoubleCountModel: Model = {
      ...reworkModel,
      decisions: {
        ...reworkModel.decisions,
        rework_release: {
          ...reworkModel.decisions.rework_release!,
          transitions: {
            complete_rework_release: {
              // Fault: omits held_rework_qty: { sub: 'held_delta' }, inflating total output above physical pieces!
              good_reworked_qty: { add: 'good_delta' },
              scrapped_qty: { add: 'scrap_delta' },
              rework_executed_qty: 'executed_after',
            },
          },
        },
      },
    };

    await compareLinkedAndReconcile(
      faultyDoubleCountModel,
      reworkReleaseRule,
      'rework_release',
      [
        {
          nowUs: 200,
          subject: releaseSubject(),
          links: { rework_order_id: orderLink() },
          expect: { kind: 'deny', code: 'invariant_violated', reason: 'invariant_violated' },
        },
      ],
      [],
      [],
    );

    // 3. allocate_shift_labor: multi-machine labor-pool conservation, rework labor registration gate, and naive 1:1 rejection.
    const runItem = (
      id: number,
      naive_machine_minutes: number,
      allocated_minutes: number,
      allocated_wage_cents: number,
      pool_id = 1,
    ) => ({
      id,
      revision: `run-${id}`,
      pool_id,
      naive_machine_minutes,
      allocated_minutes,
      allocated_wage_cents,
    });
    const poolSubject = (overrides: Record<string, number | boolean> = {}) => ({
      operator_id: 701,
      shift_pool_minutes: 480,
      allocated_minutes: 360,
      unallocated_minutes: 120,
      shift_wage_pool_cents: 24000,
      allocated_wage_cents: 18000,
      unallocated_wage_cents: 6000,
      request_minutes: 120,
      request_wage_cents: 6000,
      is_rework_labor: false,
      naive_1to1_estimate: false,
      ...overrides,
    });
    const reworkLaborLinks = {
      rework_order_id: { id: 41, revision: 'rw-1', registered: true, authorized_qty: 6, rework_operator_id: 701 },
      lot_id: { id: 301, revision: 'cl-1', lot_qty: 50, held_rework_qty: 6 },
    };
    const noReworkLinks = { rework_order_id: null, lot_id: null };

    await compareCollections(
      reworkModel,
      allocateLaborRule,
      'allocate_shift_labor',
      [
        // Rework labor booking without registered rework order is forbidden!
        {
          nowUs: 300,
          subject: poolSubject({ is_rework_labor: true }),
          links: noReworkLinks,
          collections: {
            runs: { complete: true, items: [runItem(1, 420, 200, 10000), runItem(2, 380, 160, 8000)] },
          },
          expect: {
            kind: 'deny',
            code: 'unregistered_rework_labor',
            reason: 'Rework labor booking is forbidden without a registered rework order backed by held quantity.',
          },
        },
        // Rework labor booking with registered rework order backed by held_rework_qty books final concurrent run cleanly to pool=480!
        {
          nowUs: 300,
          subject: poolSubject({ is_rework_labor: true }),
          links: reworkLaborLinks,
          collections: {
            runs: { complete: true, items: [runItem(1, 420, 200, 10000), runItem(2, 380, 160, 8000)] },
          },
          expect: {
            kind: 'propose',
            intent: 'book_concurrent_labor',
            params: { minutes: 120, wage_cents: 6000, concurrent_runs: 2 },
            changes: {
              allocated_minutes: 480,
              unallocated_minutes: 0,
              allocated_wage_cents: 24000,
              unallocated_wage_cents: 0,
            },
            reason: 'Allocate bounded conserved operator shift labor to concurrent machine run.',
          },
        },
        // Naive 1:1 unallocated machine-time estimate flag is rejected!
        {
          nowUs: 300,
          subject: poolSubject({ naive_1to1_estimate: true, request_minutes: 420, request_wage_cents: 21000 }),
          links: noReworkLinks,
          collections: {
            runs: { complete: true, items: [runItem(1, 420, 200, 10000), runItem(2, 380, 160, 8000)] },
          },
          expect: {
            kind: 'deny',
            code: 'naive_1to1_estimate_rejected',
            reason: 'Naive 1:1 unallocated machine-runtime labor estimates violate multi-machine shift conservation.',
          },
        },
        // Over-allocating beyond remaining shift pool (e.g. charging 300 min when 120 min remain) is rejected!
        {
          nowUs: 300,
          subject: poolSubject({ request_minutes: 300, request_wage_cents: 15000 }),
          links: noReworkLinks,
          collections: {
            runs: { complete: true, items: [runItem(1, 420, 200, 10000), runItem(2, 380, 160, 8000)] },
          },
          expect: {
            kind: 'deny',
            code: 'labor_pool_exceeded',
            reason: 'Requested labor exceeds remaining operator shift pool capacity.',
          },
        },
        // Unsettled shift query (360 allocated of 480 pool across 2 machines running 800 naive minutes) flags pool_conserved=false and naive overcount!
        {
          nowUs: 300,
          subject: poolSubject({ request_minutes: 0, request_wage_cents: 0 }),
          links: noReworkLinks,
          collections: {
            runs: { complete: true, items: [runItem(1, 420, 200, 10000), runItem(2, 380, 160, 8000)] },
          },
          expect: {
            kind: 'answer',
            value: {
              pool_conserved: false,
              concurrent_runs: 2,
              remaining_minutes: 120,
              remaining_wage_cents: 6000,
              naive_overcount_minutes: 440,
            },
            reason: 'Operator shift labor pool has unallocated balance remaining across concurrent runs.',
          },
        },
        // Fully conserved shift settlement across 3 concurrent machines (200+160+120 == 480 min, 10000+8000+6000 == 24000 cents, 1100 naive min -> 620 overcount avoided)!
        {
          nowUs: 300,
          subject: poolSubject({
            allocated_minutes: 480,
            unallocated_minutes: 0,
            allocated_wage_cents: 24000,
            unallocated_wage_cents: 0,
            request_minutes: 0,
            request_wage_cents: 0,
          }),
          links: noReworkLinks,
          collections: {
            runs: {
              complete: true,
              items: [runItem(1, 420, 200, 10000), runItem(2, 380, 160, 8000), runItem(3, 300, 120, 6000)],
            },
          },
          expect: {
            kind: 'answer',
            value: {
              pool_conserved: true,
              concurrent_runs: 3,
              remaining_minutes: 0,
              remaining_wage_cents: 0,
              naive_overcount_minutes: 620,
            },
            reason: 'Allocated labor across concurrent runs strictly equals the operator shift pool.',
          },
        },
        // Incomplete concurrent_run set is stopped by set-completeness gate.
        {
          nowUs: 300,
          subject: poolSubject({ request_minutes: 0, request_wage_cents: 0 }),
          links: noReworkLinks,
          collections: { runs: { complete: false, items: [runItem(1, 420, 200, 10000)] } },
          expect: { kind: 'need', code: 'incomplete_set', reason: 'incomplete_set' },
        },
      ],
      [],
      [],
    );
  },
);
