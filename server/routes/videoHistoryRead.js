// One-record video-history read, shared by the video-gen router and the
// isolated collection-audit fixture so both exercise the same production
// handler without importing the generation stack.
import { stat } from 'node:fs/promises';
import { historyRecordIdSchema, historyReadQuerySchema } from '../lib/video/videoHistoryReadValidation.js';
import { withMediaFileSize } from '../lib/mediaFileInfo.js';
import { asyncHandler, ServerError, failValidation } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';

const MAX_GEOMETRY_CACHE_ENTRIES = 256;
const MAX_CONCURRENT_ANONYMOUS_PROBES = 2;
const MAX_ANONYMOUS_PROBES_PER_WINDOW = 16;
const MAX_CONCURRENT_OPERATOR_PROBES = 2;
const MAX_QUEUED_OPERATOR_PROBES = 8;
const GEOMETRY_PROBE_WINDOW_MS = 60_000;
const UNAVAILABLE_COOLDOWN_MS = 10_000;
const BUSY_RETRY_AFTER_MS = 250;

// Bounded stat-keyed cache, in-flight dedup, and lane-isolated cold-probe
// admission so repeated, concurrent, or LRU-rotating anonymous `?geometry=true`
// reads cannot spawn unbounded ffprobe processes or starve trusted operators,
// while ordinary multi-pane operator compares queue within a tight bound.
const geometryCache = new Map();
const geometryInFlight = new Map();
const recentAnonymousProbeStarts = [];
let activeAnonymousProbes = 0;
let activeOperatorProbes = 0;
const operatorProbeQueue = [];

const setCachedGeometry = (key, entry) => {
  if (geometryCache.has(key)) geometryCache.delete(key);
  else if (geometryCache.size >= MAX_GEOMETRY_CACHE_ENTRIES) {
    geometryCache.delete(geometryCache.keys().next().value);
  }
  geometryCache.set(key, entry);
};

const pruneRecentAnonymousProbeStarts = (now) => {
  const cutoff = now - GEOMETRY_PROBE_WINDOW_MS;
  let expired = 0;
  while (expired < recentAnonymousProbeStarts.length && recentAnonymousProbeStarts[expired] <= cutoff) {
    expired += 1;
  }
  if (expired > 0) recentAnonymousProbeStarts.splice(0, expired);
};

const admitAnonymousColdProbe = (now) => {
  if (activeAnonymousProbes >= MAX_CONCURRENT_ANONYMOUS_PROBES) {
    return { admitted: false, retryAfterMs: BUSY_RETRY_AFTER_MS };
  }
  pruneRecentAnonymousProbeStarts(now);
  if (recentAnonymousProbeStarts.length >= MAX_ANONYMOUS_PROBES_PER_WINDOW) {
    const oldest = recentAnonymousProbeStarts[0];
    return { admitted: false, retryAfterMs: Math.max(1000, oldest + GEOMETRY_PROBE_WINDOW_MS - now) };
  }
  recentAnonymousProbeStarts.push(now);
  activeAnonymousProbes += 1;
  return { admitted: true };
};

const releaseAnonymousSlot = () => {
  if (activeAnonymousProbes > 0) activeAnonymousProbes -= 1;
};

const acquireOperatorSlot = () => {
  if (activeOperatorProbes < MAX_CONCURRENT_OPERATOR_PROBES) {
    activeOperatorProbes += 1;
    return { admitted: true, ready: Promise.resolve() };
  }
  if (operatorProbeQueue.length >= MAX_QUEUED_OPERATOR_PROBES) {
    return { admitted: false, retryAfterMs: BUSY_RETRY_AFTER_MS };
  }
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  operatorProbeQueue.push(release);
  return { admitted: true, ready };
};

const releaseOperatorSlot = () => {
  const next = operatorProbeQueue.shift();
  if (next) {
    next();
    return;
  }
  if (activeOperatorProbes > 0) activeOperatorProbes -= 1;
};

export function resetVideoGeometryProbeCache() {
  geometryCache.clear();
  geometryInFlight.clear();
  recentAnonymousProbeStarts.length = 0;
  activeAnonymousProbes = 0;
  activeOperatorProbes = 0;
  operatorProbeQueue.length = 0;
}

