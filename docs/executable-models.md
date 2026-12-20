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

The [branch test](../test/transition.test.ts) shows how to use the validated `changes` returned by `preview`. A transition maps projected subject fields to declared parameters of one intent, either directly (`{ used: 'next' }`) or as integer increments (`{ free: { sub: 'qty' }, reserved: { add: 'qty' } }`). Only required integer and boolean fields with matching types can change, and `add`/`sub` deltas require non-null integer fields and parameters. Identity, revision, references, scope keys and hidden fields are protected. Keep the baseline for comparison, apply the changes to a fresh copy, and evaluate each step against its own explicit time. No result grants permission to edit data.

## Invariants, structured needs and gap answers

A model can declare post-state invariants per object (`invariants: { bin: ... }`) or per decision (`invariants: { ... }`), alongside structured missing-evidence catalogs (`needs`) and multi-field `answer` shapes:

```ts
invariants: {
  bin: {
    nonNegative: ['free', 'reserved'],
    conserve: [['free', 'reserved']],
    bounds: { reserved: { min: 0, max: 500 } },
  },
},
decisions: {
  allocate: {
    on: 'bin',
    needs: { cycle_count: { missing: ['counted', 'free'], suppliedBy: 'warehouse_counter' } },
    answer: { confirmable: { type: 'int' }, gap: { type: 'int' }, missing_fact: { type: 'text' } },
    intents: { reserve_stock: { qty: { type: 'int' } } },
    transitions: { reserve_stock: { free: { sub: 'qty' }, reserved: { add: 'qty' } } },
  },
}
```

- **Post-state invariants**: Every `propose` transition evaluates `add`/`sub` in safe-integer arithmetic (refusing overflow beyond `±(2^53 - 1)` with `deny` / `invalid_result`), checks `nonNegative` (`after[f] >= 0`), checks `conserve` (`sum_before === sum_after` in exact integer arithmetic), and checks `bounds` (`min <= after[f] <= max`). Object-level and decision-level `bounds` merge automatically to the tighter range (`Math.max(objMin, decMin)` and `Math.min(objMax, decMax)`), rejecting contradictory bounds at compile time. If any invariant fails—including a transition accidentally mapped to a non-conserving parameter or exceeding a range bound—both `preview()` and Go `Decide` / `Step` refuse with `deny` and code `invariant_violated`, omitting `changes` and leaving the input copy untouched.
- **Structured `needs`**: When `needs` is declared on a decision, TypeScript and Go restrict `need` codes to the declared keys and automatically attach `missing` and `suppliedBy` to returned `need` outcomes. Decisions without `needs` retain open `need` codes.
- **Confirmable-plus-gap `answer`**: Multi-field `answer` shapes carry integer, boolean and literal text fields in both TypeScript and Go, including local `const` arithmetic inside guard blocks.

## Set-complete 1-to-N collections and authoritative source bindings

When a decision depends on competing child records (such as active reservations against a shared lot), declare `collections` on the decision alongside optional `bindings` mapping declared object fields to existing authoritative host views:

```ts
bindings: {
  lot: {
    source: 'inventory.lot_balance_v1',
    scope: 'entity',
    asOf: 'snapshot_at_us',
    fields: { on_hand: 'on_hand_qty', allocated: 'allocated_qty', requested: 'request_qty' },
  },
},
decisions: {
  allocate_lot: {
    on: 'lot',
    collections: { reservations: { of: 'reservation', via: 'lot_id' } },
    select: { lot: ['on_hand', 'allocated', 'requested'], reservation: ['lot_id', 'qty'] },
    // ...
  },
}
```

- **Set-completeness gate**: Each collection input carries `{ complete: boolean, items: [...] }`. Before calling the rule, both `preview()` and Go `Decide` validate every item's identity, revision, projected fields, back-reference (`item[via] === subject.id`, refusing mismatches with `deny` / `invalid_reference_shape`) and cross-evidence consistency (`need` / `conflicting_evidence`). If any declared collection has `complete: false` (for example a truncated or paginated query), evaluation stops immediately with `need` and code `incomplete_set`. Validated collection items are recorded in `preview()`'s `evidence` list and preserved read-only across `simulate` and `policy.Simulate`.
- **Pure aggregations (`count`, `sum`)**: Rules import `count` and `sum` from `@jiaxu/modeling` and bind `const lines = count(c.reservations)` or `const committed = sum(c.reservations, 'qty')`. Both TypeScript `preview()` and zero-import Go evaluate `sum` step by step and refuse any partial or final sum outside `±(2^53 - 1)` with `deny` / `invalid_result`.
- **Authoritative source bindings (`bindings`, `projectBoundRow`)**: `model.bindings` maps 100% of a bound object's declared fields to dotted host column or payload paths (`entity` scope by default, `tenant` for `shared` objects). `describe()` and `compileGo`'s `manifest` surface `bindingsDigest` and projection-narrowed `bindings` for participating types, and `projectBoundRow(model, objectName, rawRow, decisionKey?)` projects raw host rows directly into normalized `Row` snapshots.

## Build for a Go host

```ts
import { compileContract } from '@jiaxu/modeling/compiler';
import { compileGo } from '@jiaxu/modeling/go';

const { types, ir } = compileContract(modelSource);
const { go, manifest } = compileGo(modelSource, ruleSource, 'release');
```

Write the types to `contract.ts`, format the Go source with gofmt, and store the manifest alongside the generated files. For a single-decision model the third `decisionKey` argument is optional; for a multi-decision model compile each decision into its own Go package. Run strict TypeScript checks, Go build and shared boundary examples before deploying the reviewed version. The optional Go target parses the rule without importing or executing it and emits zero Go standard-library imports. The SQL adapter runs only when using the separate `compile` entry point or the existing CLI.

