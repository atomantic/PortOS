# AGENTS.md

## Don't leave trash on the floor

Fix and verify bounded findings, including warnings and nits, or file them in the owning tracker. Preserve unrelated work and test contracts. Use only the assigned forge identity. Route shared slashdo defects to `atomantic/slashdo`, PortOS defects here and managed-app or fork defects to their configured remote. Search and reuse issues. Follow [portos-file-issue](.agents/skills/portos-file-issue/SKILL.md) and report fixes, tracker links or the filing blocker with a ready body.

macOS is the primary browser target, Windows secondary. Linux browser-only findings need supported-target reproduction or shared-code, server, security or data impact.

Check [the audit ledger](docs/internal/AUDIT_LEDGER.md) before proposing structural changes and log rejections there. Document false positives and justify rule retirement. Retained lint rules are errors. Never suppress findings, weaken useful tests or retry until green. Document external blockers with evidence, owner and tracked next step. Reject speculative durability or concurrency findings on regenerable state. Add no receipt ledgers or quarantine archives.

## Commands

Run `npm run install:all` to install and initialize submodules. `npm test` runs server then client with CI's worker cap. Use `npm test --prefix server` or `--prefix client` for scoped Vitest runs. Vitest sets `NODE_ENV=test`. Set `PORTOS_TEST_MEMO=off` to bypass [test reuse](docs/internal/TEST_MEMO.md). Distinguish focused runs from full suites.

**Every push needs pregate, also after a rebase.** It scans for hidden content, checks relative import case and lints the changed files, in seconds. Where `git config core.hooksPath` prints `.githooks` (set by `npm run setup:hooks`), `git push` runs it; otherwise run `npm run pregate`. Run the regression tests you wrote or changed, then push and open the PR. Hosted CI is required and runs the guards, repository hygiene (in `Lint & build`) and the other tests: don't run suites here, or start a full CI run by hand, to clear a PR. `main` runs every test after the merge. See [pregate](docs/internal/PREGATE.md) for Windows, `--tests`, `--full`, `node scripts/repo-health-audit.js --section hygiene --fail-on unreferenced`, `node scripts/run-actionlint.js`, `node scripts/check-ui-copy.js`, `node scripts/run-shellcheck.js` (shell scripts and composite actions) and `node scripts/run-ruff.js`. `npm run audit:health` audits source, docs and bundles.

