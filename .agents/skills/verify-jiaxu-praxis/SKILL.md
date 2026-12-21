---
name: verify-jiaxu-praxis
description: Public OSS boundary, model compiler determinism, TypeScript-to-Go parity, invariant/simulation, and PostgreSQL 19 DDL verification skill for jiaxu-praxis. Use whenever proving compiler, runtime, Go target, SQL DDL, or example changes in jiaxu-praxis.
disable-model-invocation: true
---

# verify-jiaxu-praxis

Project-local verification skill for `jiaxu-praxis` (public open-source executable world-model compiler, runtime, zero-import Go target, and PostgreSQL DDL emitter). Read cold before declaring any change complete.

## Launch & Prerequisites

- Requirements: Node.js `>=24.12` (Node 24 or Node 26), Go `1.26.x` (required by `test/go-parity.test.ts` and `test/go-target.test.ts`), and an optional disposable local PostgreSQL 19 instance for `npm run test:pg`.
- Install locked public dependencies with lifecycle scripts disabled:
  ```bash
  npm ci --ignore-scripts
  ```
- **Public repository boundary**: `jiaxu-praxis` is public open source. Keep `src/` independent of proprietary SDKs, storage clients, and industry-specific names; keep examples and tests strictly fictional; never commit secrets, private IPs, binary blobs, generated outputs (`build/`, `dist/`), or machine-specific paths.

## Doctor (Read-Only Preflight)

```bash
git status -sb
node scripts/check-public.mjs
./tools/jxstack/verify.sh
```

## Drive (Real Verification Lanes)

Select the verification lane matching your change:

1. **Public OSS Hygiene, Scaffolding-Debt & Mutation Self-Proof (offline or `--prepare` in CI)**:
   ```bash
   node scripts/check-public.mjs
   ./tools/jxstack/verify.sh
   ./tools/jxstack/negative.sh
   ```
2. **Full Build, Example Compilation, Artifact Drift Check, Typecheck & TS+Go Parity Suite**:
   ```bash
   npm test
   ```
   Executes:
   - `npm run build` (`tsc -p tsconfig.json && tsc -p tsconfig.targets.json`)
   - `npm run example` (compiles `examples/first-article.model.ts`, `examples/maintenance.model.ts`, `examples/shift-metrology.model.ts`, and `examples/rework-labor.model.ts` into `model.json`, `contract.ts`, and `schema.sql`)
   - `npm run check:artifacts` (`node dist/cli.js check ...` verifying zero generated artifact drift)
   - `tsc -p tsconfig.check.json` (strict TypeScript typecheck across sources, examples, and tests)
   - `node --test test/*.test.ts` (kernel, contracts, scope/cross-plant delegation, transitions, projections, invariants & structured `needs`, bounded collections & bindings, linked objects & `reconcile`, CLI, public boundary tests, Go codegen, and full TS-to-Go parity via `test/go-runner/main.go`)
3. **Executable Demos & Deterministic Replay Verification**:
   ```bash
   npm run demo
   npm run demo:maintenance
   npm run demo:shift-metrology
   npm run demo:rework-labor
   npm run demo:replay
   ```
   Confirms positive (`answer`), missing-evidence (`need`), refusal (`deny`), proposal (`propose`), and deterministic replay traces.
4. **Generated PostgreSQL 19 DDL & Cross-Tenant Reference Isolation (whenever touching `src/postgres.ts`, `src/compiler.ts`, or `src/model.ts`)**:
   ```bash
   PGHOST=127.0.0.1 PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}" npm run test:pg
   ```
   Creates an isolated random `model_test_<uuid>` database from `template0` on `127.0.0.1`, applies generated DDL, proves cross-tenant, cross-entity, and missing foreign-key inserts are rejected, validates model evolution without hand-written `ALTER` statements, and drops the disposable database.

## Mandatory Invariants

- **Declarations as data**: The compiler parses restricted TypeScript object literals via `acorn` without importing candidate model modules. Reviewed host code owns execution and side effects.
- **TS-to-Go parity**: Any rule, bound, invariant, linked object, collection aggregation, `simulate`, or `reconcile` change must preserve identical behavior between TypeScript `src/runtime.ts` and zero-import generated Go (`targets/go.ts`), proven by `test/go-parity.test.ts`.
- **High-impact proof receipts**: Changes matching `praxis-rule-change` or `formal-proof-sync` require an observed mutation proof and an independent verifier (`jx-proof-receipt.mjs --verify`).

## Evidence

Save verbatim command logs and any `jx-proof-receipt.json` under an isolated temporary directory created with `mktemp -d` (or `"$TMPDIR/jx-proof/<commit-sha>"`). Never commit `build/`, `dist/`, screenshots, or temporary proof files.

## Cleanup

`npm run test:pg` drops its temporary `model_test_<uuid>` database in a `finally` block. Clean up any temporary `mktemp -d` evidence directories after verifying they are outside the tracked worktree (`git status -sb`).

## Helpers

- `scripts/check-public.mjs` — pre-install public OSS source boundary, dependency allowlist, and artifact check.
- `tools/jxstack/verify.sh` — public-mode `jx-hygiene` (zero ratchet) and `[SCAFFOLDING-DEBT]` validator.
- `tools/jxstack/negative.sh` — mutation proof confirming hygiene, debt, and `praxis-rule-change` proof-receipt gates catch broken inputs.
