# Praxis v0.1 design

[简体中文](architecture.zh-CN.md) · [Run the examples](../README.md)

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

**Data.** A model has a namespace and a positive integer version. Each object has a name. A row has a tenant, an isolation unit within the tenant, an ID and an opaque revision. Identity columns use positive safe integers. Other fields support text, safe integers, booleans, calendar dates and instants with an explicit time offset. Nullable fields must still be present. Units are application conventions. The inspection example uses integer micrometres.

**Relationships.** A reference names an existing object type. A decision specifies its subject in `on` and the direct references it consumes in `via`. Each listed reference must resolve to one matching record in the subject's scope. Multiple paths to the same identity must agree on revision and values. A relationship that needs its own quantity, time or owner can be modeled as an object. This version does not traverse arbitrary graphs.

**Logic.** A reviewed TypeScript function receives frozen copies of the validated facts and an evaluation time. Reference types alone cannot establish semantic correctness. The example rule checks the drawing revision and feature even after the foreign key resolves.

**Proposals.** A query has three possible outcomes, `answer`, `need` and `deny`. Declaring an `intent` also permits `propose` for that one name. Runtime checks reject unexpected output fields or undeclared intents. Treat `reason` as display text. Never interpret it as a command.

### Compilation

The [compiler](../src/compiler.ts) strips types and parses a literal default export. It rejects calls, spread properties, computed keys, duplicate fields and additional executable statements. It does not import candidate files. Run the TypeScript checker separately for application types. The three artifacts are deterministic for a given compiler version and model.

The generated DDL creates tables first, then primary keys, scoped foreign keys and indexes. It checks references immediately by default. To insert mutually required records in a single transaction, the caller can explicitly defer constraint checks until commit. DDL targets a new schema. Existing database upgrades, read isolation and authorization belong to the application.

## Trust boundary

1. The host authenticates the actor, verifies delegation, resolves visible facts and supplies a trusted clock. The [runtime](../src/runtime.ts) checks the host-supplied Grant against the namespace, version, decision, subject scope, ID, revision and expiry. It checks that the actor is present. It cannot verify the actor's identity or detect revocation on its own. Never use an agent-supplied grant.
2. Discovery describes one granted decision and the declared fields of its subject and direct evidence types. Hosts must remove sensitive fields before granting access to a model. `describe` does not enforce per-field visibility.
3. A failed precondition in the runtime returns no evidence. A rule's result carries the scoped record identities, revisions and reference paths used in the preview. Identifiers and reasons can themselves be sensitive. Apply disclosure rules to the response.
4. A person can correct the facts, reject a proposal or ask for another preview. Persisting a draft is a write. Before executing anything, the host must recheck evidence, authority, approvals and idempotency. Reconcile uncertain external outcomes against receipts.
5. For replay, retain the model, rule implementation and dependency versions, inputs, scope and evaluation time. The digest covers the canonical declaration only. It does not authenticate rules or snapshots. One operator override does not authorize a permanent change in policy.

Host functions are ordinary trusted code. Freezing inputs does not prevent a closure from accessing ambient state. This preview provides no sandbox, identity provider, autonomous learning loop or external transaction processor.

## Acceptance checks

| Area | What the tests establish |
| --- | --- |
| Compilation | Equivalent declarations produce identical artifacts. A changed field alters generated contracts. The CLI detects drift without overwriting edits. |
| Inspection | Inclusive limits, missing evidence, future dates, drawing mismatches and proposals have distinct outcomes. No feature test releases a part. |
| Maintenance | A missing or decreasing counter needs review. Reaching the review point returns a read-only answer. |
| Isolation | Tenant or entity mismatches cannot satisfy references. Conflicting duplicate evidence stops the rule. |
| Storage | A changed model produces a new column in a separate schema. Complete cyclic inserts succeed and incomplete transactions fail. |

Run the checks described in the [quick start](../README.md). Passing software tests establishes the behavior of these fixtures. Operational use needs independent validation against the target process.
