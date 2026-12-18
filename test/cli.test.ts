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

const sample = execFileSync(process.execPath, ['examples/first-article.ts', 'sample'], { encoding: 'utf8' });
const measurement = (token: string) => sample.replace(/"measured_um":-?\d+/, '"measured_um":' + token);
const simulate = (input: string | Buffer) =>
  spawnSync(process.execPath, ['examples/first-article.ts', 'preview'], { encoding: 'utf8', input });

test('the JSON adapter refuses duplicate names, lossy numbers and non-JSON syntax', () => {
  for (const input of [
    sample.replace('"subject":', '"subject":{},"subject":'),
    sample.replace('"measured_um":', '"measured_um":20010,"measured_um":'),
    sample.replace('"upper_um":', '"upp\\u0065r_um":20020,"upper_um":'),
    measurement('20010.000000000000001'), // would round down to the upper tolerance limit
    measurement('1e-400'),
    measurement('9007199254740992'),
    measurement('-9007199254740993'),
    measurement('+1'),
    measurement('0x10'),
    measurement('1 + 1'),
    measurement('null /* note */'),
    sample + '{}',
    Buffer.from(sample.replace('D03', '\xff'), 'latin1'),
  ]) {
    const result = simulate(input);
    assert.equal(result.status, 1, String(input));
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { error: 'invalid simulation input' });
  }
});

test('negative integers, nulls and punctuation inside JSON strings retain their meaning', () => {
  const feature = 'D:03, "upper_um": 1e-400';
  const source = measurement('-9007199254740991')
    .replace('"measured_um"', '"m\\u0065asured_um"')
    .replaceAll('"D03"', JSON.stringify(feature));
  const negative = simulate(source);
  assert.equal(negative.status, 0, negative.stderr);
  assert.deepEqual(JSON.parse(negative.stdout).params, { measured_um: Number.MIN_SAFE_INTEGER, feature });
  const missing = simulate(measurement('null'));
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).code, 'missing_measurement');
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
