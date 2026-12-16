// A host-side replay exercise. Only invented records leave this demo.
// Never accept a saved grant from an agent or reuse it to authorize a write.
import assert from 'node:assert/strict';
import { preview } from '@jiaxu/modeling';
import { model } from '../build/first-article/contract.ts';
import { at, grant, inspect, reading, specification } from './first-article.ts';

const baseline = { subject: reading, links: { specification_id: specification } };
const binding = { version: 'v1', decide: inspect };
const scenarios = [
  ['baseline', baseline],
  ['different reading', { ...baseline, subject: { ...reading, measured_um: 20010 } }],
  ['different limit', { ...baseline, links: { specification_id: { ...specification, upper_um: 20011 } } }],
] as const;

export function replayScenarios() {
  const snapshots = scenarios.map(([name, input]) => ({
    name,
    input,
    context: grant,
    at,
    result: preview(model, 'inspect', grant, at, input, binding),
  }));

  // Store the actual input too. A digest can compare snapshots but cannot recover one.
  const archive = JSON.stringify(snapshots);
  const records = JSON.parse(archive) as typeof snapshots;
  return records.map(({ name, input, context, at, result }) => {
    const replay = preview(model, 'inspect', context, at, input, binding);
    assert.deepEqual(replay, result);
    assert.ok(replay.trace);
    return { name, kind: replay.kind, inputDigest: replay.trace.inputDigest };
  });
}

if (import.meta.main) console.log(JSON.stringify(replayScenarios(), null, 2));
