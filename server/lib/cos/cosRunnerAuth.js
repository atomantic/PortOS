/**
 * Shared bearer token provisioning for `portos-server` ↔ `portos-cos`.
 *
 * The CoS runner is a separate PM2 process that outlives `portos-server`
 * restarts, so both processes share a durable 32-byte hex secret stored in a
 * mode-0600 file under `data/cos/.runner-auth-token` (or injected via
 * `PORTOS_COS_RUNNER_TOKEN` for explicit overrides).
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { DATA_ROOT_ENV, resolveInstallRoot } from '../dataRoot.js';
import { PATHS } from '../paths.js';
import { isVitestRunner } from '../runtimeEnv.js';

export const COS_RUNNER_TOKEN_ENV = 'PORTOS_COS_RUNNER_TOKEN';
export const COS_RUNNER_TOKEN_RELATIVE_PATH = join('cos', '.runner-auth-token');
export const RUNNER_TOKEN_BYTES = 32;

// Under Vitest, suites that do not redirect `data/` must never write into the
// checkout's live `data/` tree (`testDataIsolation.js`). Keep a per-worker
// ephemeral secret in memory so in-process runner + client tests share a real
// 32-byte token without touching disk.
let vitestEphemeralToken = null;

function isProtectedCheckoutDataPath(targetPath) {
  const checkoutDataDir = resolve(PATHS.root, 'data');
  const resolvedTarget = resolve(targetPath);
  return resolvedTarget === checkoutDataDir || resolvedTarget.startsWith(`${checkoutDataDir}${sep}`);
}

export function resolveCosRunnerTokenPath({ dataDir, env = process.env } = {}) {
  if (typeof dataDir === 'string' && dataDir.trim()) {
    return join(resolve(dataDir.trim()), COS_RUNNER_TOKEN_RELATIVE_PATH);
  }
  const explicitRoot = env !== process.env ? env?.[DATA_ROOT_ENV] : null;
  if (typeof explicitRoot === 'string' && explicitRoot.trim()) {
    return join(resolve(explicitRoot.trim()), 'data', COS_RUNNER_TOKEN_RELATIVE_PATH);
  }
  const installRoot = resolveInstallRoot(PATHS.root);
  if (installRoot !== PATHS.root) {
    return join(installRoot, 'data', COS_RUNNER_TOKEN_RELATIVE_PATH);
  }
  return join(PATHS.data, COS_RUNNER_TOKEN_RELATIVE_PATH);
}

function readTokenFile(tokenPath) {
  try {
    const raw = readFileSync(tokenPath, 'utf8').trim();
    return raw.length > 0 ? raw : null;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function tightenPermissions(tokenPath) {
  if (process.platform === 'win32') return;
  try {
    if ((statSync(tokenPath).mode & 0o777) !== 0o600) {
      chmodSync(tokenPath, 0o600);
    }
  } catch {
    // Best-effort on filesystems that reject chmod (e.g. certain mounts).
  }
}

function writeTokenAtomicallyExclusive(tokenPath, token) {
  mkdirSync(dirname(tokenPath), { recursive: true });
  const payload = `${token}\n`;
  const tmpPath = `${tokenPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmpPath, payload, { mode: 0o600, flag: 'wx' });
  tightenPermissions(tmpPath);
  try {
    linkSync(tmpPath, tokenPath);
    return true;
  } catch (err) {
    if (err?.code === 'EEXIST') return false;
    if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOSYS') {
      try {
        writeFileSync(tokenPath, payload, { mode: 0o600, flag: 'wx' });
        tightenPermissions(tokenPath);
        return true;
      } catch (fallbackErr) {
        if (fallbackErr?.code === 'EEXIST') return false;
        throw fallbackErr;
      }
    }
    throw err;
  } finally {
    try { unlinkSync(tmpPath); } catch { /* already removed */ }
  }
}

/**
 * Read the shared runner bearer token without creating one on disk.
 * Returns `null` if neither the environment override nor a stored token exists.
 */
export function readCosRunnerAuthToken({ dataDir, env = process.env } = {}) {
  const fromEnv = typeof env?.[COS_RUNNER_TOKEN_ENV] === 'string' ? env[COS_RUNNER_TOKEN_ENV].trim() : '';
  if (fromEnv) return fromEnv;

  const tokenPath = resolveCosRunnerTokenPath({ dataDir, env });
  if (isVitestRunner() && isProtectedCheckoutDataPath(tokenPath)) {
    return vitestEphemeralToken;
  }
  return readTokenFile(tokenPath);
}

/**
 * Read or race-safely provision the shared 32-byte hex bearer token.
 * Concurrent boots of `portos-server` and `portos-cos` converge on the same
 * secret via atomic exclusive file publication.
 */
export function ensureCosRunnerAuthToken({ dataDir, env = process.env } = {}) {
  const fromEnv = typeof env?.[COS_RUNNER_TOKEN_ENV] === 'string' ? env[COS_RUNNER_TOKEN_ENV].trim() : '';
  if (fromEnv) return fromEnv;

  const tokenPath = resolveCosRunnerTokenPath({ dataDir, env });
  if (isVitestRunner() && isProtectedCheckoutDataPath(tokenPath)) {
    vitestEphemeralToken ??= randomBytes(RUNNER_TOKEN_BYTES).toString('hex');
    return vitestEphemeralToken;
  }

  const existing = readTokenFile(tokenPath);
  if (existing) {
    tightenPermissions(tokenPath);
    return existing;
  }

  const generated = randomBytes(RUNNER_TOKEN_BYTES).toString('hex');
  if (writeTokenAtomicallyExclusive(tokenPath, generated)) {
    return generated;
  }
  const winner = readTokenFile(tokenPath);
  if (!winner) {
    throw new Error(`CoS runner auth token file at ${tokenPath} was created concurrently but could not be read`);
  }
  tightenPermissions(tokenPath);
  return winner;
}

/**
 * Merge `Authorization: Bearer <token>` into fetch/http headers.
 */
export function withCosRunnerAuthHeaders(headers, options = {}) {
  const token = ensureCosRunnerAuthToken(options);
  if (headers instanceof Headers) {
    const merged = new Headers(headers);
    if (token) merged.set('Authorization', `Bearer ${token}`);
    return merged;
  }
  return {
    ...(headers || {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}
