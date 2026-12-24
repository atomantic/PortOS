/** Run a fal.ai derived-video job from private input staging through download, publication, and cleanup. */

import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { stripMediaContainerMetadata } from '../../lib/ffmpeg.js';
import { withAccountHint } from '../../lib/provider/remoteMediaJobPoll.js';
import {
  awaitFalCompletion, cancelFalRequest, createFalRequestEntry,
  hostFalDataUri, readCompletedFalResult, resolveFalApiKey, submitFalRequest,
} from '../falQueue.js';
import { autoDeleteHostedCopy } from '../hostedRenderRemoteDelete.js';
import { getSettings } from '../settings.js';
import { videoGenEvents } from './events.js';
import { publishDerivedVideo, removeOwnedUpscaleFile } from './upscaleJobHelpers.js';

const FAL_RENDER_TIMEOUT_MS = 15 * 60 * 1000;
const FAL_QUEUE_TIMEOUT_MS = 30 * 60 * 1000;
const FAL_DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000;

export function createFalDerivedVideoJob({ tempPrefix, missingKeyMessage, publication, stagedFile }, work) {
  return async ({ jobId, params, signal, emitProgress, beginPublication }) => {
    const stagedPath = stagedFile?.(params);
    const entry = createFalRequestEntry(null, signal);
    const cancelRemote = () => { void cancelFalRequest(entry); };
    signal.addEventListener('abort', cancelRemote, { once: true });
    const renderStartedAtMs = Date.now();
    let jobTmpDir;
    let rendered = false;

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
      const settings = await getSettings();
      assertNotAborted();
      const apiKey = resolveFalApiKey(settings);
      if (!apiKey) throw new ServerError(missingKeyMessage, { status: 400, code: 'FAL_KEY_MISSING' });
      entry.apiKey = apiKey;

      async function uploadVideo(path, { fileName, generated = false, beforeHost }) {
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
        const receipt = await submitFalRequest({ apiKey, modelId, body, signal });
        entry.cancelUrl = receipt.cancel_url;
        entry.requestId = receipt.request_id;
        assertNotAborted();

        const completion = await awaitFalCompletion({
          entry,
          statusUrl: receipt.status_url,
          apiKey,
          timeoutMs: FAL_RENDER_TIMEOUT_MS,
          queueTimeoutMs: FAL_QUEUE_TIMEOUT_MS,
          onPoll: activity,
          onStatus,
        });
        if (completion.outcome === 'canceled') throw canceled();
        if (completion.outcome !== 'completed') {
          throw new ServerError(completion.reason || failureMessage, { status: 502, code: failureCode });
        }

        rendered = true;
        onDownload();
        const payload = await readCompletedFalResult(receipt.response_url, {
          apiKey, signal, timeoutMs: FAL_DOWNLOAD_TIMEOUT_MS, label: `${providerName} result retrieval`,
        });
        const outUrl = payload?.video?.url || payload?.output?.url || payload?.url;
        if (typeof outUrl !== 'string' || !outUrl) {
          throw new ServerError(`fal.ai ${providerName} returned no output video URL`, { status: 502, code: failureCode });
        }
        const rawBytes = await readCompletedFalResult(outUrl, {
          signal, timeoutMs: FAL_DOWNLOAD_TIMEOUT_MS, binary: true, label: `${providerName} video download`,
        });
        const rawPath = join(await ensureJobTmpDir(), outputName);
        await writeFile(rawPath, Buffer.from(rawBytes), { mode: 0o600 });
        return { rawPath, requestId: receipt.request_id };
      }

      async function finalizeAndPublish({ item, musicVideo, finalize, buildFields, formatSuccessLog }) {
        const newId = randomUUID();
        const newFilename = `${newId}.mp4`;
        const deliverablePath = join(await ensureJobTmpDir(), newFilename);
        await finalize(deliverablePath);

        const result = await publishDerivedVideo({
          jobId, newId, newFilename, deliverablePath, item, musicVideo, renderStartedAtMs,
          isCanceled: () => signal.aborted,
          buildFields, formatSuccessLog, beginPublication,
        }, publication);
        if (result) void autoDeleteHostedCopy('fal', 'video', result.id, { apiKey });
        return result;
      }

      return await work({
        jobId, params, signal, emitProgress, stagedPath,
        activity, assertNotAborted, ensureJobTmpDir, uploadVideo, renderVideo, finalizeAndPublish,
      });
    } catch (error) {
      if (entry.cancelPromise || (entry.cancelUrl && !entry.remoteTerminal)) {
        await cancelFalRequest(entry);
      }
      if (!rendered || signal.aborted || error.renderFailed) throw error;
      throw new ServerError(withAccountHint(error.message, entry, 'fal.ai'), { status: 502, code: error instanceof ServerError ? error.code : 'FAL_RESULT_NOT_SAVED' });
    } finally {
      signal.removeEventListener('abort', cancelRemote);
      await removeOwnedUpscaleFile(jobId, stagedPath);
      if (jobTmpDir) await rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
