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
