/**
 * Run one command to completion, streaming its stdout/stderr lines to a hook.
 *
 * `services/localLlm.js` package-manager installs, `services/localRuntimeSetup.js` daemon setup, that forward each line to an SSE frame).
 *
 * A non-zero exit carries the TAIL of what the tool said (`brew upgrade ollama` exiting 1 with "Error: ollama not installed" must surface that, not "exited with code 1"). Never rejects: every failure resolves `{ success: false, error }`,
 * since these run outside the Express lifecycle (a child-process callback has no `next(err)`), and the `onLine` hook is guarded for the same reason. `bufferedSpawn.js` is the sibling for whole-output-at-the-end; use this one when live output IS the progress.
 */

import { spawn } from './childProcess.js';
import { safeChildProcessEnv, safeChildProcessOptions, withoutServerSecretsEnv } from './processEnv.js';
import { createLineReader, createOutputTail } from './streamLines.js';
import { basename } from 'node:path';
import { killProcessTree, terminateWithEscalation } from './bufferedSpawn.js';
import { trackDetachedGroup } from './credentialBootstrap.js';

/** How often `isCancelled` is asked: a second is under human perception for "I closed it and it stopped" and costs nothing against a command running minutes or hours. */
const CANCEL_POLL_MS = 1_000;

/** Past the SIGKILL escalation, how long a cancelled group may take to disappear before the caller is released anyway. */
const GROUP_EXIT_SLACK_MS = 1_000;
const GROUP_EXIT_POLL_MS = 50;

