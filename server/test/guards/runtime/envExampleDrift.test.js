/**
 * Repo-wide guard: `.env.example` and the variables the server actually reads
 * must not drift apart (#5706).
 *
 * ## Why this exists
 *
 * `.env.example` is the only discovery surface a fresh install has for "what can
 * I configure". Every one of these variables is read lazily at first use with a
 * silent fallback, so an undocumented one is invisible: the feature just quietly
 * uses its default and nothing ever says otherwise. That made the file rot in
 * both directions before this guard existed —
 *
 *   - FORWARD drift: `signalSync.js` reads `SIGNAL_DIR`, `SIGNAL_CONFIG_PATH` and
 *     `SIGNAL_DB_PATH` in one three-line block, and only the middle one was
 *     documented — so a user relocating a Signal install configured half of it.
 *   - REVERSE drift: `.env.example` still advertised `PORTOS_UI_MAX_MEMORY` long
 *     after #5322 made the Vite ceiling a fixed constant. Setting it did nothing.
 *
 * Both directions are checked below.
 *
 * ## The rule
 *
 * 1. Every `process.env.NAME` read in tracked, non-test server runtime source
 *    appears as a `NAME=` line in `.env.example` — commented out is fine, that is
 *    how the whole file documents an optional override.
 * 2. Every `NAME=` documented in `.env.example` is mentioned somewhere in the
 *    tracked code PortOS actually runs — any language, anywhere in the repo.
 *
 * ## Allowlist
 *
 * `INHERITED_ENV` below is the one escape hatch, and it is a *category* list with
 * a reason per entry rather than a snapshot of today's diff — so it keeps meaning
 * something as the tree grows. An entry belongs there only if a user would never
 * put it in `.env`: the OS provides it, a toolchain (npm, PM2, Hugging Face, XDG)
 * injects it, or it exists purely for the test harness. A new *product* setting
 * is not an allowlist entry; document it in `.env.example` instead. Names are
 * matched without regard to case, and every `GIT_*` name is exempt.
 *
 * ## What this guard CANNOT see
 *
 *   - `process.env['NAME']` / `process.env[dynamicKey]` — only the dotted form is
 *     matched. Write `process.env.NAME` and this guard covers you.
 *   - A destructured read (`const { FOO } = process.env`, or a helper taking an
 *     `env` object, as `interactiveShellResolver.js` does with `PORTOS_SHELL`).
 *     Forward drift on those shapes goes unnoticed; the reverse check still
 *     covers them because it matches the bare name anywhere in the source.
 *   - Anything outside the server RUNTIME tree in the forward direction. Both
 *     `scripts/` and `server/scripts/` are standalone CLIs — CI plumbing
 *     (`CI_SHARD`, `GITHUB_SHA`, …) and one-off dev explorers (`MAZE_SEED`, …)
 *     that document their own env in their file headers and would be noise in a
 *     user-facing example file. They stay a reverse-only surface.
 *   - A reference to a name in prose. The reverse direction matches bare names,
 *     so a variable nothing reads any more still counts as alive while a code
 *     COMMENT mentions it. `.md` files are excluded from that surface for the
 *     same reason, but an in-code comment cannot be told from a real read here.
 *
 * String and comment CONTENT is blanked before the forward scan (`blankLiterals`
 * from `lib/sourceScan.js`), so a `process.env.X` written inside a code sample
 * PortOS *generates* for someone else — `routes/apps/viteTls.js` emits exactly
 * that for a user's vite config — is correctly not treated as a PortOS setting.
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { blankLiterals } from '../../guardSources.js';
import { guardCorpus, readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const ENV_EXAMPLE = join(REPO_ROOT, '.env.example');

/**
 * Names a user never sets in `.env`, with the reason each is exempt. Grouped by
 * category on purpose — see the Allowlist note in the header before adding one.
 */
