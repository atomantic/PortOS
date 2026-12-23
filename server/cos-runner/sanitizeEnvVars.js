/**
 * Strip execution- and loader-hijacking environment variables from caller-supplied
 * `envVars` before the CoS runner composes `childEnv`, resolves executables, or
 * spawns a child process.
 *
 * Matched case-insensitively so Windows `Path` / `PathExt` and POSIX `PATH` /
 * `LD_PRELOAD` / `DYLD_INSERT_LIBRARIES` / `NODE_OPTIONS` are all neutralized.
 */

const BLOCKED_RUNNER_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'NODE_OPTIONS',
]);

export function sanitizeRunnerEnvVars(envVars) {
  if (!envVars || typeof envVars !== 'object') return {};
  return Object.fromEntries(
    Object.entries(envVars).filter(([key]) => !BLOCKED_RUNNER_ENV_KEYS.has(String(key).toUpperCase())),
  );
}
