# Executable models

[简体中文](executable-models.zh-CN.md)

A model describes the facts a decision consumes and which changes it may propose. A reviewed function expresses the rule. The host provides the evidence, applies an accepted change to an isolated branch or a real transaction, and compares a later observation with the prediction.

## Example

A fictional tool has indexed twice. One proposed rotation would bring the count to three. A second simulation can branch from the original two or continue from the projected three. Neither action moves any equipment.

```ts
export default {
  namespace: 'workcell',
  version: 1,
  objects: { tool: { used: { type: 'int' }, ready: { type: 'bool' } } },
  decisions: {
    index: {
      on: 'tool',
      intents: { rotate: { next: { type: 'int' } } },
      transitions: { rotate: { used: 'next' } },
    },
  },
} as const;
```

Keep the reviewed rule in a separate file.

```ts
import type { Rules } from './contract.ts';

export const index: Rules['index'] = ({ subject: s }, nowUs) => {
  if (!s.ready) return { kind: 'need', code: 'setup', reason: 'Check setup.' };
  const next = s.used + 1;
  return { kind: 'propose', intent: 'rotate', params: { next: next }, reason: 'Preview one step.' };
};
```

The [branch test](../test/transition.test.ts) shows how to use the validated `changes` returned by `preview`. A transition maps projected subject fields to declared parameters of one intent. Only required integer and boolean fields with matching types can change. Identity, revision, references, scope keys and hidden fields are protected. Keep the baseline for comparison, apply the changes to a fresh copy, and evaluate each step against its own explicit time. No result grants permission to edit data.

## Build for a Go host

```ts
import { compileContract } from '@jiaxu/modeling/compiler';
import { compileGo } from '@jiaxu/modeling/go';

const { types, ir } = compileContract(modelSource);
const { go, manifest } = compileGo(modelSource, ruleSource);
```

Write the types to `contract.ts`, format the Go source with gofmt, and store the manifest alongside the generated files. Run strict TypeScript checks, Go build and shared boundary examples before deploying the reviewed version. The optional Go target parses the rule without importing or executing it. The SQL adapter runs only when using the separate `compile` entry point or the existing CLI.

The emitted `policy.Decide(input, nowUs)` is a pure calculation for an authorized input. It uses Go 1.24+ JSON tags and has no JavaScript runtime dependency. The host must reject missing fields before creating the Go struct, check identity, scope, revisions and expiry, and provide the clock as UTC microseconds. Do not decode arbitrary requests straight into an input struct. A missing value may look like zero or false. In a real operation, lock the shared resources, reload facts, re-evaluate and atomically record the accepted effects and receipt. A simulated change must never be written directly.

The manifest binds the model digest, exact rule source, emitted program before formatting and clock unit. Compare the whole regenerated output to detect manual changes. Keep the actual reviewed program and authorized inputs for replay. Digests alone cannot reconstruct a historical decision or authenticate a publisher.

## Supported subset

- One flat object, one named decision and required integer or boolean fields. Resolve relationships and field permissions before projection. The general TypeScript runtime supports richer models.
- A named exported arrow function with the exact parameters shown above. Use integer constants, integer comparisons, boolean operations, guard returns and a final literal result. Bind each addition or subtraction to a separate constant. Avoid calls, nested arithmetic, loops, mutation and implicit conversions.
- Only declared results are accepted. Proposal parameters exclude text in this target. The compiler checks the shape and the generated code checks the safe integer range at every arithmetic step. JavaScript may round an unsafe intermediate even when the final value is in range. Prove arithmetic bounds for each rule, including intermediate results, and use differential tests. Equivalence remains unproven outside the checked input domain.
- The new projection check requires an explicit `select` to list every participating type. Use `[]` for identity and revision alone. Discovery includes `positiveIntegers` and declared transitions. Numeric model literals and the example JSON adapter accept decimal integer notation only. Rebuild affected contracts and renew grants before adoption.
