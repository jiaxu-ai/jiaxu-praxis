# `jiaxu-praxis` Public OSS `jxstack` Gates

Wires pinned [`jiaxu-ai/jxstack`](https://github.com/jiaxu-ai/jxstack) (`v0.1.0` / `8a5d0189`) public open-source gates into `jiaxu-praxis` CI and local workflows. Local offline snapshots (`../jxstack`, `~/.jxstack`, or `$JXSTACK_ROOT`) are verified against both the pinned commit SHA and the recursive `checks/` SHA-256 digest unless `JXSTACK_ALLOW_UNPINNED=1` is explicitly set.

## Commands

```bash
# Local offline run (archives pinned commit from ../jxstack or $JXSTACK_ROOT)
./tools/jxstack/verify.sh
./tools/jxstack/negative.sh

# CI reproducible run (fetches exact pinned commit from github.com/jiaxu-ai/jxstack)
./tools/jxstack/verify.sh --prepare
./tools/jxstack/negative.sh --prepare
```

## Promoted Rule-to-Enforcer Mapping

| Rule (`AGENTS.md`) | Mechanical Enforcer | Ratchet |
| --- | --- | --- |
| No secrets, private keys, private IPs, binary blobs, build artifacts, or local machine paths | `jx-hygiene.mjs --mode public` + `node scripts/check-public.mjs` | `tools/jxstack/hygiene-ratchet.json` (0 legacy violations — strict zero baseline) |
| Every `[SCAFFOLDING-DEBT]` comment must declare `WHY:` + `RETIRE_WHEN:` | `jx-scaffolding-debt.mjs` | Zero malformed allowed (0 currently tracked) |
| Minimal public dependency surface and npm registry integrity | `node scripts/check-public.mjs` + `test/public.test.ts` | Allowlisted direct dependencies only |
| Model compilation determinism, TypeScript strictness, and TS-to-Go semantic parity | `npm test` (`check:artifacts`, `tsc -p tsconfig.check.json`, `test/go-parity.test.ts`) | Full positive, missing-evidence, refusal, invariant, and Go parity suites |
| Generated PostgreSQL DDL scoped keys, cross-tenant FK rejection, and evolution | `npm run test:pg` | Disposable local PostgreSQL 19 instance |
| High-impact `praxis-rule-change` receipts require mutation proof and independent verifier | `jx-proof-receipt.mjs --verify` | Fail-closed schema, mutation proof, & independent verifier checks |

`tools/jxstack/hygiene-ratchet.json` is locked at zero entries—any new public hygiene finding fails CI immediately.
