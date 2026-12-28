/**
 * Run a fal.ai derived-video job from private input staging through download, publication, and cleanup.
 *
 * The accepted request is saved with the queue job (`markSubmitted`), so a restart or a Retry
 * (`params.remoteRequest`) collects that render: nothing is uploaded or submitted again.
 */

import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { stripMediaContainerMetadata } from '../../lib/ffmpeg.js';
import { CHECK_AGAIN, withAccountHint } from '../../lib/provider/remoteMediaJobPoll.js';
import { isResultGone } from '../../lib/provider/remoteResultRead.js';
import {
  awaitFalCompletion, cancelFalRequest, createFalRequestEntry,
  hostFalDataUri, readCompletedFalResult, resolveFalApiKey, submitFalRequest,
} from '../falQueue.js';
import { autoDeleteHostedCopy } from '../hostedRenderRemoteDelete.js';
import { getSettings } from '../settings.js';
import { videoGenEvents } from './events.js';
import { getHistoryItem } from './history.js';
import { publishDerivedVideo, removeOwnedUpscaleFile } from './upscaleJobHelpers.js';

const FAL_RENDER_TIMEOUT_MS = 15 * 60 * 1000;
const FAL_QUEUE_TIMEOUT_MS = 30 * 60 * 1000;
const FAL_DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000;

