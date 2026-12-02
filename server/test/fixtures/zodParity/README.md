# Zod 4.6.7 parity baseline

The JSON fixture captures the synthetic inputs and SHA-256 parse results for 2,246
exported schemas, 40 targeted behavior cases, and 80 CoS tool argument round trips.
It also holds the complete JSON Schema for API operations, socket events, Agent
Context, and CoS tool inputs. Each schema stores
one example and a set of replacements or field edits.

The recorder walks the schema definitions for exported request and data validators.
It caps generated recursion depth, strings at 256 characters, and arrays at 12
items. Custom regexes and refinements can require domain-specific inputs. The
generated probes are supplemented by the explicit format, refinement, and parsing
cases in `parityCases.js` and by the route suites.

The baseline and recorder were committed in `9e983d6cf1` while Zod 4.6.7
was still installed. To reproduce the recording, use that revision in an
isolated checkout with its locked dependencies and a disposable test data root.
To replay the fixture against the current implementation, run
`npm test --prefix server -- lib/schema/parity.test.js`.

Set `PORTOS_SCHEMA_PARITY_CASE` to a substring of `file#export` to print the inputs
and actual results for a matching exported schema if its digest differs.

`continuityContracts.json` captures the socket event and tool inputs added
after the Zod migration for Script Supervisor. The published contract test
checks those additions alongside the unchanged historical reference.

`exportedSchemaDeltas.json` records intentional changes to exported schemas
without rewriting the historical baseline. Each `file#export` entry supplies
the export's digest and optional replacement inputs. A null input entry replays
the baseline inputs. For the System Health warning type
added in #20961, the recorder from `9e983d6cf1` first reproduced the historical
row, then recorded the same schema with the `folder-access` enum member added,
both using the pinned Zod 4.6.7 reference. This records the new accepted value
and the updated enum errors for invalid values.
