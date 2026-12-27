/**
 * Shared SSE job runner for yt-dlp audio importers (track YouTube import #1945,
 * round reference-audio import #2120).
 *
 * Owns the tracked job map, SSE attachment, cancellation with escalation and
 * cancel-before-spawn process guard, optional per-job egress proxy confinement,
 * URL-scrubbed error logging, temp cleanup, and delayed job eviction. Callers
 * supply only their domain hooks: URL/precondition validation, resource caps,
 * start log formatting, and post-download landing.
 */

import { randomUUID } from 'node:crypto';
import { CANCEL_ALREADY_TERMINAL } from '../lib/cancelResponse.js';
import { shortId } from '../lib/fileUtils.js';
import { startPublicEgressProxy } from '../lib/egress/publicEgressProxy.js';
import { scrubUrlsForLog } from '../lib/egress/logSafeUrl.js';
import { broadcastSse, attachSseClient as attachSse, closeJobAfterDelay } from '../lib/sseUtils.js';
import { killWithEscalation } from '../lib/killWithEscalation.js';
import { trackedRenderMap } from './renderActivity.js';
import { resolveYtDlpBinaries, downloadAudioToTempMp3, cleanupYtDlpTemp } from './ytdlpAudioImport.js';

/**
 * Create a self-contained SSE audio import runner backed by `ytdlpAudioImport`.
 *
 * @param {object}   config
 * @param {string}   config.renderKind      Key passed to `trackedRenderMap`.
 * @param {string}   config.renderNoun      Human noun passed to `trackedRenderMap`.
 * @param {string}   config.logName         Prefix for cancel/failure log lines.
 * @param {string}   config.killLabel       Label passed to `killWithEscalation`.
 * @param {string}   config.tempPrefixBase  Prefix before `-${jobId}` for temp files.
 * @param {number}   config.maxBytes        `--max-filesize` cap.
 * @param {number}   config.maxDurationSec  `--match-filters duration<=` cap.
 * @param {boolean}  [config.useEgressProxy=false] Confine yt-dlp/ffmpeg to a per-job public egress proxy.
 * @param {function} config.validateStart   async (url, options) => void — runs before binary discovery.
 * @param {function} config.formatStartLog  (url, jobId, options) => string
 * @param {function} config.onLand          async ({ result, jobId, url, options }) => object (complete frame fields)
 */
export function createAudioImportJobRunner({
  renderKind,
  renderNoun,
  logName,
  killLabel,
  tempPrefixBase,
  maxBytes,
  maxDurationSec,
  useEgressProxy = false,
  validateStart,
  formatStartLog,
  onLand,
}) {
  // jobId -> { id, status, clients, lastPayload, process, canceled }
  const importJobs = trackedRenderMap(renderKind, { noun: renderNoun });

  const attachSseClient = (jobId, res) => attachSse(importJobs, jobId, res);

  const killImportProcess = (job, proc) => {
    killWithEscalation(proc, { label: killLabel, stillRunning: () => job.process === proc });
  };

  /**
   * Cancel an in-flight import. A retained finished or canceled job reports a conflict.
   *
   * `job.process` is transient — it is null while the job is awaiting setup and
   * again during post-processing (runYtDlp clears it on exit) — so cancellation
   * is recorded as a `job.canceled` flag the kickoff re-checks at each phase
   * boundary, and the child is only signalled when one is actually running.
   */
  function cancel(jobId) {
    const job = importJobs.get(jobId);
    // The job lingers in the map after it ends (closeJobAfterDelay evicts it on
    // a timer), so inspect both the terminal status and the cancellation flag.
    if (!job) return false;
    if (job.canceled || job.status !== 'running') return CANCEL_ALREADY_TERMINAL;
    job.canceled = true;
    const proc = job.process;
    if (proc) killImportProcess(job, proc);
    return true;
  }

  async function start(url, options = {}) {
    await validateStart(url, options);
    const { ytDlp, ffmpeg } = await resolveYtDlpBinaries();

    const jobId = randomUUID();
    const tempPrefix = `${tempPrefixBase}-${jobId}`;
    const job = { id: jobId, status: 'running', clients: [], process: null, canceled: false };
    importJobs.set(jobId, job);
    console.log(formatStartLog(url, jobId, options));

    (async () => {
      // Cancel can land in three windows: before the spawn, while yt-dlp runs
      // (the core reports `canceled`), or during post-processing after the child
      // has exited. Only the middle one is the core's to detect — `job.process`
      // is null in the other two, so the flag is what carries them. The guard is
      // re-run at each phase boundary rather than only after the download, so
      // adding an await ahead of the spawn can't silently reopen window one.
      const abortIfCanceled = async (canceled = job.canceled) => {
        if (!canceled) return false;
        console.log(`🛑 ${logName} ${shortId(jobId)} cancelled`);
        broadcastSse(job, { type: 'canceled' });
        await cleanupYtDlpTemp(tempPrefix);
        return true;
      };

      let egressProxy = null;
      try {
        if (await abortIfCanceled()) return;
        if (useEgressProxy) {
          egressProxy = await startPublicEgressProxy();
          if (await abortIfCanceled()) return;
        }

        const result = await downloadAudioToTempMp3({
          url,
          ytDlp,
          ffmpeg,
          tempPrefix,
          ...(egressProxy ? { egressProxyUrl: egressProxy.url } : {}),
          maxBytes,
          maxDurationSec,
          onProgress: (p) => broadcastSse(job, { type: 'progress', ...p }),
          registerProcess: (proc) => {
            job.process = proc;
            // Guard cancel-before-spawn races: if cancel landed before yt-dlp
            // registered its child, kill the process immediately on arrival.
            if (proc && job.canceled) killImportProcess(job, proc);
          },
        });
        if (egressProxy) {
          await egressProxy.close();
          egressProxy = null;
        }

        // The core reports `canceled` only for a kill we issued, so the two
        // signals normally agree — check both so an externally-killed child
        // still ends as a cancel rather than a failure.
        if (await abortIfCanceled(job.canceled || result.outcome === 'canceled')) return;
        if (result.outcome === 'failed') {
          throw new Error(result.reason);
        }

        broadcastSse(job, { type: 'progress', percent: 100, stage: 'importing' });
        const completePayload = await onLand({ result, jobId, url, options });
        broadcastSse(job, { type: 'complete', ...completePayload });
      } catch (err) {
        // yt-dlp's failure output often echoes the source URL.
        console.error(`❌ Audio import: ${logName} ${shortId(jobId)} failed: ${scrubUrlsForLog(err?.message || err)}`);
        broadcastSse(job, { type: 'error', error: err?.message || String(err) });
        // The core cleans temp on canceled/failed; this catch covers a throw from
        // the post-complete landing, whose produced outPath the core handed off
        // and no longer owns.
        await cleanupYtDlpTemp(tempPrefix);
      } finally {
        await egressProxy?.close();
        job.status = 'done';
        closeJobAfterDelay(importJobs, jobId);
      }
    })();

    return { jobId };
  }

  return { importJobs, attachSseClient, cancel, start };
}
