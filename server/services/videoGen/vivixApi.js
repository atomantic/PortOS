/**
 * Vivix developer API — the request transport for the Vivix video backend
 * (services/videoGen/vivix.js) and its model catalog (vivixModelCatalog.js).
 *
 * Contract (docs.vivix.ai, read 2026-12-22): REST at `api.vivix.ai` with
 * `Authorization: Bearer <key>`; every response is a `{ code, message, data }`
 * envelope where `code = 0` is success. Reference media is uploaded first
 * (`POST /v1/files/{images,audios}`, multipart) and passed by the returned public
 * `url`. A W1.2 job is `POST /v1/videos/jobs` → `job_id`, polled with
 * `GET /v1/videos/jobs/{job_id}` until `succeeded` (`video_url`) or `failed`.
 *
 * Same submit/poll rules as `higgsfieldApi.js`: a lost submit response marks the
 * run unsettled (it may still bill), and an outage while polling is waited out
 * until the render deadline without resubmitting. Vivix has no cancel endpoint, so
 * an abandoned job keeps rendering and is billed.
 */

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertHeaderSafeKey } from '../../lib/headerSafeKey.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { cancelRemoteJobOnce, createRemoteJobEntry, pollRemoteJob } from '../../lib/provider/remoteMediaJobPoll.js';
import { ServerError } from '../../lib/errorHandler.js';
import { stripMediaContainerMetadata } from '../../lib/ffmpeg.js';
import { markUnbilledSubmitRejection } from '../../lib/provider/providerFailureEvidence.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { stripImageMetadataPreservingOrientation } from '../../lib/image/imageClean.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';

export const VIVIX_API_BASE = 'https://api.vivix.ai';
export const VIVIX_SUBMIT_TIMEOUT_MS = 60_000;
export const VIVIX_POLL_TIMEOUT_MS = 15_000;
// 60 requests a minute per key: a 5 s cadence keeps ten concurrent renders inside it.
export const VIVIX_POLL_INTERVAL_MS = 5000;
export const VIVIX_MAX_STATUS_RETRIES = 2;
const VIVIX_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
// docs.vivix.ai upload limits: images 10 MB (jpg/png/webp/heic), audio 10 MB.
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** The Vivix API key: the settings-stored value, else the `VIVIX_API_KEY` env var. */
export function resolveVivixApiKey(settings) {
  const fromSettings = (settings?.videoGen?.vivix?.apiKey || '').trim();
  if (fromSettings) return fromSettings;
  return (process.env.VIVIX_API_KEY || '').trim() || null;
}

const authHeaders = (apiKey) => ({ Authorization: `Bearer ${assertHeaderSafeKey(apiKey, 'Vivix')}` });

// Envelope codes with a clearer remedy than the provider message (docs.vivix.ai error tables).
const CODE_HINTS = Object.freeze({
  10001: 'no API key was sent', 10003: 'the API key is invalid or revoked',
  10004: 'workspace billing is not active',
  10005: 'not enough credits on this ledger — W1.2 spends W credits, which are separate from A credits; buy a W credit pack at developers.vivix.ai/pricing',
  10008: 'rate limit reached (60 requests a minute per key)', 10010: 'this model is not enabled for your workspace — refresh the Vivix model list',
  10012: 'the key, account or IP is blocked', 30001: 'content rejected by moderation', 30006: 'the workspace concurrency limit is reached',
  30008: 'model capacity is exhausted; retry later', 30009: 'the prompt contains restricted content',
});

