# Schema fixtures

`zodBehavior.json` preserves the reference answers recorded from Zod 4.6.7
at commit `9e983d6cf1`. The parity suite replays 40 validator behavior cases
and 80 tool JSON Schema round trips. Each round trip keeps its original tool
schema, input probes and expected parse digest together.

`publishedContracts.snapshot.json` records the current API, socket, Agent
Context and CoS tool JSON Schema plus the JSON Schema input and output mode
examples. For an intentional wire change, run the following from the repository
root and review the resulting JSON Schema diff.

```sh
node scripts/regen-published-contracts-snapshot.js
npm test --prefix server -- lib/schema/parity.test.js
```

The migration's per-schema digests were retired. Request and data validators
are exercised by their route and service suites.
