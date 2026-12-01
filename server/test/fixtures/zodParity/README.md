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

The baseline was recorded before the owned implementation. Reproduction requires
this revision and a disposable test data root. Run from the repository root.

```bash
git grep -l 'from .zod' -- server |
  NODE_ENV=test PORTOS_DATA_ROOT="$disposable_test_root" node server/test/fixtures/zodParity/recordParity.js
npm test --prefix server -- lib/schema/parity.test.js
```

Set `PORTOS_SCHEMA_PARITY_CASE` to a substring of `file#export` to print the inputs
and actual results for a matching exported schema if its digest differs.
