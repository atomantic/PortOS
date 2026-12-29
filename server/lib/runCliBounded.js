/** Run short-lived CLIs with bounded output and timeout escalation. */

import { withoutServerSecretsEnv } from './serverSecretEnv.js';
import { spawn } from './childProcess.js';
import { killWithEscalation } from './killWithEscalation.js';
import { withSpawnCwdEnv } from './spawnCwd.js';

const DEFAULT_CLI_TIMEOUT_MS = 15_000;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const STDOUT_LIMIT_ERROR = 'stdout exceeded the CLI output limit';

/**
 * Keep a bounded stdout prefix for diagnostics and the most recent stderr bytes.
 * The caller must reject a truncated stdout before consuming structured output.
 */
export function captureCliOutput(child) {
  let stdout = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stdoutTruncated = false;
  let stderr = Buffer.alloc(0);
  child.stdout?.on('data', (data) => {
    if (stdoutTruncated) return;
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const bytesToCopy = Math.min(MAX_STDOUT_BYTES - stdoutBytes, chunk.length);
    stdoutTruncated = bytesToCopy < chunk.length;
    if (stdoutBytes + bytesToCopy > stdout.length) {
      const capacity = Math.max(4096, stdout.length * 2, stdoutBytes + bytesToCopy);
      const larger = Buffer.allocUnsafe(Math.min(MAX_STDOUT_BYTES, capacity));
      stdout.copy(larger, 0, 0, stdoutBytes);
      stdout = larger;
    }
    chunk.copy(stdout, stdoutBytes, 0, bytesToCopy);
    stdoutBytes += bytesToCopy;
  });
  child.stderr?.on('data', (data) => {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const retained = stderr.subarray(Math.max(0, stderr.length + chunk.length - MAX_STDERR_BYTES));
    stderr = Buffer.concat([retained, chunk.subarray(-MAX_STDERR_BYTES)]);
  });
  return () => ({
    stdout: stdout.toString('utf8', 0, stdoutBytes),
    stderr: stderr.toString(),
    stdoutTruncated,
  });
}

/**
 * Resolve { code, stdout, stderr }. A spawn error, cancellation, timeout or
 * successful exit with truncated stdout yields code -1. Timeout settles at the
 * deadline while the child gets a short SIGTERM grace period.
 * Spawn options pass through with PWD pinned to cwd (#3193).
 */
export function runCliBounded(cmd, args, { timeoutMs = DEFAULT_CLI_TIMEOUT_MS, signal, ...options } = {}) {
  const aborted = { code: -1, stdout: '', stderr: 'timed out' };
  if (signal?.aborted) return Promise.resolve(aborted);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        shell: false,
        ...options,
        env: withSpawnCwdEnv(options.env ?? withoutServerSecretsEnv(), options.cwd),
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    const readOutput = captureCliOutput(child);
    let settled = false;
    let escalation;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(result);
    };
    const finish = (code, fallback = '') => {
      if (settled) return;
      const { stdout, stderr, stdoutTruncated } = readOutput();
      if (code === 0 && stdoutTruncated) return done({ code: -1, stdout, stderr: STDOUT_LIMIT_ERROR });
      done({ code, stdout, stderr: stderr || fallback });
    };
    const abort = () => {
      done(aborted);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    child.on('error', err => finish(-1, err.message));
    child.on('close', code => {
      clearTimeout(escalation);
      finish(code);
    });
    const timer = setTimeout(() => {
      finish(-1, 'timed out');
      try {
        escalation = killWithEscalation(child, { label: 'CLI process', stillRunning: () => true, delayMs: 1_000 });
      } catch { /* already gone */ }
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
