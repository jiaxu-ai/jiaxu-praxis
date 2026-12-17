# Praxis v0.1 design

[简体中文](architecture.zh-CN.md) · [Run the examples](../README.md)

A reviewed rule can also produce a branch-local change. See [executable models and the Go target](executable-models.md) for the supported subset, host responsibilities and compatibility changes.

**Can a person and an agent inspect the same evidence, reproduce a decision and see what still needs review, while the application retains control over every real-world operation?**

A measurement illustrates the problem. A reading of 20,011 µm has little meaning without a drawing revision, a feature identifier, the applicable limits and the gauge's validity at measurement time. Even when the reading exceeds the fictional limits, requesting a second measurement, taking it and signing a conclusion are three different events.

## Design and execution

```mermaid
flowchart TD
  subgraph Build["Build"]
    A["Human or agent drafts a declaration"] --> B["Parse literal data and check references"]
    B --> C["Canonical model and digest"]
    C --> D["Row types and rule signatures"]
    C --> E["Optional DDL for a new schema"]
  end
  subgraph Preview["Preview in a trusted host"]
    F["Host resolves identity, scope and evidence"] --> G["Validate snapshot and revisions"]
    G --> H["Run a reviewed rule"]
    H --> I["Answer, need, deny or propose"]
  end
  D --> G
  I --> J["Human review or additional evidence"]
  J --> F
  J -.-> K["Separate host authorization and execution"]
  K -.-> L["Receipts and observations"]
  L -.-> F
```

The compiler defines how to express data and relationships. The application defines what those relationships mean. At runtime the application provides authorized facts, an explicit clock and a reviewed function. Dashed paths belong to the host. Existing systems can map records from their own stores without using the SQL generator.

## Public and application boundaries

| Location | Responsibility | Excluded |
| --- | --- | --- |
| [Core](../src/) | Value types, declarations, compilation, discovery, scoped previews and evidence references | Industry-specific objects, thresholds, role names, credentials, execution handlers |
| [Examples](../examples/) and [tests](../test/) | Invented manufacturing scenarios, counterexamples and integration fixtures | Customer-derived samples, internal databases, production limits, actual drawings or traces |
| Host application | Domain models, proprietary policies, authentication, approvals, transactions, receipts, integrations and UI | The host must keep credentials and arbitrary execution capabilities out of model input |

Start with one package. Keep a concept in its application until more than one scenario needs the same invariant and a counterexample demonstrates the cost of omitting it. For example, tolerance bounds and counter resets are two separate domain rules. Both use the same scope and reference checks.

## Contract

A fictional job at one plant uses a shared drawing and a production slot at a second plant. Three different questions arise. Who owns a record? Which record does the reference name? Which evidence may this actor use for this decision?

| Record | Stored identity | Preview boundary |
| --- | --- | --- |
| Default | tenant_id, entity_id, id | The subject must match the grant and revision. Ordinary references stay in its entity. |
| Shared drawing | tenant_id, id | Name the type in shared. Its rows omit entity_id. Shared rows cannot point to entity-local data. Read permissions still apply. |
| Slot in another plant | tenant_id, target entity, id | The reference names a required positive integer column with entityField. The host must additionally grant the exact via field, target entity_id, id and revision for a different entity. |

See the [scope tests](../test/scope.test.ts). Nothing crosses tenants. One entity ID never grants access to a whole plant.

A reference is required by default. For a nullable reference on a requested path, a null ID and a null link reach the rule together. A present ID with a null link needs more evidence. A null ID paired with an object, or an unrelated target, is refused. Do not represent withheld data as null. Paths to the same identity must agree on revision and values. A relationship with its own quantity, time or owner can be modeled as an object.

Each decision declares its subject in `on` and its direct references in `via`. The optional `select` map narrows the fields for each participating type. Identity, version and the keys required to resolve requested links remain mandatory. Discovery, generated fact types and runtime validation share that projection. Without a selection, the entire declared field set is required. The host must authorize every field and supply exactly the selected snapshot. It also establishes whether an aggregate covers the entire relevant population.

### Results that programs can use

