// Compile, vet and run the generated Go next to preview(). TS/Go agreement only shows that the
// compiler preserved the rule. The expectations below are written independently of both, and
// they include the predicted state changes, which agreement alone can never check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { modelDigest, preview, type Model } from '@jiaxu/modeling';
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
const runner = `package main

import (
	"encoding/json"
	"os"
	"parity/policy"
)

func main() {
	var batch []struct {
		NowUs   int64
		Subject policy.Input
	}
	in := json.NewDecoder(os.Stdin)
	in.DisallowUnknownFields()
	if err := in.Decode(&batch); err != nil {
		panic(err)
	}
	out := make([]policy.Decision, len(batch))
	for i, c := range batch {
		out[i] = policy.Decide(c.Subject, c.NowUs)
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		panic(err)
	}
}
`;

type Case = { nowUs: number; subject: Record<string, number | boolean>; expect?: unknown };

async function compare(model: Model, rule: string, cases: Case[]) {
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
    const results = JSON.parse(
      execFileSync('go', ['run', '.'], {
        cwd: dir,
        env,
        input: JSON.stringify(cases.map((c) => ({ NowUs: c.nowUs, Subject: c.subject }))),
        encoding: 'utf8',
      }),
    ) as unknown[];
    const decide = (await import(pathToFileURL(join(dir, 'rule.mts')).href))[manifest.decision];
    const identity = { tenant_id: 1, entity_id: 1, id: 1, revision: 'r1' };
    cases.forEach((c, i) => {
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
      assert.deepEqual(results[i], outcome, context);
      if (c.expect) assert.deepEqual(outcome, c.expect, context);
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