async function readVideoGeometry(path, req) {
  const isTrustedOperator = requestHasHostControl(req);
  const info = await stat(path).catch(() => null);
  const validStat = info && (typeof info.isFile !== 'function' || info.isFile())
    && Number.isFinite(info.size) && Number.isFinite(info.mtimeMs);
  if (!validStat) {
    // Behind authGate, never spawn ffprobe for a missing/non-file path on behalf of a non-operator caller.
    if (req.portosAuthContext && !isTrustedOperator) return { status: 'unavailable' };
    const { probeVideoGeometry } = await import('../lib/ffmpeg.js');
    const geometry = await probeVideoGeometry(path);
    return geometry ? { status: 'ok', geometry } : { status: 'unavailable' };
  }
  const key = `${path}\0${info.size}\0${info.mtimeMs}`;
  const now = Date.now();
  const cached = geometryCache.get(key);
  if (cached) {
    if (cached.status === 'ok') {
      setCachedGeometry(key, cached);
      return { status: 'ok', geometry: cached.geometry };
    }
    if (cached.status === 'invalid') {
      setCachedGeometry(key, cached);
      return { status: 'unavailable' };
    }
    if (now < cached.retryAfter) {
      setCachedGeometry(key, cached);
      return { status: 'unavailable' };
    }
    geometryCache.delete(key);
  }
  const pending = geometryInFlight.get(key);
  if (pending) return pending;

  let slotReady = Promise.resolve();
  let releaseSlot;
  if (isTrustedOperator) {
    const slot = acquireOperatorSlot();
    if (!slot.admitted) return { status: 'busy', retryAfterMs: slot.retryAfterMs };
    slotReady = slot.ready;
    releaseSlot = releaseOperatorSlot;
  } else {
    const admission = admitAnonymousColdProbe(now);
    if (!admission.admitted) return { status: 'busy', retryAfterMs: admission.retryAfterMs };
    releaseSlot = releaseAnonymousSlot;
  }

  const run = (async () => {
    await slotReady;
    try {
      const { probeVideoGeometryResult } = await import('../lib/ffmpeg.js');
      const result = await probeVideoGeometryResult(path);
      if (result?.status === 'ok' && result.geometry) {
        setCachedGeometry(key, { status: 'ok', geometry: result.geometry });
        return { status: 'ok', geometry: result.geometry };
      }
      if (result?.status === 'invalid') {
        setCachedGeometry(key, { status: 'invalid', geometry: null });
        return { status: 'unavailable' };
      }
      setCachedGeometry(key, { status: 'unavailable', retryAfter: Date.now() + UNAVAILABLE_COOLDOWN_MS });
      return { status: 'unavailable' };
    } finally {
      releaseSlot();
    }
  })().finally(() => {
    if (geometryInFlight.get(key) === run) geometryInFlight.delete(key);
  });
  geometryInFlight.set(key, run);
  return run;
}

// One history entry by id (#4165). A history id is NOT the filename stem — the
// timeline renderer mints `timeline-<project>-<ts>.mp4` beside an independent
// `randomUUID()` id — so a client holding only an id (a Creative Director
// `finalVideoId`, an EpisodeVideoStage final, a compact Media History card) has
// to ask the server for the record instead of pulling the whole history list.
export function createVideoHistoryItemRead(getHistoryItem = async (id) => (await import('../services/videoGen/history.js')).getHistoryItem(id)) {
  return asyncHandler(async (req, res) => {
    const parsed = historyRecordIdSchema.safeParse(req.params.id);
    if (!parsed.success) failValidation(parsed);
    const query = historyReadQuerySchema.safeParse(req.query);
    if (!query.success) failValidation(query);
    const entry = await withMediaFileSize('video', await getHistoryItem(parsed.data));
    if (!entry) throw new ServerError('Not found', { status: 404, code: 'NOT_FOUND' });
    // Hosted clips may omit geometry. Opt-in playback callers measure the same source the render measures.
    if (query.data.geometry === 'true' && !(entry.numFrames && entry.fps && entry.width && entry.height)) {
      const { safeUnder } = await import('../lib/ffmpeg.js');
      const { PATHS } = await import('../lib/fileUtils.js');
      const path = safeUnder(PATHS.videos, entry.filename);
      const outcome = path ? await readVideoGeometry(path, req) : { status: 'unavailable' };
      if (outcome.status === 'busy') {
        const retryAfterMs = outcome.retryAfterMs ?? BUSY_RETRY_AFTER_MS;
        res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
        throw new ServerError('Video geometry probe busy', {
          status: 429,
          code: 'VIDEO_GEOMETRY_BUSY',
          context: { retryAfterMs },
        });
      }
      if (outcome.status !== 'ok' || !outcome.geometry) {
        throw new ServerError('Video geometry unavailable', { status: 422, code: 'VIDEO_GEOMETRY_UNAVAILABLE' });
      }
      res.json({ ...entry, ...outcome.geometry });
      return;
    }
    res.json(entry);
  });
}

export { historyRecordIdSchema } from "../lib/video/videoHistoryReadValidation.js";
