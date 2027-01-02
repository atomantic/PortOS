# Test memo

PortOS can reuse a complete passing Vitest file verdict with the same
verified inputs. A failed file, a partial file and a name-filtered case set
cannot record a full-file pass. A run with failed tests still records the
files that passed. A run with an error outside its tests records nothing:
an unhandled error, a crashed worker, an interrupted run, a leak found at
teardown or a missing run report. The server and client jobs on `main` save
those records after a red test step; the DB, browser and Windows jobs save
only after a green one. Set `PORTOS_TEST_MEMO=off` to turn off reads and writes.
Set `PORTOS_TEST_MEMO_VERBOSE=1` to show reused files, their origins and the
full list of unexpected recording refusals.

## What the key covers

The key covers suite content, local static and dynamic dependency closure,
runner and coverage configuration, lockfiles, Node/platform/architecture,
relevant environment, and known non-module file and tree inputs. Scoped
walks need a deterministic root and provable path filters. Tests that read
tracked membership include that membership as an input. Dirty and newly
added relevant files change the key. Unknown subprocesses, unbounded paths
and live-service or machine-local inputs fail closed.

The `server`, `db`, and `client` runners record a verdict only when its key
covers every tracked repository file the test read. A directory listing with
tracked descendants must fall within a keyed directory input. The memo reports
the first uncovered path and runs the test again when selected.

Always-run guards execute when the plan requires them. Use
`// test-memo: never` near the input boundary for tests that require live
inputs the detector cannot capture. An entry of one browser profile (smoke,
full) or browser project never skips a file in another. A browser profile can
record a verdict when every skipped case falls outside its name filter.

## Environment-gated suites

Only the allowlisted variables in `TEST_MEMO_ENV`
(`scripts/lib/testMemo/constants.js`), plus `PORTOS_TEST_PYTHON` for suites
that reach Python, are hashed into memo keys. Worker-count and diagnostic
variables stay out of `TEST_MEMO_ENV` because they do not change what a suite
proves.

If a test file gates `describe`, `it`, or `test` with `.runIf` or `.skipIf`
on a `process.env.<NAME>` flag (directly or through a module-level `const`
binding):

- Add `// test-memo: never` when the entire suite depends on host OS state,
  live Docker engines, external crash fixtures, or other unkeyed runtime state.
- Register `<NAME>` in `TEST_MEMO_NEVER_ENV` (`scripts/lib/testMemo/constants.js`)
  when the suite's default path is deterministic and memoizable, while setting
  `<NAME>` opts into a live runtime (such as CDP or a loopback service),
  external media/manifests, or an unversioned local binary. Default runs stay
  memoizable in CI; opt-in runs return `memoizable: false` so repeat runs
  against the same endpoint or path always execute fresh.
- Otherwise, register `<NAME>` in `TEST_MEMO_ENV` when both default and opt-in
  paths are deterministic and cacheable.

The always-run repository guard `server/test/guards/repo/test-memo-env-gates.test.js`
enforces this contract across tracked test files.

## Git fixtures

Use `// test-memo: git-fixture` only if every Git call runs in a temporary,
test-created repository. Initialize it before any command could discover
an enclosing checkout. Pass its directory explicitly through wrappers.
The key includes the verified executable and Git version plus effective
system/global configuration, includes and environment overrides. The marker
is a reviewed claim. Review every route to Git, including wrapper calls and
repository paths passed through arguments or environment variables. The
declaration checker inspects direct spawn calls for a literal Git program
with separate arguments and an explicit `cwd` or leading `-C`. It rejects
a directory that resolves to the checkout or home, or is spelled as a
relative or nullish value.

## Database suites

Trusted CI can reuse complete verdicts in a separate `db` lineage. Inputs
include the pinned Postgres image resolved from `docker-compose.yml`, DB
config, schema setup and tracked suite dependencies. The collection fixture's
key includes eligible tracked paths, staged identities, effective modes and
working bytes. Use `npm run test:db` for live validation against
`portos_test`. The impact plan can also require a live restore probe.

## Store and seeding

The default writable store is `~/.portos/test-memo/`. Use
`PORTOS_TEST_MEMO_DIR` to isolate writes and `PORTOS_TEST_MEMO_READ_DIRS`
to add read-only inputs. Hosted CI can seed from a trusted upstream store.
Keep seeds read-only and write complete successes to the current run's
store. A missing, corrupt, incompatible or untrusted record executes the
suite. The report combines matching memo hits and executed verdicts for
the selected head.

## Selection and shards

[CI selection](GITHUB_ACTIONS.md#test-selection) picks the test files and
shards partition them. The memo only skips files within that set while
preserving shard or browser-project identity where it affects the run. Its
absence cannot reduce required coverage.
