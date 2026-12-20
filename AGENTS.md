# Praxis contributor guidance

- Read the public contract in docs/architecture.md and the examples before changing the core.
- Keep src/ independent of industries, proprietary SDKs and storage clients. Include only fully fictional manufacturing data in examples/ and test/.
- Treat declarations as data. Never import an unreviewed candidate module. Rule implementations run as reviewed host code.
- Keep credentials, company data, private URLs and generated files out of version control.
- Use strict TypeScript. Run npm test, including positive, missing-evidence and refusal cases. Run npm run test:pg on a disposable local PostgreSQL server for SQL or reference changes.

## Engineering Gates & Verification Skill (`jxstack`)

- **Shared engineering workflow**: Cross-repo playbooks, engineering principles, and zero-dependency gates live in [jiaxu-ai/jxstack](https://github.com/jiaxu-ai/jxstack); this repository keeps only its project-local verification skill and exact ratchet.
- **Project verification skill**: [.agents/skills/verify-jiaxu-praxis/SKILL.md](.agents/skills/verify-jiaxu-praxis/SKILL.md)
- **Rule-to-enforcer map (strict zero baseline for public OSS hygiene)**:

| Rule | Mechanical Enforcer | Mutation Proof |
| --- | --- | --- |
| No secrets, private IPs, binary blobs, build artifacts, or local machine paths | `./tools/jxstack/verify.sh` (`hygiene-ratchet.json`, 0 entries) + `node scripts/check-public.mjs` | `./tools/jxstack/negative.sh` + `test/public.test.ts` |
| Every `[SCAFFOLDING-DEBT]` comment declares `WHY:` + `RETIRE_WHEN:` | `./tools/jxstack/verify.sh` (`jx-scaffolding-debt`) | `./tools/jxstack/negative.sh` |
| Minimal public dependency allowlist and npm registry tarballs | `node scripts/check-public.mjs` | `test/public.test.ts` |
| Deterministic compiled artifacts, strict TS, invariants, and TS-to-Go parity | `npm test` (`check:artifacts`, `test/go-parity.test.ts`) | Positive, missing-evidence, refusal, and Go parity tests |
| Generated PostgreSQL DDL scoped keys and cross-tenant FK rejection | `npm run test:pg` | Cross-tenant/cross-entity FK rejection assertions in `test/postgres.ts` |
| `praxis-rule-change` receipts require mutation proof and independent verifier | `jx-proof-receipt.mjs --verify` | `./tools/jxstack/negative.sh` |
