# Praxis contributor guidance

- Read the public contract in docs/architecture.md and the examples before changing the core.
- Keep src/ independent of industries, proprietary SDKs and storage clients. Include only fully fictional manufacturing data in examples/ and test/.
- Treat declarations as data. Never import an unreviewed candidate module. Rule implementations run as reviewed host code.
- Keep credentials, company data, private URLs and generated files out of version control.
- Use strict TypeScript. Run npm test, including positive, missing-evidence and refusal cases. Run npm run test:pg on a disposable local PostgreSQL server for SQL or reference changes.