const INHERITED_ENV = {
  // Provided by the operating system / shell.
  HOME: 'OS-provided home directory',
  PATH: 'OS-provided executable search path',
  PWD: 'OS-provided working directory',
  USER: 'OS-provided account name',
  TZ: 'OS/pm2-provided timezone (ecosystem.config.cjs pins it to UTC)',
  PORTOS_HOST_TIMEZONE: 'Host timezone captured by the PM2 ecosystem before its server TZ override',
  LOCALAPPDATA: 'Windows-provided per-user app data root',
  ProgramData: 'Windows-provided shared application data root',
  ProgramFiles: 'Windows-provided install root',
  SystemDrive: 'Windows-provided system drive letter',
  SystemRoot: 'Windows-provided system directory, passed to native tar without inheriting application credentials',
  DYLD_LIBRARY_PATH: 'macOS dynamic-loader path, passed through to child processes',
  LD_LIBRARY_PATH: 'Linux dynamic-loader path, passed through to child processes',
  XDG_CACHE_HOME: 'XDG base-directory spec, set by the desktop environment',
  XDG_DATA_HOME: 'XDG base-directory spec, set by the desktop environment (home trash location on Linux)',

  // Set by PortOS on a spawned harness, read inside that child, never in `.env`.
  PORTOS_API_TOKEN: 'session token for a spawned agent (server/services/agent/agentApiAuth.js)',
  PORTOS_PERMISSION_AGENT: 'run identity for the permission hook (server/services/cos/cosPermissionRequests.js#issuePermissionChannel)',
  PORTOS_PERMISSION_CHANNEL: 'run secret for the permission hook (server/services/cos/cosPermissionRequests.js#issuePermissionChannel)',
  PORTOS_PERMISSION_URL: 'loopback API address for the permission hook (server/services/cos/cosPermissionRequests.js#issuePermissionChannel)',
  PORTOS_PI_ENDPOINT_API_KEY: 'spawn env for the Pi endpoint extension (server/lib/pi.js#buildPiEndpointEnvVars)',
  PORTOS_PI_ENDPOINT_BASE_URL: 'spawn env for the Pi endpoint extension (server/lib/pi.js#buildPiEndpointEnvVars)',
  PORTOS_PI_ENDPOINT_MODELS: 'spawn env for the Pi endpoint extension (server/lib/pi.js#buildPiEndpointEnvVars)',
  PORTOS_PI_ENDPOINT_NAME: 'spawn env for the Pi endpoint extension (server/lib/pi.js#buildPiEndpointEnvVars)',

  // Injected by a toolchain PortOS runs under.
  NODE_ENV: 'set by the launcher (pm2) and forced to "test" by vitest.config.js',
  npm_config_cache: 'injected by npm when it runs a script',
  npm_lifecycle_event: 'injected by npm when it runs a script',
  PM2_HOME: 'injected by pm2',
  PM2_ID: 'injected by pm2',
  pm_exec_path: 'injected by pm2',
  pm_id: 'injected by pm2',
  USERNAME: 'Windows-provided OS account name used for native PostgreSQL administration',
  BUN_INSTALL: 'set by the Bun installer; PortOS only reads it to find the binary',
  WORLDS_DIR: 'Eidoverse child process launch environment; checked to protect an existing exported save location, not a PortOS .env setting',
  HF_HOME: 'Hugging Face toolchain convention, shared with the Python side',
  HF_HUB_CACHE: 'Hugging Face toolchain convention, shared with the Python side',

  // Test-harness only — setting any of these on a real install is meaningless.
  VITEST: 'set by the vitest runner',
  TMPDIR: 'OS temp-dir convention, pointed at a run-scoped root by vitest.config.js (#9032)',
  TMP: 'OS temp-dir convention, pointed at a run-scoped root by vitest.config.js (#9032)',
  TEMP: 'OS temp-dir convention, pointed at a run-scoped root by vitest.config.js (#9032)',
  PORTOS_TEST_TEMP_ROOT: 'in-process marker so a re-import of vitest.config.js (e.g. vitest.config.test.js) reuses the same run-scoped temp root instead of minting a second one (#9032)',
  NODE_DISABLE_COMPILE_CACHE: 'Node-provided switch, set to "1" by vitest.config.js so no child process (isolated TMPDIR or not) writes Node\'s module compile cache into the run-scoped temp root (#9051)',
  VITEST_FAST: 'opt-in fast-suite selector, CI/local test runs only',
  CI_EXPECT_SLASHDO_SUBMODULE: 'CI flag that turns a skipped slashdo adapter contract into a failure',
  CI_EXPECT_NUMPY_PYTHON: 'CI flag that turns a skipped numpy/Pillow-backed Python suite into a failure',
  TEST_DB_OK: 'test-harness flag for the DB-backed suites',
  PGTESTDATABASE: 'test-harness override naming portos_test',
  PORTOS_REQUIRE_DB: 'CI flag that turns a skipped DB suite into a failure',
  PORTOS_REQUIRE_BROWSER_SUITES: 'CI flag that turns a skipped cross-workspace browser suite into a failure',
  PORTOS_CI_BROWSER_OWNER: 'CI-only test ownership selector; Linux unit shards exclude suites owned by the browser job',
  PORTOS_TEST_PYTHON: 'test-harness interpreter override',
  PORTOS_TEST_FAST_WRITES: 'test-harness switch set by the server Vitest config',
  PORTOS_TEST_QUIET: 'test-harness log silencer',
  PORTOS_CI_TEST_SELECTION: 'CI launcher selection for this Vitest process',
  PORTOS_TEST_MEMO_SERVED_DIR: 'CI launcher scratch directory for per-test memo observations',
  PORTOS_PROFILE_HELD_RECEIPT: 'test-harness timing report for the held-checkout recovery suites (read by their shared fixture)',
  PORTOS_PROFILE_RETIREMENT_FIXTURE: 'test-harness timing report for the held-checkout retirement fixtures (read by their shared fixture)',
};

