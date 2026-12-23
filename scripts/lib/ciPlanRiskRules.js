/** Declare path risks, fixture owners and platform job inputs for the CI planner. */

import { DEPENDENCY_MANIFEST_RE } from './ciPlanDependencies.js';

// A full primary plan selects the Windows native job only when its execution
// inputs are relevant. Dependency verdicts distinguish the workspace Windows
// actually installs; primary-only configuration/schema changes do not need it.
export const FULL_TRIGGER_RULES = [
  // ci.yml defines the windows-server job itself. The other workflows (release,
  // acceptance) never run on windows-latest.
  { re: /^\.github\/workflows\/ci\.yml$/, reason: 'workflow definition changed', windowsRelevant: true },
  // ci.yml's composite actions (setup-server, diff-base, test-memo, …) are part
  // of its job definitions, windows-server included.
  { re: /^\.github\/actions\//, reason: 'workflow definition changed', windowsRelevant: true },
  { re: /^\.github\/workflows\//, reason: 'workflow definition changed', windowsRelevant: false },
  { re: DEPENDENCY_MANIFEST_RE, reason: 'dependency manifest changed', windowsRelevant: 'dependencies' },
  // Every workspace's .npmrc pins ignore-scripts and install behavior; npm reads
  // it on the Windows install too.
  { re: /(?:^|\/)\.npmrc$/, reason: 'npm configuration changed', windowsRelevant: true },
  { re: /^server\/vitest\.config(?:\.db)?\.js$/, reason: 'test runner configuration changed', windowsRelevant: true },
  // Client-only changes get the complete primary plan. If a native input also
  // selects Windows, that job verifies the client configs alongside its server checks.
  { re: /^client\/vitest\.config\.js$/, reason: 'client test runner configuration changed', windowsRelevant: false },
  { re: /^scripts\/vitestCiPool(?:\.test)?\.js$/, reason: 'test runner pool configuration changed', windowsRelevant: true },
  { re: /^server\/vitest\.setup\.js$/, reason: 'server test setup changed', windowsRelevant: true },
  // Client-only: this input does not schedule the Windows job on its own.
  { re: /^client\/src\/test\/setup\.js$/, reason: 'client test setup changed', windowsRelevant: false },
  // Biome configs and their enforced GritQL plugins.
  // The .grit files carry real enforced rules — notably the crypto.randomUUID ban —
  // so a change there is as load-bearing as a change to the config itself. The
  // server and repo-root rules also have fixture coverage in the server suite.
  // The Windows job runs no lint.
  { re: /^(?:biome\.rules\.jsonc|(?:client\/|server\/)?biome\.jsonc|client\/[^/]+\.grit|(?:server\/)?lint-[^/]+\.grit)$/, reason: 'lint configuration changed', windowsRelevant: false },
  // Client-only: the Windows job builds no client bundle. The owned React plugin
  // shapes every client build and test transform, and its refresh runtime is
  // read by path, so no import edge would select the suites that check it.
  { re: /^client\/vite\.(?:config|react|reactRefreshRuntime)\.js$/, reason: 'client build configuration changed', windowsRelevant: false },
  { re: /^server\/index\.js$/, reason: 'server composition root changed', windowsRelevant: true },
  // Widely imported, but pure cross-platform schema logic: no spawn, path or
  // filesystem semantics that pinPlatform() stubs cannot cover on Linux. Only
  // the composer (category registry and gate helpers) is a full trigger; the
  // per-domain version slices under server/lib/schemaVersions/ take the
  // related plan so a routine bump does not run the full matrix (#17460).
  { re: /^server\/lib\/schemaVersions\.js$/, reason: 'shared server contract changed', windowsRelevant: false },
  // Measured hotspot (#9999): a two-file worktreeManager change expanded through
  // import consumers to 57 selectors and a ~941-file local run, yet counted as
  // a "scoped" plan because MAX_TARGETED_TEST_FILES only sees explicit selectors.
  // Own the cost honestly: a full plan, sharded in CI. It also owns cross-platform
  // worktree lifecycle, so Windows escalates (matches WINDOWS_RISK_RULES).
  { re: /^server\/services\/worktree(Manager\.js$|\/)/, reason: 'worktree manager source changed (broad import fanout)', windowsRelevant: true },
  // The scripts that decide what CI runs, run it, and gate the release on it.
  // A bug in any of them can make a scoped plan silently test nothing, so they
  // prove themselves against the complete suite rather than their own scope.
  // The Windows runner executes the diff-base and npm launch code and consumes
  // the planner outputs. Lint, hidden-content scanning and status verification
  // run on Linux only.
  { re: /^scripts\/(?:lib\/(?:githubOutput|ciNpmRunner|ciTestDiagnosticsFormat|ffmpegSuites)|ci-base-sha|run-ci-tests(?:\.(?:launcherIntegration|selection|admission|memoShards|guardBudget|ctcAndTimings|workflow))?)(?:\.test)?\.js$/, reason: 'CI pipeline script changed', windowsRelevant: true },
  // The planner, the modules it is split into and the module graph it walks (#16998).
  { re: /^scripts\/(?:ci-test-plan|lib\/(?:ciPlan[A-Za-z]+|moduleGraph))(?:\.test)?\.js$/, reason: 'CI pipeline script changed', windowsRelevant: true },
  { re: /^scripts\/(?:run-ci-lint|run-actionlint|run-shellcheck|scan-diff-hidden-content|verify-ci-status|release-version-change)(?:\.test)?\.js$/, reason: 'CI pipeline script changed', windowsRelevant: false },
  { re: /^scripts\/(?:lib\/(?:actionlint|shellcheck)|fixtures\/(?:actionlint|shellcheck)\/.+)(?:\.test)?\.(?:js|sh|yml)$/, reason: 'CI pipeline script changed', windowsRelevant: false },
];

// Native Windows coverage is intentionally limited to CLI/TUI execution,
// cmd/PowerShell behavior, process settlement and filesystem/path contracts.
// Platform-neutral application suites stay on the primary server/client jobs.
export const WINDOWS_RISK_RULES = [
  /\.(?:ps1|cmd|bat)$/i,
  /^scripts\/(?:fix-windows-console|watch-ci-tests(?:\.windows)?)(?:\.test)?\.js$/,
  /^(?:update\.sh|scripts\/(?:deferred-update\.mjs|update\.mjs|update-(?:headless-(?:recovery|checkout)|submodules)\.test\.js|lib\/updateHeadlessFixtures\.js))$/,
  /^server\/lib\/(?:bufferedSpawn|detachedSpawn|childProcess|bashResolver|processEnv|platform|spawnCwd|cliProviderRun|grok|execGit|windowsGitProcess|windowsGitSupervisor|windowsAgentProcess|windowsAgentSupervisor|nativeTrash|pathSafety|worktreeOwnership|staticImportGraph)\b/,
  /^server\/lib\/aiToolkit\/internal\/windowsSafeSpawn\.js$/,
  /^server\/lib\/shell(?:Cd|Exit|LivenessProbe|ReadinessProbe)(?:\.test)?\.js$/,
  /^server\/lib\/agentGuard\//,
  /^server\/lib\/gitRepositoryIdentity(?:\.test)?\.js$/,
  /^server\/cos-runner\//,
  // The log socket starts and supervises a real child process (#10030). #23763
  // moved it behind a dynamic import, so its scoped server plan is small (#23982).
  /^server\/sockets\/logs(?:\.test)?\.js$/,
  /^server\/services\/shell\b/,
  /^server\/services\/agentTuiSpawning(?:\/|(?:\.test)?\.js$)/,
  /^server\/services\/tuiPromptRunner(?:\.test)?\.js$/,
  /^server\/services\/releasePreflight(?:\.test)?\.js$/,
];

// Each entry protects the supported native boundary. No import-graph expansion:
// one shared process helper must not pull all its application consumers onto
// Windows. Full, scheduled and release plans retain this same native set.
export const WINDOWS_CONTRACT_TESTS = [
  'scripts/ci-test-diagnostics.test.js',
  'scripts/watch-ci-tests.windows.test.js',
  // Native config imports and direct Node launches, including DB collection without writes.
  'scripts/lib/browserTestProfiles.test.js',
  'scripts/lib/workspaceTests.test.js',
  'scripts/update-headless-recovery.test.js',
  'scripts/update-headless-checkout.test.js',
  'scripts/update-submodules.test.js',
  // Launch, prompt transport, executable discovery and environment/cwd safety.
  'server/cos-runner/allowedCommands.test.js',
  'server/lib/agentGuard/index.test.js',
  'server/lib/bashResolver.test.js',
  'server/lib/bufferedSpawn.test.js',
  'server/lib/cliProviderRun.test.js',
  'server/lib/detachedSpawn.test.js',
  'server/lib/detachedSpawn.win32.test.js',
  'server/lib/processEnv.spawnOptions.test.js',
  'server/lib/processEnv.test.js',
  'server/lib/spawnCwd.test.js',
  // Shell dialects and the two TUI paths, including real ConPTY submission.
  'server/lib/shellCd.test.js',
  'server/lib/shellExit.test.js',
  'server/lib/shellLivenessProbe.test.js',
  'server/lib/shellReadinessProbe.test.js',
  'server/services/shell.windows.test.js',
  'server/services/tuiPromptRunner.test.js',
  // Real native ownership/cancellation and safe filesystem semantics.
  'server/lib/execGit.test.js',
  'server/lib/windowsAgentProcess.test.js',
  'server/services/releasePreflight.test.js',
  'server/lib/windowsGitProcess.test.js',
  'server/lib/windowsGitProcess.protocol.test.js',
  'server/lib/gitRepositoryIdentity.test.js',
  'server/lib/worktreeOwnership.test.js',
  'server/lib/staticImportGraph.test.js',
  'server/lib/nativeTrash.test.js',
  'server/lib/nativeTrash.smoke.test.js',
];

export const DB_RISK_RULES = [
  /^scripts\/rehearsal-scratch-db(?:[./]|$)/i,
  /^scripts\/generate-init-db-sql(?:[./]|$)/i,
  /^scripts\/lib\/migrationFiles(?:[./]|$)/i,
  /^scripts\/lib\/dbImage(?:[./]|$)/i,
  // DB Vitest runner config, suite selector, lock/diagnostics and CI DB-tool setup.
  /^server\/vitest\.config\.db\.js$/i,
  /^scripts\/lib\/dbTestFiles(?:\.test)?\.js$/i,
  /^server\/test\/db(?:RunExclusivity|PhaseDiagnostics)(?:\.test)?\.js$/i,
  /^\.github\/actions\/db-tools\//i,
  /^scripts\/(?:ci-install-db-tools(?:\.sh|\.test\.js)|setup-db(?:\.test)?\.js|db\.sh|lib\/dbPgvector\.sh)$/i,
  /^docker-compose\.yml$/i,
  // A record version changes with the shape the database stores.
  /^server\/lib\/schemaVersions(?:\/|\.js$)/i,
  /^server\/lib\/databaseMaintenanceSchema(?:[./]|$)/i,
  /^server\/services\/backupDatabaseDump(?:[./]|$)/i,
  /^server\/lib\/db(?:\/|\.|$)/i,
  /^server\/scripts\/.*db/i,
  /^server\/services\/(?:.*\/)?[^/]*DB(?:\/|\.|$)/i,
  /^server\/services\/.*\.db\.test\.js$/i,
  /^server\/routes\/catalog(?:Ingest|Ingredients|Media|Scenes|Stories|Types)?\.js$/i,
  /^scripts\/(?:init-db\.sql|migrations\/.*(?:db|postgres|catalog|privacy))/i,
];

// Code that deletes files or rows, whatever its file is called.
export const DELETION_RE = /\b(?:rm|rmdir|unlink)(?:Sync)?\(|\bdelete[A-Z]\w*Files?\(|\b(?:DELETE\s+FROM|TRUNCATE\s|DROP\s+(?:TABLE|COLUMN|SCHEMA|DATABASE))/;

// Sources whose damage a later commit cannot undo on an install that already ran them. A pull request runs every
// test that reaches one of these or matches DELETION_RE; for any other source, `main` does (docs/TESTING_STRATEGY.md).
export const IRREVERSIBLE_RULES = [
  ...DB_RISK_RULES,
  // Stored records: migrations, shipped seeds, backup and restore, the shared file writers and what picks the records to delete.
  /^(?:server\/)?scripts\/(?:(?:db-)?migrations\/|migrate|prune|lib\/migration)/,
  /^data\.reference\//,
  /^server\/(?:lib|routes|services)\/(?:backup|databaseRestore)/,
  /^server\/lib\/(?:atomicWrite|collectionStore|dataRoot|dualCollectionStore|fileUtils|fileWriteQueue)/,
  /^server\/(?:lib|routes|services)\/.*(?:dataManager|Gc\.js$|[pP]urge|[pP]rune|[tT]rash|[tT]ombstone|[cC]leanup|Delete\.js$|Erasure|Retention\.js$|\/re(?:move|set)\.js$)/,
  // The updater: a broken one cannot install its own fix.
  /^(?:update\.(?:sh|ps1)$|scripts\/(?:update|deferred-update|manual-update|ensure-deps))/,
  /^server\/(?:lib|routes|services)\/(?:update|autoUpdate|automaticUpdate|portosSelfUpdate)/,
  // Sign-in, host control, secrets, and the screens between public content, private data and an agent.
  /^(?:lib\/(?:portosAuth|sidecarAuth)|scripts\/reset-password|autofixer\/sandbox)/,
  /^server\/(?:sessionRevocation|(?:lib|routes|services)\/(?:(?:agent|cos|socket)\/)?(?:auth(?!or)|secureAuth|agentApi|agentGuard|cosRunnerAuth|apiAccessPolicy|hostControl))/,
  /^server\/(?:lib|routes|services)\/(?:.*(?:[vV]ault|[cC]redential)|secret|untrusted|managedUntrusted|privateSecuritySandbox|sandboxDelegation|pii|privacy)/,
  // Records and commands that reach another install.
  /^server\/(?:lib|routes|services)\/(?:peer|sharing|dataSync|federat|instances|sync)/,
  /^server\/services\/(?:[^/]+\/)+(?:sync|[^/]*(?:Sync|syncMerge|peerMerge))\.js$/,
  // Posts, messages, approvals and spending in the owner's name.
  /^server\/(?:lib|routes|services)\/(?:message|imessage|telegram|gmailApi|tribeOutreach|publicClaim|issueWatcher|prReviewer|.*(?:[pP]ublish(?!Kit)|Spend))/,
];

export const DOCUMENTATION_RULES = [
  /^\.changelog\//,
  /^docs\//,
  /^(?:README|CHANGELOG|CONTRIBUTING|LICENSE)(?:\.|$)/i,
  /\.(?:md|mdx|png|jpe?g|gif|webp|svg|ico)$/i,
];

// Generated data no code or test reads from this checkout: the repo-root
// `.quality.json` is the numeric snapshot `appQualitySnapshotFile.js` lands
// through its own immediately-merged PR. A PR touching only these skips every
// runner, the always-run guards included — there is nothing for them to check.
// The hidden-content diff scan in the impact job still reads it.
export const GENERATED_DATA_RULES = [
  /^\.quality\.json$/,
];

// Owner of one runtime's `requirements-<name>.txt` source and its compiled lock.
const requirementsOwner = (name, tests) => ({
  re: new RegExp(`^scripts/ml/requirements/requirements-${name}(?:\\.lock)?\\.txt$`),
  dir: 'scripts/ml/requirements',
  fileRe: new RegExp(`^requirements-${name}(?:\\.lock)?\\.txt$`),
  tests,
});

// Text snapshots are executable test inputs, but their extension is deliberately
// outside EXECUTABLE_RE. Keep this mapping explicit rather than treating every
// `.txt` file as a test fixture: an unmapped text artifact must still widen CI.
// `dir` names the directory the test memo (scripts/lib/testMemo.js) hashes for
// an owning test. `fileRe`, when set, keeps only that directory's direct
// children — `scripts/` is past the memo's directory limit, and hashing the
// whole tree would fail the installer suites closed instead of keying the pins.
export const FIXTURE_OWNERS = [
  // The snapshot contract executes this shell verifier against signed fixtures;
  // neither the planner's import graph nor the test memo can see those reads.
  {
    re: /^docker\/supercollider\/(?:verify-snapshot\.sh|debian-inrelease\.sha256)$/,
    dir: 'docker/supercollider',
    fileRe: /^(?:verify-snapshot\.sh|debian-inrelease\.sha256)$/,
    tests: ['server/lib/superColliderSnapshot.test.js'],
  },
  {
    re: /^server\/test\/fixtures\/supercollider-snapshot\/[^/]+\.InRelease$/,
    dir: 'server/test/fixtures/supercollider-snapshot',
    fileRe: /\.InRelease$/,
    tests: ['server/lib/superColliderSnapshot.test.js'],
  },
  {
    re: /^server\/services\/promptSections\/__snapshots__\/reviewLoopMatrix\/[^/]+\.txt$/,
    dir: 'server/services/promptSections/__snapshots__/reviewLoopMatrix',
    tests: ['server/services/promptSections/reviewLifecycleMatrix.test.js'],
  },
  {
    re: /^server\/test\/fixtures\/prompt-surface\/(?:surfaces\.json|prompts\/[^/]+\.txt|tools\/[^/]+\.json)$/,
    dir: 'server/test/fixtures/prompt-surface',
    tests: ['server/test/guards/repo.guard.test.js'],
  },
  {
    re: /^scripts\/ml\/ltx25_cuda_currency\.py$/,
    dir: 'scripts/ml',
    fileRe: /^ltx25_cuda_currency\.py$/,
    tests: ['server/services/videoGen/runtimes.test.js'],
  },
  {
    re: /^scripts\/setup-trellis2-mps\.sh$/,
    dir: 'scripts',
    fileRe: /^setup-trellis2-mps\.sh$/,
    tests: ['scripts/ml/setup-trellis2-mps.test.js', 'server/routes/imageTo3d.test.js'],
  },
  // Requirements whose reader is not covered by the generic entry below. The
  // planner takes the first match, so each lists every suite its files need.
  // pythonLockProfiles.test.js validates the contents of each LOCK_PROFILES lock.
  requirementsOwner('trellis2-mps', ['scripts/ml/setup-trellis2-mps.test.js', 'server/routes/imageTo3d.test.js']),
  requirementsOwner('mkserve-mlx', ['server/services/mkserveRuntimeInstall.test.js']),
  requirementsOwner('demucs', ['server/services/stemSeparation/demucsRuntime.test.js']),
  requirementsOwner('avatarforcing-mps', ['server/services/voice/avatarInstall.test.js']),
  requirementsOwner('sophon-mlx', ['server/services/voice/realtimeInstall.test.js']),
  requirementsOwner('reactor', ['scripts/setup-reactor.test.js', 'server/services/videoGen/reactorRuntime.test.js']),
  requirementsOwner('auk-mlx', [
    'server/lib/pythonLockProfiles.test.js',
    'server/lib/pythonSetup.install.test.js',
    'server/services/voice/aukRuntime.test.js',
  ]),
  requirementsOwner('mtplx-mlx', ['server/lib/pythonLockProfiles.test.js', 'server/services/mtplxServerManager.test.js']),
  requirementsOwner('conversational-gemma-converter', [
    'server/lib/pythonLockProfiles.test.js',
    'server/services/voice/conversationalGemmaSetup.test.js',
  ]),
  requirementsOwner('qwen3-tts-mlx', ['server/lib/pythonLockProfiles.test.js', 'server/services/voice/qwen3TtsInstall.test.js']),
  requirementsOwner('uv-bootstrap', [
    'scripts/setup-image-video.privateUv.test.js',
    'server/lib/privateUv.test.js',
    'server/lib/pythonLockProfiles.test.js',
    'server/lib/pythonSetup.install.test.js',
  ]),
  // Pip pins consumed only by an explicit Install/Repair (`setup-image-video.sh`,
  // and the FLUX.3 and lyric-alignment locks read by flux3Runtime.js and
  // lyricForcedAlign.js). The installer-contract tests exercise those installers.
  {
    re: /^scripts\/ml\/requirements\/requirements-[^/]+\.txt$/,
    dir: 'scripts/ml/requirements',
    fileRe: /^requirements-[^/]+\.txt$/,
    tests: [
      'scripts/setup-image-video.test.js',
      'scripts/setup-image-video.audioRuntimes.test.js',
      'scripts/setup-image-video.imageAndAceStep.test.js',
      'scripts/setup-image-video.privateUv.test.js',
      'scripts/setup-image-video.videoRuntimes.test.js',
      'server/lib/pythonLockProfiles.test.js',
      'server/lib/pythonSetup.install.test.js',
      'server/lib/pythonSetup.test.js',
      'server/services/imageGen/flux3Runtime.test.js',
      'server/services/musicVideo/lyrics/lyricForcedAlign.test.js',
      'server/services/videoGen/runtimes.test.js',
    ],
  },
];

// The bundled slashdo submodule (see AGENTS.md "Slashdo Commands") ships no
// source into the tree the planner scans — `git diff` reports only the gitlink
// pointer at this path, never the files inside it — so it can't be detected the
// way an ordinary source change is. The contract suites below exercise the
// real bundled renderer and only mean anything with the submodule checked out,
// so CI initializes it (see ci.yml) exactly when one of them is set to run.
export const SLASHDO_GITLINK_PATH = 'lib/slashdo';
export const SLASHDO_CONTRACT_TEST_FILES = [
  'server/lib/slashdoLoader.test.js',
  'server/lib/slashdoInvocation.test.js',
  'server/lib/auditCatalog.test.js',
  'server/services/github/githubExternalRepositoryPrompt.test.js',
];
export const SLASHDO_CONTRACT_SOURCE_FILES = [
  'server/lib/slashdoLoader.js',
  'server/lib/slashdoInvocation.js',
];

// The narrow CI jobs below observe a small, enumerable input set, so a pull
// request that touches none of it skips them, and so does a push to `main`
// whose tree diff against the last green push or schedule run touches none of
// it (CI_GATED_BASE_SHA). Schedule, dispatch, workflow_call and version-bump PR
// runs always run every one. A gate takes one of two forms:
// - the head tree's static import closure of the job's entry points, computed
//   per run so it cannot drift from a hand-kept list, plus the non-module
//   inputs named by the job's pattern (linux-containment, supercollider-live,
//   docker-containment-live);
// - an explicit path list alone, when the closure would select the job on most
//   diffs (macos-native; see its note).
// Every pattern names ci.yml so a workflow edit proves the job still runs.
// The files the `linux-containment` job passes to `npm test --prefix server`.
export const LINUX_CONTAINMENT_TESTS = [
  'autofixer/sandbox.verify.test.js',
  'server/lib/codeAnimation/containment.test.js',
  'server/routes/codeAnimationExecution.test.js',
  'server/services/codeAnimation/containedWorker.test.js',
  'scripts/ci-install-containment-tools.test.js',
];
// Keep containment and live-runtime closures scoped to their actual test and
// runtime modules — not shared Vitest harness files (server/vitest.setup.js,
// scripts/vitestTempRootSetup.js) whose transitive edges pull in unrelated
// registries like browserSuites.js and dbTestFiles.js (docs/TESTING_STRATEGY.md).
export const LINUX_CONTAINMENT_ENTRIES = [
  ...LINUX_CONTAINMENT_TESTS,
];
// The job installs server dependencies from these before running anything.
export const LINUX_CONTAINMENT_PATH_RE = /^(?:server\/(?:package(?:-lock)?\.json|\.npmrc)|scripts\/(?:ci-install-containment-tools\.sh|trusted-rebuild(?:s|-stamp)\.js)|\.github\/workflows\/ci\.yml|\.github\/actions\/setup-server\/action\.yml)$/;
// The `supercollider-live` job builds docker/supercollider/ through the setup
// script and runs the opt-in live suite on native amd64 and arm64 runners. The
// setup script and the live test reach the runtime, render service and the
// spawn/kill plumbing through static imports, so the closure — not a literal
// path list — selects the job. The server Vitest config and setup files load
// around the live test; vitestTempRootSetup.js is named by URL, not import.
export const SUPERCOLLIDER_LIVE_ENTRIES = [
  'server/services/superColliderRender.live.test.js',
  'scripts/setup-supercollider.js',
];
// The recipe directory and the dependency manifests the job installs from are
// not modules, so the closure cannot see them.
export const SUPERCOLLIDER_LIVE_PATH_RE = /^(?:docker\/supercollider\/|server\/package(?:-lock)?\.json|server\/\.npmrc$|package(?:-lock)?\.json|scripts\/trusted-rebuild(?:s|-stamp)\.js$|\.github\/workflows\/ci\.yml$|\.github\/actions\/setup-server\/action\.yml$)/;
// The `docker-containment-live` job runs the opt-in live suite of the Docker
// containment profile (#12844) against the runner's native Docker Engine. The
// suite reaches the profile, the executor, the egress proxy and the engine
// resolver through static imports, so the closure selects the job.
export const DOCKER_CONTAINMENT_LIVE_ENTRIES = [
  'server/services/dockerContainment.live.test.js',
];
// The job installs server dependencies from these before running anything.
export const DOCKER_CONTAINMENT_LIVE_PATH_RE = /^(?:server\/(?:package(?:-lock)?\.json|\.npmrc)|scripts\/trusted-rebuild(?:s|-stamp)\.js|\.github\/workflows\/ci\.yml|\.github\/actions\/setup-server\/action\.yml)$/;
// The `macos-native` job runs the macOS launchd-coalition release-agent
// boundary (#14781): suites that skip on every other platform, so the Linux
// and Windows jobs can never prove them. macOS runners are the scarcest hosted
// capacity, so the gate is this explicit path list, not an import closure —
// application import closures reach most of the server.
export const MACOS_NATIVE_TESTS = [
  'server/lib/windowsAgentProcess.darwin.test.js',
];
// The supervision path itself, possible dependency inputs and Vitest harness,
// plus the workflow and setup/cache actions. The planner uses the actual
// dependency verdict to narrow manifest-only changes, not the filename alone.
export const MACOS_NATIVE_PATH_RE = /^(?:server\/lib\/(?:windowsAgentProcess[^/]*\.js|darwinAgentSupervisor\.py)|server\/vitest\.(?:config|setup)\.js|scripts\/vitestTempRootSetup\.js|scripts\/trusted-rebuilds\.js|server\/(?:package(?:-lock)?\.json|\.npmrc)|\.github\/workflows\/ci\.yml|\.github\/actions\/(?:setup-server|vitest-cache)\/action\.yml)$/;
// The `node-minimum` job installs every workspace and runs the runtime gate on
// the oldest supported Node; only these files can change its answer.
export const NODE_MINIMUM_PATH_RE = /^(?:(?:server\/|client\/)?(?:package(?:-lock)?\.json|\.npmrc)|\.nvmrc|scripts\/checkNodeVersion(?:\.test)?\.js|scripts\/lib\/directInvocation\.js|server\/test\/guards\/repo\/node-version-drift\.test\.js|server\/test\/guards\/repo\.guard\.test\.js|\.github\/workflows\/ci\.yml)$/;