| Kind | Machine-readable fields | Example |
| --- | --- | --- |
| answer | A matching value object for an answer shape, otherwise a code | At 349 and 350 cycles the review_due flag changes from false to true. |
| need | code | missing_measurement, counter_reset |
| deny | code | feature_mismatch, reference_not_granted |
| propose | One declared intent with its flat params | request_remeasurement carries a reading and a feature identifier. |

Keep `reason` for people. Never parse it to route an operation. Only a decision with `intents` can propose anything. Each key selects its own parameter shape. Runtime checks reject missing or additional keys, nested values and non-finite numbers. The proposal check rejects explicit address forms while allowing identifiers such as D:03. Treat every string as data. The host still owns quantities, units, arithmetic limits and business invariants. See [typed alternatives and bounded estimates](../test/contracts.test.ts).

### Compilation and storage

The [compiler](../src/compiler.ts) strips types and parses literal data without importing candidate modules. It rejects calls, computed properties, spreads, duplicates and arbitrary arithmetic. It recognizes negative safe integer literals, but a model version must be positive. The model digest covers the canonical definition. Reordering field declarations preserves the digest and the key order visible to a rule. Run tsc separately to check host code.

The [PostgreSQL adapter](../src/postgres.ts) applies database-specific naming limits to schemas, tables and columns. DDL creates tables, primary keys, scoped foreign keys and indexes in order. Foreign keys check immediately unless deferred explicitly inside a transaction. They do not authorize reads. Existing database upgrades remain a host concern.

- Calendar dates carry no time. An instant requires a time zone and an offset of at most ±14:00. Fractional seconds are optional and allow one to six digits. Normalize to UTC microseconds for comparisons and hashing; canonical instants always have six fractional digits and end in `Z`. The evaluation clock, Grant expiry and rule argument use integer UTC microseconds since the Unix epoch (`expiresUs`, `nowUs`, `evaluatedAtUs`). Use `instantToUs` to convert a valid instant string to this numeric clock when it fits in a safe integer; other years still normalize as strings. Call `normalizeRow` on full records **before** binding parameters and reject undefined. It checks shape and precision only. PostgreSQL stores microseconds and can round finer input before a constraint sees it, so reject more than six fractional digits before binding.
- IDs are positive safe integers. Signed safe integers are valid data. A driver may return bigint as a string. Convert explicitly with range checks or use UTC and to_jsonb as in the [database tests](../test/postgres.ts). A shape error differs from an identity mismatch.

## Trust boundary

The host authenticates the actor, checks revocation and field visibility, selects a reviewed rule and supplies the evaluation clock. The [runtime](../src/runtime.ts) matches a Grant to the subject, scope, revision, decision, model namespace, version, digest, rule version and expiry. The cutoff is exclusive. A Grant and a rule binding must never come from an agent request.

Every response is marked `simulation`. A validated rule result carries evidence paths and a trace with decision, model digest, rule version, evaluation time and a digest of the normalized input. Preflight refusals and invalid outputs have an empty evidence list and null trace. The [replay example](../examples/replay.ts) archives synthetic facts and the historical context. Different hypothetical readings or limits have different input digests even when the underlying revision labels match.

A digest cannot reconstruct a snapshot. Store the protected facts or reproducible baseline and changes, policy context, code and dependencies for replay. Historical grants never authorize new operations. A version label cannot authenticate a function. Hosts must bind each version immutably to reviewed code. Freezing arguments does not sandbox a closure. The host must recheck permission, evidence, approvals and idempotency before a real action and reconcile uncertain results against receipts.

## Upgrading the draft and testing

IR format 2 replaces singular `intent` with a map of `intents`. Use an empty parameter shape and empty params for a parameterless proposal. Declare an answer shape or return a stable answer code. Pass a versioned rule binding to preview, regenerate contracts and renew grants. Time precision is microseconds: rename `Grant.expiresMs` to `expiresUs`, pass `nowUs` to `preview` and `describe`, read `nowUs` in rules, and read `Trace.evaluatedAtUs`. This release introduces no migration framework, workflow service, scripting sandbox or general graph engine.

Follow the [quick start](../README.md). Acceptance checks include deterministic compilation, drift detection, precision across a database round trip, scope and reference errors, typed results and replay. A [public source check](../scripts/check-public.mjs) runs before dependency installation. These tests cover invented fixtures. Applications must validate real processes independently.