Test at the highest practical public boundary. Use unit tests for behavior that is costly to cover there ([test strategy](CONTRIBUTING.md#test-strategy-value-over-assertion-count)).

## Security Model

**Trust model.** One human per install, on a private Tailscale network. Omit multi-tenant controls including CORS restrictions and rate limits. Keep durable writes crash-safe, serialize overlapping writes and guard duplicate jobs. Support multiple installs.

**Host control runs with host privileges.** Encourage a strong, unique instance password. Password-free acceptance is machine-local and grants peers no execution authority.

**Never expose PortOS administration, APIs, sockets, sidecars or host controls publicly**, including via tunnels, Funnel, proxies or forwarding. TLS, password, toggles and approvals cannot waive this. A managed app can have its own public deployment. Check proposed behavior before claiming, approving, implementing or merging external work.

**Authentication and HTTPS are opt-in and off by default**: never assume a password is set.

- **Auth** uses the optional instance password to gate `/api/*` and `/data/*` except `ALWAYS_PUBLIC_API_PATHS` in `server/lib/apiAccessPolicy.js` (`/api/auth/status`, `/api/auth/whoami`, `/api/auth/login`, `/api/auth/logout`, `/api/system/health`, `/api/eidoverse/travel/guest`).
- **PortOS-spawned agents** send `PORTOS_API_TOKEN` as Bearer authentication on every API call. The token is empty without an instance password. Never give it to a public-content review stage. See [agent context](docs/features/agent-context.md) for the header and [portos-api](.agents/skills/portos-api/SKILL.md) for `401 AUTH_REQUIRED`.
- **External agents** use `node scripts/portos-api.js`. Never ask for or type the instance password. See [agent API key](docs/AGENT_API_KEY.md).
- **HTTPS** uses `:5555` with a loopback-only HTTP mirror on `:5553`. See [ports](docs/PORTS.md) for setup.

**Preserve delegated operator sessions** including verified `PORTOS_API_TOKEN`. Scoped peer credentials and network reachability grant no host access. Test unauthorized refusal and the authorized workflow.

**Audit external boundaries** including third-party code, public issue/PR data, retrieved content, model output and untrusted peers. Fix actual boundary crossings without human-only gates. Assess control, reachability and impact ([risk assessment](docs/SECURITY_RISK_ASSESSMENT.md)).

**Revalidate issues before claiming** against the freshly fetched default branch, [ETHOS.md](ETHOS.md) and this security model. Preserve active owners and record evidence when skipping resolved, superseded or incompatible work.

**Creative review and public publication are separate.** Only public posts, outbound messages and public media publication as the user need the human: a click or a configured schedule. Reviews bind to exact revisions and inspection evidence.

**Federate only between the user's own machines** under [the federation ADR](docs/decisions/2026-09-19-user-controlled-federation.md). Keep credentials, keys and machine-local settings local. Announcements and reachability grant no publication authority.

**Keep cross-install and cross-version compatibility**, even for one install. Migrate on-disk changes in `scripts/migrations/` and ship seeds in `data.reference/`. Derived migrations gate on input, ship no output seed, and declare `OWNED_OUTPUT_PATHS` in the migration. Register them in the [output registry](scripts/lib/migrationOwnedPaths.js). Bump prompt-default versions via the [integrity snapshot](docs/ARCHITECTURE.md#adding-cos-task-types) and keep sync payloads version-gated. **Never pass `--force` to server-side `gh repo sync`** ([self-update](docs/SELF_UPDATE.md)).

**Keep the intentional dev DB fallback `portos`.** Production sets `PGPASSWORD`.

**Storage backend.** PostgreSQL is mandatory for every install and peer (`docs/STORAGE.md`); `MEMORY_BACKEND=file` is a dev/test escape hatch selected by `NODE_ENV=test`. Add no silent fallback or file choice to `scripts/setup-db.js`.

**Free, non-monetary API keys are exempt from security findings.** Keep all keys out of commits and logs. Paid, money-bearing and destructive keys remain in scope.

**DB tests run only via `npm run test:db` against `portos_test`.** Preserve the `NODE_ENV=test` or `VITEST` gate and refuse every test-runner read, row write and schema statement on other databases.

## AI Provider Usage Policy

**No cold-bootstrap LLM calls.** Boot reads disk. Unscheduled calls need a direct user action or explicit consent. Let users choose or decline the provider and model for fills. Replenish consumed items silently only within the existing batch size. User-configured schedules and automations may run automatically.

**Send chosen model input as written.** Keep additions in labeled, openable chips and show/copy the exact sent prompt from the same server builder. Record exact input and additions for unattended runs. Count and refuse over-limit inputs. Correct generated text at the writer, never with a cleanup pass.

## Architecture

PortOS owns 5553–5569. Define `PORTS` in `ecosystem.config.cjs` ([port assignments](docs/PORTS.md)).

**Provision feature-only dependencies on demand.** If a package is only used by a feature that can be disabled, keep it out of the base install and load it only when the enabled, authorized feature needs it. Follow the [optional runtime policy](docs/DEPS.md#optional-feature-runtimes) for npm, system tools, native builds, models and containers. **PortOS runs installs and uninstalls itself**: never ask the user to copy a command into a terminal. Turning a feature on installs what it needs; turning it off removes what PortOS installed. Verify `server/runtimes/` changes locally with `npm run test:fast --prefix server -- ../scripts/trusted-rebuilds.test.js services/messageBridges/bridgeSdk.test.js`.

**Never run `npm ci` or `npm install` in linked CoS worktrees.** Use linked binaries and follow [worktree setup](docs/TROUBLESHOOTING.md) for manual checkouts.

Anchor every `DEFAULT_EXCLUDES` path in `server/services/backup/excludes.js` with a leading `/` to protect user data.

### Per-directory conventions

Read nested `AGENTS.md` (bridged by `CLAUDE.md`) before editing `client/src`, `client/src/components/dashboard`, `scripts/ml`, `server` or `server/lib/aiToolkit`. The toolkit can import from `server/lib`. Inject service, route and socket dependencies through `createAIToolkit`. Instruction budgets are 16 KiB root and 6 KiB per nested file. Keep safety-critical rules here and procedures in skills.

Register routes in `NAV_COMMANDS` for ⌘K and voice. Reconcile background work when its toggle changes. See [portos-add-page](.agents/skills/portos-add-page/SKILL.md).

Slashdo commands in `.claude/commands/do/` read `!read lib/<name>.md` from `lib/slashdo/lib/`. In a staged CoS bundle, resolve from the containing file.

## Module Organization

Find code with `node scripts/lib-catalog.js --area "<page or file>"`, or `<term>` to search helpers before adding one. Follow [portos-add-module](.agents/skills/portos-add-module/SKILL.md) and [storage rules](docs/STORAGE.md). Keep one concern per file and colocate tests. Work on managed apps in their own repositories.

## Sensitive Data & Privacy (developing on a live instance)

Treat branch artifacts and shared logs as public. Keep machine and account identifiers, usernames and home paths, network identifiers, secrets, PII and personal app records out of source, docs, fixtures, commits, reviews and tracker text. Never copy live `data/`, database or screen records into artifacts.

Use fake placeholders and repo-relative paths. Redact logs and keep machine, network and Git identity command output in-session. Scan diffs before committing and rewrite any branch containing live data before pushing. **Never link AI chat sessions.** Cite issues, SHAs or paths.

## Code comments

Comment invariants, safety rationale, external contracts and workarounds. Remove stale or redundant comments and dead code; keep licenses and directives.

## Code Conventions

- **Error handling**: HTTP handlers (`server/lib/http/`) let errors reach the central middleware; no per-handler try/catch. Client code uses the shared boundaries in `client/src/AGENTS.md`. Outside the request lifecycle (PTY/child-process/timer callbacks) wrap hook invocations in try/catch, because an uncaught throw crashes Node.
- **Functional programming**: no classes; hooks in React. Schema validation (`server/lib/schema/`) lives in `lib/*Validation.js`; routing (`client/src/lib/router/`) and icons (`client/src/components/icons/`) are also CI-enforced owned modules.
- **Lint is Biome** (`server/biome.jsonc`, `client/biome.jsonc`); `eslint-disable` does nothing. Suppress an enabled rule with `// biome-ignore lint/<group>/<rule>: <reason>`. To lint single files, run `node ../client/node_modules/@biomejs/biome/bin/biome lint --error-on-warnings <files>` from the workspace that owns them (`server/` or `client/`), since each skips the other's files; it must print `Checked N files` with your file count. Never `npx biome` outside `client/`: only `client/` installs Biome, so elsewhere `npx` fetches an unrelated npm package that exits 0 without linting.
- **Push, don't poll**: the server emits a realtime event (`server/lib/realtime/`) when data changes; own mutations apply their response locally; never refetch on a timer ([exceptions](docs/UX_DESIGN_GUIDE.md#realtime-updates-not-polling); client rules in `client/src/AGENTS.md`).
- **Single-line logging** with emoji prefixes and interpolation, never JSON blobs or arrays. **stderr means "investigate"**: `console.error`/`console.warn` only for something actually wrong; guard refusals, skips and handled degraded states stay on `console.log` with a non-failure marker (`server/test/guards/runtime/logLevelConventions.test.js`).
- **LLM response merging.** Preserve the original for absent or invalid fields. Apply valid empty values as clears. Check types and keep server merges and client `pick` helpers mirrored.
- **Sentinels**: never let absent, failed-to-fetch or invalid collapse into fetched-and-empty or valid; use an explicit sentinel and validate, not `x.length` or `x || fallback`.

## Git Workflow

**Read [portos-ship](.agents/skills/portos-ship/SKILL.md) before pushing, opening, merging, cleaning up or releasing.**

- **Never pass `--delete-branch` to `gh pr merge`** (including fallbacks); it can remove another linked checkout.
- **Never change protections or bypass them without explicit task or app opt-in.** With `autoApprovePR`, `adminMerge` only covers a required-review-only block after CI passes on the pinned head. Only forge-confirmed `MERGED` is delivery.
- **Never discard another checkout, ref, lock or unmerged work**; teardown deletes only this task's named branch and checkout after a confirmed merge.
- Release only within an authorized release workflow (`/do:release`); don't bump `package.json` during development.
- Removing a feature, route, flag, setting or env var is breaking: follow [the removal checklist](docs/FEATURE_REMOVAL.md) and mark the commit and PR title `!` with a `BREAKING CHANGE:` footer.

- **No changelog entries in PRs.** Release notes come from commits.
- Review every diff for needless complexity and duplication. Review-only requests authorize no shipping.
- Make routine design decisions. Use issue labels only from `MANDATORY_DISPATCH_HINT_GUIDANCE` in `server/lib/dispatchLabels.js`.

## Documentation

Read [ETHOS.md](ETHOS.md) before proposing supervision, per-action confirmations or new federation data. See the [docs index](docs/README.md).
