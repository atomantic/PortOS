/**
 * Runway developer API — the shared task transport for image and video backends.
 *
 * Runway runs every generation as a task: POST the input to
 * `/v1/image_to_video` (or `/v1/text_to_video`), which answers `{ id }`; poll
 * `GET /v1/tasks/{id}` until SUCCEEDED / FAILED / CANCELLED, then download
 * `output[0]` (a signed URL that expires, so it is fetched at once).
 * `DELETE /v1/tasks/{id}` cancels a task that is still running.
 *
 * Same submit/poll/cancel rules as `falQueue.js`: a lost submit response marks
 * the run unsettled (it may still bill), an outage while polling is waited out
 * until the render deadline without resubmitting, and every abandonment path
 * sends the remote cancel once.
 */

import { assertHeaderSafeKey } from '../lib/headerSafeKey.js';
import { assertRunwayCatalogModel } from './runwayModelCatalog.js';

import { maintenance } from '../lib/maintenanceAdmission.js';
import { cancelRemoteJobOnce, createRemoteJobEntry, pollRemoteJob } from '../lib/provider/remoteMediaJobPoll.js';
import { ServerError } from '../lib/errorHandler.js';
import { markUnbilledSubmitRejection } from '../lib/provider/providerFailureEvidence.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { stripMediaContainerMetadata } from '../lib/ffmpeg.js';
import { openAsBlob } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

export const RUNWAY_API_BASE = 'https://api.dev.runwayml.com';
// Every request names the API version it was written against.
export const RUNWAY_API_VERSION = '2024-11-06';

export const RUNWAY_SUBMIT_TIMEOUT_MS = 60_000;
export const RUNWAY_POLL_TIMEOUT_MS = 15_000;
// Runway asks for polling no faster than every 5 seconds.
export const RUNWAY_POLL_INTERVAL_MS = 5000;
export const RUNWAY_MAX_STATUS_RETRIES = 2;

/** The Runway API key: the settings-stored key, else the `RUNWAYML_API_SECRET` env var. */
export function resolveRunwayApiKey(settings) {
  const fromSettings = (settings?.videoGen?.runway?.apiKey || '').trim();
  if (fromSettings) return fromSettings;
  return (process.env.RUNWAYML_API_SECRET || '').trim() || null;
}

const headers = (apiKey, json = false) => ({
  Authorization: `Bearer ${assertHeaderSafeKey(apiKey, 'Runway')}`,
  'X-Runway-Version': RUNWAY_API_VERSION,
  ...(json ? { 'Content-Type': 'application/json' } : {}),
});