The emitted `policy.Decide(input, nowUs)` is a pure calculation for an authorized input. It uses Go 1.24+ JSON tags and has no JavaScript runtime dependency. When `via` is omitted or empty, `Input` remains a flat struct of projected subject fields. When `via` names read-only linked references (required or `nullable: true`), `Input` attaches `Links` with typed `*<Edge>Link` structs carrying `ID`, `Revision` and projected integer or boolean fields. The host must reject missing fields before creating the Go struct, check identity, scope, revisions and expiry, and provide the clock as UTC microseconds. Do not decode arbitrary requests straight into an input struct. A missing value may look like zero or false. In a real operation, lock the shared resources, reload facts, re-evaluate and atomically record the accepted effects and receipt. A simulated change must never be written directly.

The manifest binds the model digest, exact rule source, emitted program before formatting and clock unit. Compare the whole regenerated output to detect manual changes. Keep the actual reviewed program and authorized inputs for replay. Digests alone cannot reconstruct a historical decision or authenticate a publisher.

## Supported subset

- Multi-object models (including `shared` objects), explicit `select` projections, optional `via` read-only linked objects (required or nullable), optional `collections` 1-to-N child sets (emitting `ID` and `Collections` on `Input`), and projected non-null integer or boolean business fields. Unprojected text, date, instant or reference fields on participating objects may be withheld via `select`, and `[]` projects a linked object to its `ID` and `Revision` alone.
- A named exported arrow function taking `({ subject: s, links?: l, collections?: c }, nowUs)` (optionally preceded by `import { count, sum } from '@jiaxu/modeling'`). Use integer constants, `count(c.<collection>)`, `sum(c.<collection>, '<intField>')`, integer comparisons, boolean operations, nullable link guards (`l.review === null`, `l.review !== null`), guard returns and a final literal result. Nullable links must be narrowed for `null` before reading `l.<link>.<field>` (including short-circuit `&&` and `||` guards). Bind each addition, subtraction or collection aggregation to a separate constant. Avoid arbitrary calls, nested arithmetic, loops, mutation and implicit conversions.
- Only declared results are accepted. Proposal parameters exclude text in this target.
- Go evaluates every addition, subtraction and comparison as an IEEE 754 double, step by step, exactly as JavaScript evaluates the TS rule. Both sides therefore reach the same decision for every input, including intermediates beyond 2^53. Like `preview()`, Go refuses an unsafe clock with `not_authorized`, an unsafe integer subject input with `invalid_subject_shape`, a missing required link with `missing_reference` (`need`), a malformed link `ID`, `Revision` or integer field with `invalid_reference_shape`, conflicting snapshots of the same linked record with `conflicting_evidence` (`need`), and an unsafe integer result with `invalid_result`. Values that large do not occur in real counts or timestamps. A rule that relies on them is wrong in both languages alike.
- The file declares `package policy`. Put each decision in its own Go package.
- The projection check requires an explicit `select` to list every participating type. Use `[]` for identity and revision alone. Discovery includes `positiveIntegers` and declared transitions. Numeric model literals and the example JSON adapter accept decimal integer notation only. Rebuild affected contracts and renew grants before adoption.

## What the checks prove

Comparing TS with Go shows only that the compiler preserved the rule. Both sides come from one source, so a wrong rule or a wrong transition passes that comparison unchanged. A downstream fault test mapped a transition to the wrong parameter: the regenerated code passed every TS/Go comparison and every expectation that left out `changes`. Write expected outcomes independently of both implementations, include the predicted `changes`, and keep examples where evidence is missing and where the rule must refuse. [test/go-parity.test.ts](../test/go-parity.test.ts) compiles, vets and runs the generated Go next to `preview()` this way.

## A branch is not a snapshot

A preview of a branch that applied earlier `changes` still cites the baseline revision in its evidence. Only `trace.inputDigest` differs. Before treating a result as a statement about current facts, compare that digest with the stored snapshot, or give each hypothetical branch its own revision in the grant. Simulated changes stay out of transactions: a host reloads the facts and decides again under its own locks.

## Compare paths and multi-step trajectories

`policy.Step(s, nowUs)` evaluates one authorized value copy and returns the next input and the decision. Only a proposal with declared assignments changes the returned copy. Keep the original input for another branch. Supply the evaluation time on each step. Callers cannot hand Step an arbitrary patch.

For multi-step scenarios across explicit evaluation timestamps `clocksUs`, use `simulate(model, key, grant, clocksUs, input, binding)` in TypeScript and `policy.Simulate(initial, clocksUs)` in Go. Both start from an isolated copy of the baseline input, mark step `0` with `hypothetical: false` and subsequent steps along the unexecuted branch with `hypothetical: true`, preserve read-only linked objects untouched across steps, advance subject state on valid `propose` transitions after invariant checks, and halt as soon as a step returns `answer`, `need` or `deny`.

## Reconcile predictions with authoritative observations

After a host executes a real transaction and records an authoritative receipt (for example an actual pick, shipment or cycle-count record, never a caller's self-reported completion flag), compare the predicted post-state against the observed post-state with `reconcile(model, objectName, predicted, observed, fields?)` in TypeScript or `policy.Reconcile(predicted, observed)` in generated Go:

- Both compare projected subject fields in deterministic order and return `matched: true` only when every checked field agrees.
- Each `FieldDrift` records `{ field, predicted, observed }` and attaches an exact signed safe-integer `delta = observed - predicted` on integer fields (omitted when the difference exceeds `±(2^53 - 1)` or on non-integer fields).

The host owns shared resources, baseline refresh, scope and transaction checks. Never persist a simulated copy as a real operation. Regenerate artifacts when adopting Step, Simulate or Reconcile because the program digest changes. Retain the old version for replay.