/** Resolve true once no process remains in the group (`kill(-pid, 0)` reports ESRCH), or false at the deadline. */
function waitForGroupExit(pid, deadlineMs) {
  const until = Date.now() + deadlineMs;
  return new Promise((resolve) => {
    const poll = () => {
      try {
        process.kill(-pid, 0);
      } catch (err) {
        if (err.code === 'ESRCH') return resolve(true);
      }
      if (Date.now() >= until) return resolve(false);
      setTimeout(poll, GROUP_EXIT_POLL_MS);
    };
    poll();
  });
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {(line: string) => void} [onLine] - called once per non-empty line
 * @param {{timeoutMs?: number, cwd?: string, env?: object, spawnImpl?: Function, splitRe?: RegExp, isCancelled?: () => boolean, signal?: AbortSignal, processGroup?: boolean, inheritEnv?: boolean, waitForCloseOnTimeout?: boolean, abortGraceMs?: number}} [options]
  *   `timeoutMs: 0` (default) means no timeout. `splitRe` goes to the line readers (pass `/[\r\n]+/` for a progress bar redrawing one line with a bare `\r`, else a multi-GB download goes silent). `isCancelled` is polled while running (see CANCEL_POLL_MS).
  *   The default base environment excludes server-held secrets, but `docker compose` substitutes `${VAR}` refs from ITS caller's env before the project's `.env`, so a compose target reusing a name PortOS sets (`PORT`, see `services/vllmQwenManager.js#startVllmQwenProject`)
  *   is silently remapped: audit a new target's variable names against `lib/ports.js`. `processGroup` spawns detached and signals the whole group on timeout/cancel, for a credential-bootstrap WRAPPER supervising the real harness (pass `needsProcessGroup(wrapped)`; a per-pid SIGKILL would leave it running, #7496); off by default.
 *   `inheritEnv: false` uses exactly the caller's projected environment. A caller holding a resource claim can set
 *   `waitForCloseOnTimeout` to wait for child settlement and receive a typed timeout verdict.
 *   `abortGraceMs` stops an aborted child with SIGTERM and escalates to SIGKILL after that grace (Git removes its lock files on SIGTERM); 0 (default) sends SIGKILL at once.
 *   With `processGroup`, the cancelled result waits until the whole group has exited.
 * @returns {Promise<{success: boolean, error?: string, timedOut?: boolean, code?: number|null, signal?: string|null, errno?: string}>}
 *   A failed exit carries its `code` and `signal`, a spawn error its `errno` (`ENOENT`), for callers that log bounded diagnostics instead of tool output.
 */
export function runStreamingCommand(cmd, args, onLine, { timeoutMs = 0, cwd, env, spawnImpl = spawn, splitRe, isCancelled, signal, processGroup = false, inheritEnv = true, waitForCloseOnTimeout = false, abortGraceMs = 0 } = {}) {
  if (signal?.aborted) return Promise.resolve({ success: false, error: 'cancelled' });
  return new Promise((resolve) => {
    const child = spawnImpl(cmd, args, safeChildProcessOptions({
      env: inheritEnv ? (env ? safeChildProcessEnv(env) : withoutServerSecretsEnv()) : (env ?? {}),
      ...(cwd ? { cwd } : {}),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: processGroup,
    }));
    // Remember the detached group so the graceful-shutdown sweep can reach it: detaching moved the child out of the server's process group, so a group signal at shutdown would orphan it (#7496).
    trackDetachedGroup(child, processGroup);

    let settled = false;
    // Recent output, so a non-zero exit reports what the tool said.
    const tail = createOutputTail();

    const safeLine = (line) => {
      if (settled || !line) return;
      tail.remember(line);
      if (typeof onLine !== 'function') return;
      try { onLine(line); } catch (err) { console.error(`⚠️ streaming output hook failed: ${err.message}`); }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (cancelTimer) clearInterval(cancelTimer);
      signal?.removeEventListener('abort', abort);
      resolve(result);
    };

    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        killProcessTree(child, 'SIGKILL', { processGroup });
        if (!waitForCloseOnTimeout) finish({ success: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
      }, timeoutMs)
      : null;

    // A command running hours (a model-weights download) outlives its request and a caller holding a lock holds it that long; polling lets a closed stream STOP the child (`timeoutMs` only bounds the worst case).
    // Outside the Express lifecycle a throwing `isCancelled` would crash the process (the AGENTS.md try/catch exception); an unaskable predicate means "not cancelled" and the timeout still bounds the run.
    const cancelTimer = typeof isCancelled === 'function'
      ? setInterval(() => {
        let cancelled = false;
        try { cancelled = isCancelled(); } catch (err) { console.error(`⚠️ cancellation check failed for ${cmd}: ${err.message}`); }
        if (!cancelled) return;
        killProcessTree(child, 'SIGKILL', { processGroup });
        finish({ success: false, error: 'cancelled' });
      }, CANCEL_POLL_MS)
      : null;
    // Keep the caller's operation reserved until the cancelled process closes.
    let escalating = false;
    let cancelEscalation = null;
    const abort = () => {
      if (abortGraceMs <= 0) return killProcessTree(child, 'SIGKILL', { processGroup });
      if (escalating) return;
      escalating = true;
      // Not cancelled on close: a group can outlive its leader. It is cancelled once the group is gone, so the
      // SIGKILL can never reach a reused group id.
      cancelEscalation = terminateWithEscalation(child, { graceMs: abortGraceMs, label: basename(String(cmd)), processGroup });
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    // ONE reader per stream, never a shared buffer: chunks arrive on arbitrary byte boundaries, so a shared carry splices a half-written stdout line onto the next stderr chunk (`npm install`'s `added 42 ` plus a mid-line warning yields one corrupt line and loses both). `streamLines.js` carries the rule.
    const readerOptions = splitRe ? { splitRe } : undefined;
    const stdoutReader = createLineReader((line) => safeLine(line.trim()), readerOptions);
    const stderrReader = createLineReader((line) => safeLine(line.trim()), readerOptions);

    child.stdout?.on('data', stdoutReader.push);
    child.stderr?.on('data', stderrReader.push);
    child.on('error', (err) => finish({ success: false, error: err.message, errno: err.code }));
    // 'close' rather than 'exit': 'exit' can fire with stdio still buffered, dropping the lines the failure message needs.
    child.on('close', (code, exitSignal = null) => {
      stdoutReader.flush();
      stderrReader.flush();
      if (signal?.aborted) {
        // A graceful stop keeps the caller reserved until the whole group is gone: a descendant that closed its
        // stdio can outlive the leader through the SIGTERM grace, until the escalation's SIGKILL.
        if (!escalating || !processGroup || !child.pid || process.platform === 'win32') return finish({ success: false, error: 'cancelled' });
        return waitForGroupExit(child.pid, abortGraceMs + GROUP_EXIT_SLACK_MS).then((gone) => {
          if (gone) cancelEscalation?.();
          finish({ success: false, error: 'cancelled' });
        });
      }
      if (timedOut) return finish({ success: false, timedOut: true, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
      if (code === 0) return finish({ success: true });
      const detail = tail.text();
      finish({ success: false, code, signal: exitSignal, error: detail ? `exit ${code}: ${detail}` : `exited with code ${code}` });
    });
  });
}