/** A short, single-line reason from a Vivix envelope, or ''. */
export function vivixErrorDetail(payload) {
  const code = Number(payload?.code);
  const message = typeof payload?.message === 'string' ? payload.message : '';
  const hint = Number.isInteger(code) && Object.hasOwn(CODE_HINTS, code) ? CODE_HINTS[code] : '';
  return [Number.isInteger(code) && code !== 0 ? `code ${code}` : '', hint || message].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

const ok = (res, payload) => res.ok && payload && Number(payload.code) === 0;

/** GET a Vivix endpoint and return its `data`, or throw a ServerError naming the reason. */
export async function vivixGet({ apiKey, path, signal, timeoutMs = VIVIX_POLL_TIMEOUT_MS }) {
  const res = await fetchWithTimeout(`${VIVIX_API_BASE}${path}`, { headers: authHeaders(apiKey), signal }, timeoutMs);
  const payload = await res.json().catch(() => null);
  if (!ok(res, payload)) {
    const detail = vivixErrorDetail(payload);
    throw Object.assign(new ServerError(`Vivix ${path} failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`, { status: 502, code: 'VIVIX_REQUEST_FAILED' }), { upstreamStatus: res.status });
  }
  return payload.data;
}

/** POST JSON to a Vivix endpoint and return its `data`, or throw a ServerError naming the reason. */
export async function vivixPost({ apiKey, path, body = {}, signal, timeoutMs = VIVIX_SUBMIT_TIMEOUT_MS }) {
  const res = await fetchWithTimeout(`${VIVIX_API_BASE}${path}`, {
    method: 'POST', headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  }, timeoutMs);
  const payload = await res.json().catch(() => null);
  if (!ok(res, payload)) {
    const detail = vivixErrorDetail(payload);
    throw new ServerError(`Vivix ${path} failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`, { status: 502, code: 'VIVIX_REQUEST_FAILED' });
  }
  return payload.data;
}

/** Upload local bytes as a workspace file and return its public `url`. `kind` is 'images' | 'audios'. */
export async function uploadVivixFile({ apiKey, kind, bytes, contentType, filename, signal }) {
  signal?.throwIfAborted();
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new ServerError(`Vivix accepts reference files up to 10 MB (this one is ${(bytes.length / 1048576).toFixed(1)} MB)`, { status: 400, code: 'VIVIX_INPUT_INVALID' });
  }
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: contentType }), filename);
  const res = await fetchWithTimeout(`${VIVIX_API_BASE}/v1/files/${kind}`, {
    method: 'POST', headers: authHeaders(apiKey), body: form, signal,
  }, VIVIX_UPLOAD_TIMEOUT_MS);
  const payload = await res.json().catch(() => null);
  const url = payload?.data?.url;
  if (!ok(res, payload) || typeof url !== 'string' || !url.startsWith('https://')) {
    const detail = vivixErrorDetail(payload);
    throw new ServerError(`Vivix upload failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`, { status: 502, code: 'VIVIX_UPLOAD_FAILED' });
  }
  return url;
}

