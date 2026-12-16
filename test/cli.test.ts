import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('check detects edits without overwriting files and accepts a fresh compilation', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'praxis-check-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const run = (cmd: string) =>
    spawnSync(process.execPath, ['dist/cli.js', cmd, 'examples/first-article.model.ts', out], {
      encoding: 'utf8',
    });
  const compilation = run('compile');
  assert.equal(compilation.status, 0, compilation.stderr);
  const check = run('check');
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).digest, JSON.parse(compilation.stdout).digest);
  for (const name of ['contract.ts', 'schema.sql', 'model.json']) {
    const file = join(out, name);
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, original + ' ');
    const drift = run('check');
    assert.equal(drift.status, 1);
    assert.match(drift.stderr, /Generated artifact drift/);
    assert.equal(readFileSync(file, 'utf8'), original + ' ');
    writeFileSync(file, original);
  }
});

test('first-article JSON adapter only accepts a snapshot', () => {
  const run = (arg: string, input = '') =>
    JSON.parse(
      execFileSync(process.execPath, ['examples/first-article.ts', arg], { encoding: 'utf8', input }),
    );
  const sample = run('sample');
  assert.deepEqual(Object.keys(run('describe').intents), ['request_remeasurement']);
  assert.equal(run('preview', JSON.stringify(sample)).kind, 'propose');
  assert.equal(run('preview', JSON.stringify({ ...sample, grant: { actor: 'other' } })).kind, 'need');
});

test('host can reproduce three archived hypotheses without changing the source record', () => {
  const records: { name: string; kind: string; inputDigest: string }[] = JSON.parse(
    execFileSync(process.execPath, ['examples/replay.ts'], { encoding: 'utf8' }),
  );
  assert.deepEqual(
    records.map((r) => r.kind),
    ['propose', 'answer', 'answer'],
  );
  assert.equal(new Set(records.map((r) => r.inputDigest)).size, 3);
});