// Windows spells its variables in either case, and Git sets every `GIT_*` name for the processes it starts.
const INHERITED_NAMES = new Set(Object.keys(INHERITED_ENV).map((name) => name.toUpperCase()));
const isInherited = (name) => name.startsWith('GIT_') || INHERITED_NAMES.has(name.toUpperCase());

/** The names in `reads` that `.env.example` must document and does not. */
const missingFrom = (documented, reads) => reads.filter((name) => !documented.has(name) && !isInherited(name));

/**
 * `git ls-files --stage`, minus gitlinks. `--stage` so the mode is visible:
 * `lib/slashdo` is a submodule, and git lists that gitlink as one path that is a
 * DIRECTORY on disk (mode 160000), which would blow the reader up. Its contents
 * are not tracked in this repo anyway.
 */
const trackedFiles = (pathspecs, includes) => guardCorpus().indexed(pathspecs)
  .filter(({ path, mode }) => mode !== '160000' && includes(path) && guardCorpus().lstat(path) !== null)
  .map(({ path }) => path);

/** Tracked, non-test server RUNTIME modules — the forward-scan surface. */
const serverRuntimeSources = () => trackedFiles(['server'], (f) => (
  /\.(?:js|mjs|cjs)$/.test(f) && !f.includes('.test.') && !f.startsWith('server/scripts/')
));

// Everything a variable can reach the running system through. Deliberately wide
// — a false "this is dead" would block CI over a real setting — but `.md` and
// other prose is left out so a doc mention alone cannot keep a dead key alive.
const CODE_EXT = /\.(?:js|mjs|cjs|ts|tsx|jsx|sh|ps1|bat|cmd|py|rb|swift|yml|yaml|json|toml|sql|html|npmrc)$/;

/**
 * Tracked code PortOS actually runs — the reverse-scan surface. Extensionless
 * files are kept (an executable shim like `server/lib/agentGuard/bin/pm2` is
 * exactly the kind of place a variable is consumed). Two things are not: tests,
 * which exercise the code rather than being it — this very file names
 * `PORTOS_UI_MAX_MEMORY` in its header and would otherwise vouch for the dead
 * key it was written to catch — and `.env.example`, which would document itself.
 */
const runtimeCodeSources = () => trackedFiles([], (f) => (
  f !== '.env.example' && !f.includes('.test.') && (CODE_EXT.test(f) || !f.includes('.'))
));

const ENV_READ = /process\.env\.([A-Za-z_$][A-Za-z0-9_$]*)/g;

/**
 * Every `process.env.NAME` read in one file's source, literals blanked first.
 * Most of the tree never touches `process.env`, and blanking is the expensive
 * step, so skip it entirely for a file with nothing to find — this guard is on
 * the always-run CI list and pays that cost on every PR.
 */
