# Schema fixtures

`zodBehavior.json` preserves the reference answers recorded from Zod 4.6.7
at commit `9e983d6cf1`. The parity suite replays 40 validator behavior cases
and 80 tool JSON Schema round trips. Each round trip keeps its original tool
schema, input probes and expected parse digest together.

Live published contracts (API, socket, Agent Context and CoS tool schemas) are not
snapshotted: `parity.test.js` checks their structural validity, so adding a tool,
operation or socket event needs no fixture regeneration.

The migration's per-schema digests were retired. Request and data validators
are exercised by their route and service suites.
