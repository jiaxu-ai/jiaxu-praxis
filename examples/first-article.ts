import { readFileSync } from 'node:fs';
import { tokenizer, tokTypes } from 'acorn';
import { describe, instantToUs, preview, type Grant } from '@jiaxu/modeling';
import { digest, model, type Rules, type Rows } from '../build/first-article/contract.ts';

// Fictional demonstration only. The example factory uses a fixed UTC+08:00
// calendar and reports measurements by day. No real drawings or limits.
const localDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export const inspect: Rules['inspect'] = ({ subject, links }, nowUs) => {
  if (subject.measured_on > localDay.format(Math.floor(nowUs / 1000)))
    return { kind: 'need', code: 'future_measurement', reason: 'Check the future measurement date.' };
  const spec = links.specification_id;
  if (
    !spec.drawing_ref.trim() ||
    !spec.feature.trim() ||
    !subject.drawing_ref.trim() ||
    !subject.feature.trim()
  )
    return {
      kind: 'need',
      code: 'missing_identity',
      reason: 'Supply drawing revisions and feature identifiers.',
    };
  if (subject.drawing_ref !== spec.drawing_ref || subject.feature !== spec.feature)
    return { kind: 'deny', code: 'feature_mismatch', reason: 'Drawing revision or feature mismatch.' };
  if (spec.lower_um > spec.upper_um)
    return { kind: 'deny', code: 'invalid_limits', reason: 'Invalid tolerance limits.' };
  if (subject.gauge_valid_at_measurement === null)
    return {
      kind: 'need',
      code: 'missing_gauge_validity',
      reason: 'Verify the gauge at the time of measurement.',
    };
  if (!subject.gauge_valid_at_measurement)
    return {
      kind: 'deny',
      code: 'invalid_gauge',
      reason: 'Gauge invalid at measurement time. Refer for quality review.',
    };
  const value = subject.measured_um;
  if (value === null)
    return { kind: 'need', code: 'missing_measurement', reason: 'Provide the measured dimension.' };
  if (value < spec.lower_um || value > spec.upper_um)
    return {
      kind: 'propose',
      intent: 'request_remeasurement',
      params: { measured_um: value, feature: subject.feature },
      reason: 'Outside the example limits. Request remeasurement.',
    };
  return {
    kind: 'answer',
    value: { within_limits: true },
    reason: 'Within the example limits for this feature only.',
  };
};

export const grant: Grant = {
  tenant_id: 12,
  entity_id: 3,
  id: 73,
  revision: 'r2',
  modelDigest: digest,
  ruleVersion: 'v1',
  actor: 'demo-inspector',
  namespace: 'machining',
  version: 1,
  decision: 'inspect',
  expiresUs: instantToUs('2026-12-15T11:00:00+08:00')!,
};
export const at = instantToUs('2026-12-15T10:00:00+08:00')!;
export const reading: Rows['reading'] = {
  tenant_id: 12,
  entity_id: 3,
  id: 73,
  revision: 'r2',
  specification_id: 17,
  drawing_ref: 'DEMO-PLATE/A',
  feature: 'D03',
  measured_um: 20011,
  measured_on: '2026-12-15',
  gauge_valid_at_measurement: true,
};
export const specification: Rows['specification'] = {
  tenant_id: 12,
  entity_id: 3,
  id: 17,
  revision: 's1',
  drawing_ref: 'DEMO-PLATE/A',
  feature: 'D03',
  lower_um: 19990,
  upper_um: 20010,
};

export function demo(sample: Rows['reading'] = reading, spec = specification) {
  return preview(
    model,
    'inspect',
    grant,
    at,
    { subject: sample, links: { specification_id: spec } },
    { version: 'v1', decide: inspect },
  );
}

function readSnapshot(): unknown {
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(0));
  // JSON.parse enforces JSON syntax. Every key has one colon in the original
  // token stream, but duplicate keys (even escaped aliases) collapse on parse.
  let keys = 0;
  const input: unknown = JSON.parse(source, (_, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value))
      keys += Object.keys(value).length;
    return value;
  });
  for (const token of tokenizer(source, { ecmaVersion: 'latest' })) {
    if (token.type === tokTypes.colon) keys--;
    if (token.type === tokTypes.num) {
      // The sign is a separate token. Check the digits before trusting the rounded value.
      const digits = source.slice(token.start, token.end);
      if (!/^\d+$/.test(digits) || !Number.isSafeInteger(Number(digits))) throw Error('Invalid integer');
    }
  }
  if (keys !== 0) throw Error('Duplicate key');
  return input;
}

// A local agent gets a host-selected task and may simulate evidence. It
// cannot supply a grant, a callback, a database handle or a commit operation.
if (import.meta.main && process.argv[2] === 'describe') {
  console.log(JSON.stringify(describe(model, 'inspect', grant, at)));
} else if (import.meta.main && process.argv[2] === 'sample') {
  console.log(JSON.stringify({ subject: reading, links: { specification_id: specification } }));
} else if (import.meta.main && process.argv[2] === 'preview') {
  try {
    const input = readSnapshot();
    console.log(
      JSON.stringify(preview(model, 'inspect', grant, at, input, { version: 'v1', decide: inspect })),
    );
  } catch {
    console.error(JSON.stringify({ error: 'invalid simulation input' }));
    process.exitCode = 1;
  }
} else if (import.meta.main) {
  const cases = [
    demo({ ...reading, measured_um: 20010 }),
    demo({ ...reading, measured_um: null }),
    demo({ ...reading, drawing_ref: 'DEMO-PLATE/B' }),
    demo(),
  ];
  console.log(JSON.stringify(cases, null, 2));
}
