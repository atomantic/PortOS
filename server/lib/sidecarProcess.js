/**
 * Shared Python-sidecar process runner — the STAGE:/RESULT: wire protocol.
 *
 * `runSidecarProcess({bin,args,env,signal,onStage,onProcess})` + `parseSidecarResult(stdout)` — the
 * shared Python-sidecar STAGE:/RESULT: wire-protocol runner (spawn, tail-capped stdout/stderr,
 * per-STAGE-line callback, abort/SIGTERM → `canceled`, non-zero exit → stderr-tail reason). Used by
 * `pipeline/musicGen.js` (all music backends) and `audioMidiTranscription.js` (MuScriptor).
 *
 * Every media sidecar (scripts/ml/generate_musicgen.py, generate_audioldm2.py,
 * generate_acestep.py, transcribe_muscriptor.py, …) speaks the same contract:
 * `STAGE:<name>[:detail]` lines on stderr drive the JS-side phase/progress
 * display, and a final `RESULT:<json>` line on stdout reports what was
 * produced. This module holds the one spawn/stream/close implementation so
 * consumers (pipeline/musicGen.js, audioMidiTranscription.js) can't drift on
 * the protocol.
 *
 * Not a route handler — the spawn-error / close branches run outside the
 * Express lifecycle and must not throw, so they resolve a structured result
 * instead.
 */

import { spawn } from './childProcess.js';
import { killWithEscalation } from './killWithEscalation.js';
import { safeChildProcessOptions } from './processEnv.js';
import { createLineReader } from './streamLines.js';

// Only the trailing RESULT: line is ever consumed, and sidecar runs are
// long-lived (first-run weight downloads, multi-minute inference) — so both
// streams are tail-capped rather than accumulated unbounded. stdout keeps
// enough for a generous RESULT payload; stderr keeps enough for a useful
// failure tail.
const STDOUT_TAIL = 16_000;
const STDERR_TAIL = 4000;

/**
 * Pull the sidecar's final `RESULT:<json>` line out of its stdout. Returns
 * null when no parseable result line is present so the caller can fail with a
 * useful message instead of a malformed success.
 */
export function parseSidecarResult(stdout) {
  const line = (stdout || '').split(/\r?\n/).reverse().find((l) => l.startsWith('RESULT:'));
  if (!line) return null;
  try {
    return JSON.parse(line.slice('RESULT:'.length));
  } catch {
    return null;
  }
}

/**
 * Spawn a sidecar and resolve `{ ok, stdout, canceled?, reason? }`.
 *
 * - `onStage(stage, detail, raw)` fires once per `STAGE:` line on stderr —
 *   the caller decides what to do with it (log, SSE frame, idle-watchdog
 *   reset). `raw` is the full text after the `STAGE:` prefix.
 * - `onProcess(proc | null)` hands the live child to the caller for external
 *   cancel tracking (killWithEscalation); called with null once it exits.
 * - `signal` (optional AbortSignal) sends SIGTERM, escalating to SIGKILL after
 *   the grace period if needed. An already-aborted
 *   signal resolves canceled without spawning (a cancel arriving between the
 *   caller creating the controller and this executor running would otherwise
 *   be silently missed).
 * - A SIGTERM/SIGKILL exit resolves `{ ok: false, canceled: true }`; a
 *   non-zero exit carries the last few stderr lines as `reason`.
 */
export function runSidecarProcess({ bin, args, env, signal, onStage, onProcess }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, canceled: true, reason: 'cancelled (aborted before spawn)', stdout: '' });
      return;
    }
    const proc = spawn(bin, args, safeChildProcessOptions({ env, stdio: ['ignore', 'pipe', 'pipe'] }));
    let stdoutTail = '';
    let stderrTail = '';
    let processError;
    let settled = false;
    let escalationTimer;
    const onAbort = () => {
      escalationTimer = killWithEscalation(proc, { label: 'sidecar process', stillRunning: () => !settled });
    };
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(escalationTimer);
      signal?.removeEventListener('abort', onAbort);
      onProcess?.(null);
      resolve(val);
    };

    const stderrReader = createLineReader((line) => {
      const text = line.trim();
      if (!text.startsWith('STAGE:')) return;
      const raw = text.slice('STAGE:'.length);
      const separator = raw.indexOf(':');
      const stage = separator === -1 ? raw : raw.slice(0, separator);
      const detail = separator === -1 ? null : raw.slice(separator + 1) || null;
      try {
        onStage?.(stage, detail, raw);
      } catch (err) {
        console.error(`❌ Sidecar onStage callback failed: ${err?.message ?? err}`);
      }
    });

    proc.stdout.on('data', (chunk) => {
      stdoutTail = (stdoutTail + chunk.toString()).slice(-STDOUT_TAIL);
    });
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL);
      stderrReader.push(chunk);
    });
    proc.on('error', (err) => {
      if (proc.pid && proc.exitCode == null && proc.signalCode == null) {
        processError = err;
        return;
      }
      finish({ ok: false, reason: `spawn failed: ${err.message}`, stdout: stdoutTail });
    });
    proc.on('close', (code, sig) => {
      // Detach before flushing because a final stage callback can abort synchronously.
      signal?.removeEventListener('abort', onAbort);
      stderrReader.flush();
      if (processError) {
        finish({ ok: false, reason: `sidecar process failed: ${processError.message}`, stdout: stdoutTail });
        return;
      }
      if (sig === 'SIGTERM' || sig === 'SIGKILL') {
        finish({ ok: false, canceled: true, reason: `cancelled (${sig})`, stdout: stdoutTail });
        return;
      }
      if (code !== 0) {
        const tail = stderrTail.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
        finish({ ok: false, reason: tail || `exit ${code}`, stdout: stdoutTail });
        return;
      }
      finish({ ok: true, stdout: stdoutTail });
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    onProcess?.(proc);
  });
}
