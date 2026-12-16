# Contributing to Praxis

Start from the [design](docs/architecture.md) and a small reproducible case. For a general-purpose feature, explain the shared invariant and show how removing it leads to an incorrect outcome. Keep process-specific rules in examples or in the host application.

## Local checks

Use Node 24.12+ on the 24 line or Node 26. Run `npm ci --ignore-scripts` followed by `npm test`. For compiler, relationship or storage changes, run `npm run test:pg` against a disposable local PostgreSQL instance as described in the [README](README.md). CI runs both suites.

## Public contributions

- Use synthetic examples created for this project. Do not submit customer or production data, even after redaction.
- Exclude proprietary workflows, internal links, deployment identifiers, credentials, logs and build output.
- Keep declarations data-only. Submit code for human review separately from model input.
- Test the expected result, missing evidence and a refusal. Document the scope and any incompatible behavior.
- Check the diff and commit metadata before opening a pull request. Only submit material you are entitled to contribute under [Apache-2.0](LICENSE).

Run `node scripts/check-public.mjs` after staging changes. It checks tracked paths, local addresses, common output files, literal imports and npm metadata before CI installs dependencies. Review the package allowlist when adding a dependency. The check is a backstop. It cannot determine whether a fixture or algorithm was derived from a private source.