export function envReadsIn(src) {
  if (!src.includes('process.env.')) return [];
  return [...blankLiterals(src).matchAll(ENV_READ)].map((m) => m[1]);
}

// A key line is `NAME=`, optionally commented and optionally behind a platform
// label — `# Windows: PORTOS_SHELL=…` documents PORTOS_SHELL just as well.
const ENV_KEY_LINE = /^[ \t]*(?:#[ \t]*)?(?:[A-Za-z][A-Za-z0-9 ]*:[ \t]*)?([A-Za-z_][A-Za-z0-9_]*)=/gm;

/** Every variable `.env.example` documents, commented or not. */
export function documentedKeys(text) {
  return [...text.matchAll(ENV_KEY_LINE)].map((m) => m[1]);
}

describe('.env.example stays in sync with the environment the server reads (#5706)', () => {
  it('scans a real tree', () => {
    // A broken `git ls-files` (wrong cwd, detached checkout) would otherwise let
    // both directions below pass by comparing two empty sets.
    expect(serverRuntimeSources().length).toBeGreaterThan(500);
    expect(runtimeCodeSources().length).toBeGreaterThan(500);
    expect(documentedKeys(readText(ENV_EXAMPLE)).length).toBeGreaterThan(50);
  });

  it('extracts reads and documented keys from the shapes that matter', () => {
    expect(envReadsIn('const a = process.env.FOO || 1;')).toEqual(['FOO']);
    // Bracket access is a known blind spot — pinned so the limitation in the
    // header stays true rather than quietly becoming wrong.
    expect(envReadsIn("const a = process.env['FOO'];")).toEqual([]);
    // A sample PortOS generates for someone ELSE's config is not a PortOS setting.
    expect(envReadsIn('const line = `const D = process.env.FOO;`;')).toEqual([]);
    expect(envReadsIn('// legacy: process.env.FOO\nconst a = process.env.BAR;')).toEqual(['BAR']);

    expect(documentedKeys('# FOO=bar\n')).toEqual(['FOO']);
    expect(documentedKeys('FOO=bar\n')).toEqual(['FOO']);
    expect(documentedKeys('# Windows: FOO=C:\\bar\n')).toEqual(['FOO']);
    expect(documentedKeys('# Prose about FOO=bar in a sentence\n')).toEqual([]);
  });

  it('exempts inherited names in any case and Git-provided names, not a new setting', () => {
    // `constructor` pins that the lookup never reaches Object.prototype.
    expect(missingFrom(new Set(), ['SYSTEMROOT', 'SystemRoot', 'GIT_DIR', 'EXAMPLE_NEW_SETTING', 'constructor']))
      .toEqual(['EXAMPLE_NEW_SETTING', 'constructor']);
  });

  it('documents every environment variable the server reads', () => {
    const documented = new Set(documentedKeys(readText(ENV_EXAMPLE)));
    const undocumented = new Map();

    for (const file of serverRuntimeSources()) {
      for (const name of missingFrom(documented, envReadsIn(readText(join(REPO_ROOT, file))))) {
        if (!undocumented.has(name)) undocumented.set(name, file);
      }
    }

    // Sorted `NAME (first read here)` lines so a failure says what to add and where.
    expect([...undocumented].sort().map(([n, f]) => `${n} (${f})`)).toEqual([]);
  });

  it('documents nothing the code has stopped reading', () => {
    // Bare-name match, not `process.env.NAME`: a variable can legitimately reach
    // the code destructured, through an `env` object, or via a shell script, and
    // this direction only needs to know that SOMETHING still knows the name.
    // One alternation over the documented names per file — `\b` makes the longer
    // name win, so PORTOS_HOST never counts as a sighting of PORT — and the scan
    // stops as soon as every name has been accounted for.
    const dead = new Set(documentedKeys(readText(ENV_EXAMPLE)));
    const anyName = new RegExp(`\\b(?:${[...dead].join('|')})\\b`, 'g');

    for (const file of runtimeCodeSources()) {
      if (dead.size === 0) break;
      const src = readText(join(REPO_ROOT, file));
      for (const [name] of src.matchAll(anyName)) dead.delete(name);
    }

    expect([...dead].sort()).toEqual([]);
  });
});
