/** The path lists of the CI planner: whole-suite triggers, database risks, fixture owners and native test registries. */

export const DEPENDENCY_MANIFEST_RE = /^(?:package|server\/package|client\/package)(?:-lock)?\.json$/;

// Only what changes how code is installed, built, linted or tested makes a pull request run whole suites. An
// application source never does, however many files import it, and neither do the scripts that decide what CI
// runs: a pull request runs their nearest tests and `main` proves them against every suite.
// The first match names the reason.
export const FULL_TRIGGER_RULES = [
  { re: /^\.github\/(?:workflows\/ci\.yml$|actions\/)/, reason: 'workflow definition changed' },
  { re: DEPENDENCY_MANIFEST_RE, reason: 'dependency manifest changed' },
  // Every workspace's .npmrc pins ignore-scripts and install behavior.
  { re: /(?:^|\/)\.npmrc$/, reason: 'npm configuration changed' },
  // Native rebuild allowlist and cache stamp scripts used by workspace setup actions.
  { re: /^scripts\/trusted-rebuild(?:s|-stamp)\.js$/, reason: 'trusted rebuild script changed' },
  { re: /^server\/vitest\.config(?:\.db)?\.js$/, reason: 'test runner configuration changed' },
  { re: /^client\/vitest\.config\.js$/, reason: 'client test runner configuration changed' },
  { re: /^scripts\/vitestCiPool(?:\.test)?\.js$/, reason: 'test runner pool configuration changed' },
  { re: /^server\/vitest\.setup\.js$/, reason: 'server test setup changed' },
  { re: /^client\/src\/test\/setup\.js$/, reason: 'client test setup changed' },
  // Biome configs and their enforced GritQL plugins. The .grit files carry real rules, notably the
  // crypto.randomUUID ban, so a change there is as load-bearing as a change to the config itself.
  { re: /^(?:biome\.rules\.jsonc|(?:client\/|server\/)?biome\.jsonc|client\/[^/]+\.grit|(?:server\/)?lint-[^/]+\.grit|ruff\.toml)$/, reason: 'lint configuration changed' },
  // The owned React plugin shapes every client build and test transform, and its refresh runtime is
  // read by path, so no import edge would select the suites that check it.
  { re: /^client\/vite\.(?:config|react|reactRefreshRuntime)\.js$/, reason: 'client build configuration changed' },
];

// What the Windows job runs, on the schedule and for releases: CLI/TUI execution, cmd/PowerShell behavior,
// process settlement and filesystem/path contracts. Platform-neutral application suites stay on the
// primary server and client jobs, whatever shared process helper they import.
export const WINDOWS_CONTRACT_TESTS = [
  'scripts/ci-test-diagnostics.test.js',
  'scripts/watch-ci-tests.windows.test.js',
  // Native config imports and direct Node launches, including DB collection without writes.
  'scripts/lib/browserTestProfiles.test.js',
  'scripts/lib/workspaceTests.test.js',
  'scripts/update-headless-recovery.test.js',
  'scripts/update-headless-checkout.test.js',
  'scripts/update-headless-revision.test.js',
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
  /^scripts\/lib\/dbImage(?:Parser)?(?:[./]|$)/i,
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

// The suites that build the schema and run each migration on real rows, seconds together. A pull request that
// changes a DB_RISK_RULES path runs them beside the DB tests nearest to it.
export const DB_SCHEMA_TEST_RE = /^server\/(?:lib\/db\/schema|scripts)\/.*\.db\.test\.js$/;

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
// `.txt` file as a test fixture.
// `dir` names the directory the test memo (scripts/lib/testMemo.js) hashes for
// an owning test. `fileRe`, when set, keeps only that directory's direct
// children — `scripts/` is past the memo's directory limit, and hashing the
// whole tree would fail the installer suites closed instead of keying the pins.
export const FIXTURE_OWNERS = [
  // The snapshot contract executes this shell verifier against signed fixtures;
  // no import and no test memo record shows those reads.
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
  // World Builder starter copies, kept as text so no runner or planner takes them for source.
  {
    re: /^server\/services\/worldBuilder\/fixtures\/world-starter-[^/]+\/.+\.txt$/,
    dir: 'server/services/worldBuilder/fixtures',
    tests: ['server/routes/worldBuilder/scene.test.js', 'server/services/film/worldStarter.test.js'],
  },
  {
    re: /^scripts\/fixtures\/world-builder-room\/.+/,
    dir: 'scripts/fixtures/world-builder-room',
    tests: ['scripts/world-builder-room-acceptance.test.js'],
  },
  // Requirements whose reader is not covered by the generic entry below. The
  // planner takes the first match, so each lists every suite its files need.
  // pythonLockProfiles.test.js validates the contents of each LOCK_PROFILES lock.
  requirementsOwner('trellis2-mps', ['scripts/ml/setup-trellis2-mps.test.js', 'server/routes/imageTo3d.test.js']),
  requirementsOwner('mkserve-mlx', ['server/services/mkserveRuntimeInstall.test.js']),
  requirementsOwner('demucs', ['scripts/ml/separate_demucs.test.js', 'server/services/stemSeparation/demucsRuntime.test.js']),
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
  // Optional npm runtime manifests, lockfiles, and SDK templates live under server/runtimes/.
  // No static import reaches them; route PR edits to the lockfile and install-hook security guards
  // while keeping DEPENDENCY_MANIFEST_RE scoped to root/server/client.
  {
    re: /^server\/runtimes\/.+/,
    dir: 'server/runtimes',
    tests: [
      'scripts/trusted-rebuilds.test.js',
      'server/services/messageBridges/bridgeSdk.test.js',
    ],
  },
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

// The bundled slashdo submodule (see AGENTS.md "Per-directory conventions") ships no source into the
// tree the planner scans: `git diff` reports only the gitlink at this path. The contract suites below
// exercise the real bundled renderer, so a changed gitlink selects them, and CI initializes the
// submodule (see ci.yml) exactly when one of them is set to run.
export const SLASHDO_GITLINK_PATH = 'lib/slashdo';
export const SLASHDO_CONTRACT_TEST_FILES = [
  'server/lib/slashdoLoader.test.js',
  'server/lib/slashdoInvocation.test.js',
  'server/lib/auditCatalog.test.js',
  'server/services/github/githubExternalRepositoryPrompt.test.js',
];

// The macOS launchd-coalition release-agent boundary (#14781): suites that skip on every other
// platform, so the Linux and Windows jobs can never prove them. ci.yml's macOS job runs the same list.
export const MACOS_NATIVE_TESTS = [
  'server/lib/windowsAgentProcess.darwin.test.js',
];