/** Upload just before dispatch: ephemeral URIs expire after 24h and never enter queue params. */
export async function uploadRunwayVideo({ apiKey, filePath, signal }) {
  signal?.throwIfAborted();
  const rawExt = extname(filePath).toLowerCase();
  const ext = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : '.mp4';
  const uploadName = `upload${ext}`;
  const scratchDir = await mkdtemp(join(tmpdir(), 'portos-runway-upload-'));
  await chmod(scratchDir, 0o700);
  try {
    const strippedPath = join(scratchDir, uploadName);
    await stripMediaContainerMetadata(filePath, strippedPath, { kind: 'video', signal });
    signal?.throwIfAborted();
    const file = await openAsBlob(strippedPath);
    if (file.size < 512 || file.size > 200 * 1024 * 1024) throw new Error('Runway uploads must be 512 bytes–200 MB.');
    const registration = await fetchWithTimeout(`${RUNWAY_API_BASE}/v1/uploads`, {
      method: 'POST', headers: headers(apiKey, true), signal,
      body: JSON.stringify({ filename: uploadName, type: 'ephemeral' }),
    }, RUNWAY_SUBMIT_TIMEOUT_MS);
    if (!registration.ok) throw new Error(`Runway upload registration failed: HTTP ${registration.status}`);
    const data = await registration.json();
    if (typeof data.uploadUrl !== 'string' || !data.uploadUrl.startsWith('https://')
      || typeof data.runwayUri !== 'string' || !data.runwayUri.startsWith('runway://')
      || !data.fields || typeof data.fields !== 'object' || Array.isArray(data.fields)
      || Object.values(data.fields).some((value) => typeof value !== 'string')) throw new Error('Invalid Runway upload registration.');
    signal?.throwIfAborted();
    const form = new FormData();
    for (const [key, value] of Object.entries(data.fields)) form.append(key, value);
    form.append('file', file, uploadName);
    // The signed storage fields authorize this POST. Never send the API key to storage.
    const uploaded = await fetchWithTimeout(data.uploadUrl, { method: 'POST', body: form, signal }, 10 * 60 * 1000);
    await uploaded.body?.cancel?.();
    if (!uploaded.ok) throw new Error(`Runway media upload failed: HTTP ${uploaded.status}`);
    signal?.throwIfAborted();
    return data.runwayUri;
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** A short, single-line reason from a Runway error body (`error`, `issues`), or ''. */
function runwayErrorDetail(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const issues = Array.isArray(payload.issues)
    ? payload.issues.map((issue) => [Array.isArray(issue?.path) ? issue.path.join('.') : null, issue?.message].filter(Boolean).join(': ')).filter(Boolean)
    : [];
  const reason = [typeof payload.error === 'string' ? payload.error : null, ...issues].filter(Boolean).join(' — ');
  return reason.replace(/\s+/g, ' ').trim().slice(0, 300);
}

export const createRunwayTaskEntry = (apiKey) => createRemoteJobEntry({ apiKey, taskId: null });

// Runway DELETE removes a finished task, so cancellation must respect the terminal latch.
export async function cancelRunwayTask(entry) {
  if (!entry?.taskId || !entry.apiKey) return;
  return cancelRemoteJobOnce(entry, async () => {
    try {
      const res = await fetchWithTimeout(`${RUNWAY_API_BASE}/v1/tasks/${encodeURIComponent(entry.taskId)}`, {
        method: 'DELETE', headers: headers(entry.apiKey),
      }, RUNWAY_POLL_TIMEOUT_MS);
      if (!res.ok && res.status !== 404) console.error(`❌ Runway cancellation request failed: HTTP ${res.status}`);
      await res.body?.cancel?.();
    } catch (err) {
      console.error(`❌ Runway cancellation request failed: ${err?.message || err}`);
    }
  });
}

/**
 * Delete a FINISHED task from Runway. This removes the rendered asset (verified against a real render); Runway
 * keeps its request history log with the input prompt and image (`promptText`/`promptImage`). A 404 means it is already gone
 * (expired or removed elsewhere) and counts as deleted. Unlike `cancelRunwayTask` this is the
 * user-requested removal, so a failure throws instead of being swallowed.
 */
export async function deleteRunwayTask({ apiKey, taskId }) {
  const res = await fetchWithTimeout(`${RUNWAY_API_BASE}/v1/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE', headers: headers(apiKey),
  }, RUNWAY_POLL_TIMEOUT_MS);
  await res.body?.cancel?.();
  if (!res.ok && res.status !== 404) {
    throw new ServerError(`Runway delete failed: HTTP ${res.status}`, { status: 502, code: 'RUNWAY_DELETE_FAILED' });
  }
  return { alreadyGone: res.status === 404 };
}

/** Submit one paid generation to a generation endpoint. Resolves to the task id. */
export async function submitRunwayTask({ apiKey, endpoint, body, signal }) {
  await assertRunwayCatalogModel(endpoint, body.model);
  signal?.throwIfAborted(); // a cancel during the catalog load must not start a paid render
  const res = await fetchWithTimeout(`${RUNWAY_API_BASE}/v1/${endpoint}`, {
    method: 'POST', headers: headers(apiKey, true), body: JSON.stringify(body),
  }, RUNWAY_SUBMIT_TIMEOUT_MS).catch((err) => {
    // A lost POST response is not proof the paid task was rejected.
    maintenance.markCurrentUnsettled();
    throw err;
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || typeof payload?.id !== 'string') {
    if (res.ok || res.status >= 500) maintenance.markCurrentUnsettled();
    const detail = runwayErrorDetail(payload);
    throw markUnbilledSubmitRejection(new ServerError(`Runway rejected the request: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`, { status: 502, code: 'RUNWAY_SUBMIT_FAILED' }), res.status);
  }
  return payload.id;
}

async function getRunwayTask({ apiKey, taskId }) {
  const res = await fetchWithTimeout(`${RUNWAY_API_BASE}/v1/tasks/${encodeURIComponent(taskId)}`, {
    headers: headers(apiKey),
  }, RUNWAY_POLL_TIMEOUT_MS);
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw Object.assign(new ServerError(`Runway status check failed: HTTP ${res.status}`, { status: 502, code: 'RUNWAY_STATUS_FAILED' }), { upstreamStatus: res.status });
  }
  return res.json();
}

/**
 * Poll a submitted task until Runway reports it terminal, the caller cancels it
 * (`entry.aborted`), or `deadline` passes. Resolves to `{ outcome: 'completed',
 * outputUrl }` or `{ outcome: 'canceled' | 'failed', reason? }` and never
 * throws; every abandonment path has already sent the remote cancel.
 * `onStatus(status, progress)` reports each non-terminal status (PENDING,
 * THROTTLED, RUNNING) for the caller's progress wording.
 */
export async function awaitRunwayTask({
  entry, apiKey, deadline, timeoutMs, onPoll = () => {}, onStatus = () => {}, pollIntervalMs = RUNWAY_POLL_INTERVAL_MS, verbatimFailure = false,
}) {
  return pollRemoteJob({
    entry, deadline, timeoutMs, pollIntervalMs, providerName: 'Runway',
    readTimeoutMs: RUNWAY_POLL_TIMEOUT_MS, maxStatusRetries: RUNWAY_MAX_STATUS_RETRIES,
    fetchStatus: () => getRunwayTask({ apiKey, taskId: entry.taskId }),
    interpretStatus: task => {
      if (task?.status === 'SUCCEEDED') {
        const outputUrl = Array.isArray(task.output) ? task.output.find((url) => typeof url === 'string' && url.trim()) : null;
        return outputUrl ? { outcome: 'completed', outputUrl } : { outcome: 'failed', reason: 'Runway finished but returned no output URL' };
      }
      if (task?.status === 'FAILED' || task?.status === 'CANCELLED' || task?.status === 'CANCELED') {
        const code = typeof task.failureCode === 'string' ? ` (${task.failureCode})` : '';
        return { outcome: 'failed', reason: verbatimFailure && task.failure ? task.failure : `Runway render failed: ${task.failure || task.status.toLowerCase()}${code}` };
      }
    },
    onAbandon: cancelRunwayTask,
    onPoll,
    onStatus: task => onStatus(task?.status, Number.isFinite(task?.progress) ? task.progress : null),
  });
}
