# Jiaxu Praxis

[简体中文](README.zh-CN.md) · [Architecture and scope](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [Executable models and Go](docs/executable-models.md)

Praxis is a foundation for executable models of real operations, built for people and AI. This release defines objects and rules in TypeScript, previews a proposed change on a copy of the facts, and generates native Go for supported decisions. The host controls real-world actions and records what happened.

For example, a synthetic inspection reports a reading of 20,011 µm against an upper limit of 20,010 µm. The example rule proposes a second measurement. No work order is created and no part is released or rejected.

## Direction

**Praxis — An AI-Native Framework for Executable World Models.** It gives people and AI general means to describe a real operation, express how it behaves, simulate state changes, verify decisions and evolve the model. Praxis ships only general mechanisms and fictional examples. An adopter keeps its industry objects, rules and real data.

| Horizon | Goal |
| --- | --- |
| Now | A TypeScript modeling language, compiler and runtime contracts |
| Next | One model source, generated code for several targets, simulation and verification of state changes |
| Long term | An executable world model foundation for people and AI |

This release is a first-stage prototype. The seven core capabilities stand as follows.

| Capability | Available | Next |
| --- | --- | --- |
| Type system | Integers, booleans, text, dates, UTC microsecond instants, nullable values and references, bounded integer range invariants (`invariants.bounds`) | Units, physical precision, domain value types |
| Objects and relations | Objects, references, cross-scope references, explicit projections per decision, read-only linked objects (`via`) and 1-to-N child collections (`collections`) with mandatory set-completeness witnesses (`complete`) in TS and Go | Multi-hop graph traversal, historical relations |
| Functions and constraints | Restricted pure decisions returning answer, need, deny or propose. Pure collection aggregations (`count`, `sum`), declared post-state invariants (`nonNegative`, `conserve`, `bounds`), structured `needs` (`missing`, `suppliedBy`) and confirmable-plus-gap `answer` payloads | Cross-object declarative constraints |
| Actions and intents | Intent contracts. Direct and increment (`add`, `sub`) transitions checked against declared invariants | Multi-object coordinated transitions |
| Compiler and IR | Model IR, TypeScript contracts, DDL for an empty schema, authoritative source bindings (`bindings` and `projectBoundRow`) so existing objects are imported rather than redefined, and a zero-import Go target | Shared logic IR for additional target languages |
| Simulation and verification | Single-step `preview`, multi-step `simulate` and `policy.Simulate` marking hypothetical branch steps, prediction-vs-observation reconciliation (`reconcile` and `policy.Reconcile`), TS/Go comparison | Multi-object observation verification and drift attribution |
| Runtime interfaces | Authorized snapshots, evidence references across links and collection items, set-completeness gates, replay | Connection to real operations, authorization and feedback |

## Try it locally

Use Node.js 24.12 or later on the Node 24 line, or Node.js 26, with npm. The examples run without a model provider, cloud account or database.

```sh
npm ci --ignore-scripts
npm test
npm run demo
npm run demo:maintenance
npm run demo:replay
```

The first demo compares four decisions. The second checks a fictional counter. The third archives three simulated inspection inputs, then verifies that each reproduces its own result. All use invented data for software tests. They make no claims about acceptable tolerances or operating procedures at an actual facility.

| Result | Question it answers | Example |
| --- | --- | --- |
| `answer` | What can we establish? | This one dimension is within the sample limits. |
| `need` | What information is missing or inconsistent? | The counter may have reset. |
| `deny` | Why should this judgment stop? | The drawing revision differs. |
| `propose` | What could a person review next? | Request another measurement. |

## Try it as an agent

After `npm test`, inspect a single task and pass a sample snapshot through the example's JSON interface.

```sh
node examples/first-article.ts describe
node examples/first-article.ts sample | node examples/first-article.ts preview
```

The adapter fixes the evaluation time and grant for reproducibility. Edit `subject.measured_um` in the sample to try 20010, 20011 or null. A null field is unknown. Zero is a reading.

The returned evidence identifies the subject and each related row, including their scope, revision and reference path. A proposal carries one declared intent and its typed params. Use value or code to consume results and keep reason for display. Each simulation binds the normalized input, model digest, evaluation time and rule version in its trace. Only an authorized host can turn a proposal into an operation.

The API uses IR format 2 and UTC microsecond clocks. See [the upgrade notes](docs/architecture.md#upgrading-the-draft-and-testing) for changes to grants, result payloads and versioned rule bindings. See [the cross-plant example](test/scope.test.ts) for tenant-wide records, optional references and narrowly scoped delegation.

## From one declaration to three artifacts

```sh
node dist/cli.js compile examples/first-article.model.ts build/first-article
node dist/cli.js check examples/first-article.model.ts build/first-article
```

| File | Purpose |
| --- | --- |
| `model.json` | Canonical intermediate representation (IR) and SHA-256 digest of the declaration |
| `contract.ts` | Typed rows and rule signatures for the host |
| `schema.sql` | PostgreSQL DDL for a new schema with scoped keys and reference indexes |

The compiler reads a restricted TypeScript object literal. It does not import the model file. The host separately selects and runs reviewed rule code. See the [declaration](examples/first-article.model.ts) and [rule](examples/first-article.ts) side by side. Run `check` to detect generated file changes without rewriting them. Node may print an experimental type-stripping warning on stderr.

For the optional database tests, install `psql`, `createdb` and `dropdb`. Set `PGPORT`, `PGUSER` and local authentication for a **disposable PostgreSQL 19 test instance** with permission to create databases. Run `npm run test:pg`. The test connects to loopback, creates a randomly named database and drops it on completion.

## What ships

This is the v0.1 source preview. The project is licensed under [Apache-2.0](LICENSE). The local package is named `@jiaxu/modeling`, with a separate `@jiaxu/modeling/compiler` entry and a `jx-model` command. The package is marked private to prevent accidental npm publication. To use it in a separate TypeScript project, run `npm pack` here and install the resulting tarball in that project.

The core has no manufacturing rules, business data, authentication service, database client or write executor. Applications supply those separately. Read the [trust boundary](docs/architecture.md#trust-boundary) before using the preview API with real data.