export function createFalDerivedVideoJob({ tempPrefix, missingKeyMessage, publication, stagedFile }, work) {
  return async ({ jobId, params, signal, emitProgress, markSubmitted, beginPublication }) => {
    const stagedPath = stagedFile?.(params);
    const entry = createFalRequestEntry(null, signal);
    // The request an earlier process or run had accepted, as the queue saved it.
    const saved = params.remoteRequest;
    const continuing = Boolean(saved);
    if (continuing) Object.assign(entry, saved.request, { canCheckAgain: true });
    const outputId = saved?.meta.outputId ?? randomUUID();
    const cancelRemote = () => { void cancelFalRequest(entry); };
    signal.addEventListener('abort', cancelRemote, { once: true });
    // No render time for a continued request: the time PortOS was down would spoil the estimates made from it.
    const renderStartedAtMs = continuing ? null : Date.now();
    let jobTmpDir;
    let rendered = false;
    let remoteRequestOpen = false;
    let mayBeSentAgain = false;

    const activity = () => videoGenEvents.emit('activity', { generationId: jobId });
    const canceled = () => new ServerError(publication.cancelMessage, { status: 499, code: publication.cancelCode });
    const assertNotAborted = () => {
      if (signal.aborted) throw canceled();
    };

    async function ensureJobTmpDir() {
      if (!jobTmpDir) {
        jobTmpDir = await mkdtemp(join(tmpdir(), tempPrefix));
        await chmod(jobTmpDir, 0o700);
      }
      return jobTmpDir;
    }

    async function readUpload(path, { generated }) {
      const toDataUri = async (filePath, mime) => {
        const bytes = await readFile(filePath, { signal });
        assertNotAborted();
        return `data:${mime};base64,${bytes.toString('base64')}`;
      };

      // A generated clip segment or mask was already encoded without source metadata.
      if (generated) return toDataUri(path, 'video/mp4');

      const stripDir = await mkdtemp(join(tmpdir(), `${tempPrefix}strip-`));
      try {
        await chmod(stripDir, 0o700);
        const ext = extname(path).toLowerCase() === '.mov' ? '.mov' : '.mp4';
        const strippedPath = join(stripDir, `upload${ext}`);
        await stripMediaContainerMetadata(path, strippedPath, { kind: 'video', signal });
        assertNotAborted();
        return await toDataUri(strippedPath, ext === '.mov' ? 'video/quicktime' : 'video/mp4');
      } finally {
        await rm(stripDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    try {
      // The result can be in the history already: the restart hit between that write and the queue's.
      const published = continuing && await getHistoryItem(outputId);
      if (published) return published;

      const settings = await getSettings();
      const apiKey = resolveFalApiKey(settings);
      // Before the cancel checks, so that a continued request can still be canceled at fal.ai.
      entry.apiKey = apiKey;
      assertNotAborted();
      if (!apiKey) throw new ServerError(missingKeyMessage, { status: 400, code: 'FAL_KEY_MISSING' });
      // A cancel that the previous process saved; the catch below sends it.
      if (params.cancelRequested) throw canceled();

      /** Host one input on fal.ai; null for a continued request, which already has its inputs. */
      async function uploadVideo(path, { fileName, generated = false, beforeHost }) {
        if (continuing) return null;
        const dataUri = await readUpload(path, { generated });
        beforeHost?.();
        assertNotAborted();
        const url = await hostFalDataUri({ apiKey, dataUri, fileName, signal });
        assertNotAborted();
        return url;
      }

      async function renderVideo({
        modelId, body, providerName, failureMessage, failureCode, outputName, onStatus, onDownload,
      }) {
        if (!continuing) {
          const receipt = await submitFalRequest({ apiKey, modelId, body, signal });
          const request = {
            requestId: receipt.request_id, cancelUrl: receipt.cancel_url,
            statusUrl: receipt.status_url, responseUrl: receipt.response_url,
          };
          Object.assign(entry, request, { canCheckAgain: true });
          markSubmitted({ request, meta: { outputId } });
          assertNotAborted();
        }

        const completion = await awaitFalCompletion({
          entry,
          statusUrl: entry.statusUrl,
          apiKey,
          timeoutMs: FAL_RENDER_TIMEOUT_MS,
          queueTimeoutMs: FAL_QUEUE_TIMEOUT_MS,
          onPoll: activity,
          onStatus,
        });
        if (completion.outcome === 'canceled') throw canceled();
        if (completion.outcome !== 'completed') {
          // A poll that gave up (`outcomeUnknown`) is not fal's verdict, and its reason already says where to look.
          throw Object.assign(new ServerError(completion.reason || failureMessage, { status: 502, code: failureCode }),
            entry.outcomeUnknown === true ? { hinted: true } : { renderFailed: true });
        }

        rendered = true;
        onDownload();
        const payload = await readCompletedFalResult(entry.responseUrl, {
          apiKey, signal, timeoutMs: FAL_DOWNLOAD_TIMEOUT_MS, label: `${providerName} result retrieval`,
        });
        const outUrl = payload?.video?.url || payload?.output?.url || payload?.url;
        if (typeof outUrl !== 'string' || !outUrl) {
          throw Object.assign(new ServerError(`fal.ai ${providerName} returned no output video URL`, { status: 502, code: failureCode }), { noResult: true });
        }
        const rawBytes = await readCompletedFalResult(outUrl, {
          signal, timeoutMs: FAL_DOWNLOAD_TIMEOUT_MS, binary: true, label: `${providerName} video download`,
        });
        const rawPath = join(await ensureJobTmpDir(), outputName);
        await writeFile(rawPath, Buffer.from(rawBytes), { mode: 0o600 });
        return { rawPath, requestId: entry.requestId };
      }

      async function finalizeAndPublish({ item, musicVideo, finalize, buildFields, formatSuccessLog }) {
        const newFilename = `${outputId}.mp4`;
        const deliverablePath = join(await ensureJobTmpDir(), newFilename);
        await finalize(deliverablePath);

        const result = await publishDerivedVideo({
          jobId, newId: outputId, newFilename, deliverablePath, item, musicVideo, renderStartedAtMs,
          isCanceled: () => signal.aborted,
          buildFields, formatSuccessLog, beginPublication,
        }, publication);
        if (result) void autoDeleteHostedCopy('fal', 'video', result.id, { apiKey });
        return result;
      }

      return await work({
        jobId, params, signal, emitProgress, stagedPath,
        continuing, activity, assertNotAborted, ensureJobTmpDir, uploadVideo, renderVideo, finalizeAndPublish,
      });
    } catch (error) {
      // The provider took nothing, so the queue may send this job again with the same staged file. When the job
      // ends for good instead, the queue removes it (jobLifecycle.js).
      mayBeSentAgain = error.notRendered === true && !signal.aborted;
      // A file can be missing for a moment right after the render ends, so only a later check settles the request.
      const gone = continuing && isResultGone(error);
      // Open: fal.ai accepted the request and gave no answer that ends it, so a check again collects it.
      remoteRequestOpen = entry.canCheckAgain === true && !signal.aborted && !params.cancelRequested
        && !error.renderFailed && !error.noResult && !gone
        && (continuing || entry.remoteTerminal || entry.outcomeUnknown === true);
      if (entry.cancelPromise || (!remoteRequestOpen && entry.cancelUrl && !entry.remoteTerminal)) {
        await cancelFalRequest(entry);
      }
      if (signal.aborted || error.renderFailed || !(rendered || remoteRequestOpen)) throw error;
      let reason = gone ? `fal.ai no longer has this clip: ${error.message}` : error.message;
      if (!error.hinted) reason = withAccountHint(reason, entry, 'fal.ai');
      // A job with a staged file cannot be retried once that file is removed.
      if (gone) reason += stagedPath ? '. Submit it again to render it at the normal price' : '. Retry renders it again at the normal price';
      if (remoteRequestOpen) reason += `. ${CHECK_AGAIN}`;
      throw Object.assign(new ServerError(reason, { status: 502, code: error instanceof ServerError ? error.code : 'FAL_RESULT_NOT_SAVED' }), { remoteRequestOpen });
    } finally {
      signal.removeEventListener('abort', cancelRemote);
      if (!remoteRequestOpen && !mayBeSentAgain) await removeOwnedUpscaleFile(jobId, stagedPath);
      if (jobTmpDir) await rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