const IMAGE_TYPES = Object.freeze({ png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' });
const IMAGE_EXT = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' });

/** Upload image bytes (PNG/JPEG/WebP; metadata stripped) and return the public URL. */
export async function uploadVivixImage({ apiKey, path = null, bytes = null, signal }) {
  const raw = bytes || await readFile(path);
  const { data } = await stripImageMetadataPreservingOrientation(raw);
  const contentType = IMAGE_TYPES[detectImageFormat(data)?.format];
  if (!contentType) throw new ServerError('Vivix accepts PNG, JPEG or WebP images', { status: 400, code: 'VIVIX_INPUT_INVALID' });
  return uploadVivixFile({ apiKey, kind: 'images', bytes: data, contentType, filename: `reference.${IMAGE_EXT[contentType]}`, signal });
}

// Audio formats by their leading bytes: an upload's temp path carries no extension.
const AUDIO_SIGNATURES = Object.freeze([
  { test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WAVE', contentType: 'audio/wav', ext: 'wav' },
  { test: (b) => b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0), contentType: 'audio/mpeg', ext: 'mp3' },
  { test: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp', contentType: 'audio/mp4', ext: 'm4a' },
]);

/** Upload WAV, MP3 or M4A bytes (metadata and cover art stripped) and return the public URL. */
export async function uploadVivixAudio({ apiKey, bytes, name = 'audio', signal }) {
  const kind = AUDIO_SIGNATURES.find(({ test }) => bytes.length >= 12 && test(bytes));
  if (!kind) throw new ServerError('Vivix accepts WAV, MP3 or M4A audio', { status: 400, code: 'VIVIX_INPUT_INVALID' });
  const clean = await stripAudioBytes(bytes, kind.ext, signal);
  return uploadVivixFile({ apiKey, kind: 'audios', bytes: clean, contentType: kind.contentType, filename: `${name}.${kind.ext}`, signal });
}

// The returned URL is public, so a failed strip throws rather than falling back to the raw bytes.
async function stripAudioBytes(bytes, ext, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'portos-vivix-audio-'));
  try {
    await chmod(dir, 0o700);
    const inPath = join(dir, `input.${ext}`);
    const outPath = join(dir, `output.${ext}`);
    await writeFile(inPath, bytes, { mode: 0o600, signal });
    await stripMediaContainerMetadata(inPath, outPath, { kind: 'audio', signal });
    return await readFile(outPath, { signal });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export const createVivixJobEntry = (apiKey) => createRemoteJobEntry({ apiKey, requestId: null });

/**
 * No remote cancel exists: abandoning only records that the paid job may still finish.
 * Without an accepted job id (a refused upload or submit) there is no paid job to record.
 */
export const abandonVivixJob = (entry) => (entry?.requestId ? cancelRemoteJobOnce(entry, null) : undefined);

/** Submit one paid W1.2 job. Resolves to `{ jobId }`. */
export async function submitVivixVideoJob({ apiKey, body, signal }) {
  signal?.throwIfAborted();
  const res = await fetchWithTimeout(`${VIVIX_API_BASE}/v1/videos/jobs`, {
    method: 'POST', headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, VIVIX_SUBMIT_TIMEOUT_MS).catch((err) => {
    // A lost POST response is not proof the paid job was rejected.
    maintenance.markCurrentUnsettled();
    throw err;
  });
  const payload = await res.json().catch(() => null);
  const jobId = payload?.data?.results?.[0]?.job_id;
  if (!ok(res, payload) || typeof jobId !== 'string' || !jobId) {
    if (res.ok || res.status >= 500) maintenance.markCurrentUnsettled();
    const detail = vivixErrorDetail(payload);
    throw markUnbilledSubmitRejection(new ServerError(`Vivix rejected the request: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`, { status: 502, code: 'VIVIX_SUBMIT_FAILED' }), res.status);
  }
  return { jobId };
}

/**
 * Poll a submitted job until Vivix reports it terminal, the caller cancels, or
 * `deadline` passes. Resolves to `{ outcome: 'completed', outputUrl }` or
 * `{ outcome: 'canceled' | 'failed', reason? }` and never throws.
 */
export async function awaitVivixVideoJob({
  entry, apiKey, jobId, deadline, timeoutMs, onPoll = () => {}, onStatus = () => {}, pollIntervalMs = VIVIX_POLL_INTERVAL_MS,
}) {
  return pollRemoteJob({
    entry, deadline, timeoutMs, pollIntervalMs, providerName: 'Vivix',
    readTimeoutMs: VIVIX_POLL_TIMEOUT_MS, maxStatusRetries: VIVIX_MAX_STATUS_RETRIES,
    fetchStatus: () => vivixGet({ apiKey, path: `/v1/videos/jobs/${encodeURIComponent(jobId)}` }),
    interpretStatus: (job) => {
      if (job?.status === 'succeeded') {
        return typeof job.video_url === 'string' && job.video_url.startsWith('https://')
          ? { outcome: 'completed', outputUrl: job.video_url }
          : { outcome: 'failed', reason: 'Vivix finished but returned no video URL' };
      }
      if (job?.status === 'failed') {
        const code = typeof job.error?.code === 'string' ? job.error.code : 'failed';
        const message = typeof job.error?.message === 'string' ? job.error.message.trim().slice(0, 300) : '';
        return { outcome: 'failed', reason: `Vivix render ${code}${message ? `: ${message}` : ''}` };
      }
    },
    onAbandon: abandonVivixJob,
    onPoll,
    onStatus: (job) => onStatus(job?.status),
  });
}

/** Submit one paid A1 avatar generation. Resolves to `{ videoId }`. */
export async function submitVivixAvatarJob({ apiKey, body, signal }) {
  signal?.throwIfAborted();
  const res = await fetchWithTimeout(`${VIVIX_API_BASE}/v1/videos/generations`, {
    method: 'POST', headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, VIVIX_SUBMIT_TIMEOUT_MS).catch((err) => {
    maintenance.markCurrentUnsettled();
    throw err;
  });
  const payload = await res.json().catch(() => null);
  const videoId = payload?.data?.video_id;
  // A1 reports business errors as HTTP 200 with a nonzero `data.error_code`.
  const businessCode = Number(payload?.data?.error_code ?? 0);
  if (!ok(res, payload) || businessCode !== 0 || typeof videoId !== 'string' || !videoId) {
    if (res.status >= 500 || (ok(res, payload) && businessCode === 0)) maintenance.markCurrentUnsettled();
    const detail = businessCode !== 0
      ? vivixErrorDetail({ code: businessCode, message: payload?.data?.message })
      : vivixErrorDetail(payload);
    throw markUnbilledSubmitRejection(new ServerError(`Vivix rejected the avatar request: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`, { status: 502, code: 'VIVIX_SUBMIT_FAILED' }), res.status);
  }
  return { videoId };
}

/** Poll an A1 generation; same contract as `awaitVivixVideoJob`. `playback_url` may be MP4 or HLS. */
export async function awaitVivixAvatarJob({
  entry, apiKey, videoId, deadline, timeoutMs, onPoll = () => {}, onStatus = () => {}, pollIntervalMs = VIVIX_POLL_INTERVAL_MS,
}) {
  return pollRemoteJob({
    entry, deadline, timeoutMs, pollIntervalMs, providerName: 'Vivix',
    readTimeoutMs: VIVIX_POLL_TIMEOUT_MS, maxStatusRetries: VIVIX_MAX_STATUS_RETRIES,
    // An empty `items` means the task is not written yet: keep polling.
    fetchStatus: async () => (await vivixGet({ apiKey, path: `/v1/videos/generations/${encodeURIComponent(videoId)}` }))?.items?.[0] ?? { status: 'queued' },
    interpretStatus: (task) => {
      if (task?.status === 'succeeded' && typeof task.playback_url === 'string' && task.playback_url.startsWith('https://')) {
        return { outcome: 'completed', outputUrl: task.playback_url };
      }
      if (task?.status === 'failed' || task?.status === 'timeout') {
        const reason = typeof task.watch_error === 'string' ? task.watch_error.trim().slice(0, 300) : '';
        return { outcome: 'failed', reason: `Vivix avatar render ${task.status}${reason ? `: ${reason}` : ''}` };
      }
    },
    onAbandon: abandonVivixJob,
    onPoll,
    onStatus: (task) => onStatus(task?.status),
  });
}
