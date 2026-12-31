/**
 * Paths the Biome rule sets cover.
 *
 * client/ is linted from client/biome.jsonc (src/**, public/** .js/.mjs, test/** .js/.jsx,
 * and owned root client/*.js, excluding vendored client/vite.reactRefreshRuntime.js).
 * server/ is linted from server/biome.jsonc. scripts/, lib/ (not the slashdo
 * submodule), autofixer/ and browser/ are linted from the repo-root biome.jsonc.
 * run-ci-lint.js and ci-test-plan.js both import this so the runner and the
 * planner cannot drift. Builtin-free: ci-test-plan.js loads before npm ci,
 * and the pregate fixture copies this file instead of the lint runner, which
 * those tests replace with a stub.
 */

export const CLIENT_LINT_RE = /^client\/(?:(?:src|test)\/.*\.(?:js|jsx)|public\/.*\.m?js|(?!vite\.reactRefreshRuntime\.js$)[^/]+\.js)$/i;
export const CLIENT_LINT_CONFIG_RE = /^(?:client\/(?:biome\.jsonc|[^/]+\.grit)|biome\.rules\.jsonc|lint-[^/]+\.grit)$/i;
export const SERVER_LINT_FILE_RE = /^server\/(?!node_modules\/).*\.[cm]?js$/i;
export const SHARED_LINT_FILE_RE = /^(?:(?:autofixer|scripts)\/(?!node_modules\/).*|lib\/(?!slashdo\/).*|browser\/.*)\.[cm]?js$|^ecosystem\.config\.cjs$/i;
export const SERVER_LINT_CONFIG_RE = /^(?:biome\.rules\.jsonc|(?:server\/)?(?:biome\.jsonc|lint-[^/]+\.grit))$/i;

export const SERVER_LINT_RE = /^(?:(?:server|autofixer)\/(?!node_modules\/).*\.[cm]?js|(?:scripts\/(?!node_modules\/)|lib\/(?!slashdo\/)|browser\/).*\.[cm]?js|ecosystem\.config\.cjs|biome\.rules\.jsonc|(?:server\/)?(?:biome\.jsonc|lint-[^/]+\.grit))$/i;

export const RUNTIME_LINT_FIXTURE = 'scripts/fixtures/biome/runtime-lint.mjs';
export const UI_COPY_CHECK = 'scripts/check-ui-copy.js';
export const UI_COPY_GLOSSARY = 'server/lib/ui/copyGlossary.js';
export const UI_COPY_TRIGGER_FILES = [UI_COPY_CHECK, UI_COPY_GLOSSARY];

const CLIENT_UI_COPY_FILE_RE = /^client\/src\/.*\.jsx?$/i;
export const CLIENT_TEST_FILE_RE = /\.test\.jsx?$/i;
const CLIENT_TEST_HELPER_RE = /^client\/src\/test\//i;

/** Narrow a repo-wide changed-file list to client JS/JSX files checked for banned UI copy. */
export function selectUiCopyFiles(repoFiles) {
  return repoFiles
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => (
      CLIENT_UI_COPY_FILE_RE.test(file)
      && !CLIENT_TEST_FILE_RE.test(file)
      && !CLIENT_TEST_HELPER_RE.test(file)
    ));
}

/** True when `repoFiles` includes any target checked by `scripts/run-ci-lint.js`. */
export function hasJsLintTarget(repoFiles) {
  return repoFiles.some((path) => (
    CLIENT_LINT_RE.test(path)
    || CLIENT_LINT_CONFIG_RE.test(path)
    || SERVER_LINT_FILE_RE.test(path)
    || SHARED_LINT_FILE_RE.test(path)
    || SERVER_LINT_CONFIG_RE.test(path)
    || path === RUNTIME_LINT_FIXTURE
    || UI_COPY_TRIGGER_FILES.includes(path)
  )) || selectUiCopyFiles(repoFiles).length > 0;
}

/** Does the plan lint any Biome, runtime fixture, or UI copy target? A full plan lints them all. */
export function jsLintSelected(plan) {
  return plan.lint.mode === 'full'
    || (plan.lint.mode === 'files' && hasJsLintTarget(plan.lint.files));
}
