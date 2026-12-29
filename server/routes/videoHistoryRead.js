// One-record video-history read, shared by the video-gen router and the
// isolated collection-audit fixture so both exercise the same production
// handler without importing the generation stack.
import { stat } from 'node:fs/promises';
import { historyRecordIdSchema, historyReadQuerySchema } from '../lib/video/videoHistoryReadValidation.js';
import { withMediaFileSize } from '../lib/mediaFileInfo.js';
import { asyncHandler, ServerError, failValidation } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';

const MAX_GEOMETRY_CACHE_ENTRIES = 256;
const MAX_CONCURRENT_GEOMETRY_PROBES = 2;
const MAX_GEOMETRY_PROBES_PER_WINDOW = 16;
const GEOMETRY_PROBE_WINDOW_MS = 60_000;
const UNAVAILABLE_COOLDOWN_MS = 10_000;

// Bounded stat-keyed cache, in-flight dedup, and global cold-probe admission
// so repeated, concurrent, or LRU-rotating `?geometry=true` reads cannot spawn
// unbounded ffprobe processes while preserving ordinary playback and recovery
// after transient probe failures.
const geometryCache = new Map();
const geometryInFlight = new Map();
const recentProbeStarts = [];

const setCachedGeometry = (key, entry) => {
  if (geometryCache.has(key)) geometryCache.delete(key);
  else if (geometryCache.size >= MAX_GEOMETRY_CACHE_ENTRIES) {
    geometryCache.delete(geometryCache.keys().next().value);
  }
  geometryCache.set(key, entry);
};

const pruneRecentProbeStarts = (now) => {
  const cutoff = now - GEOMETRY_PROBE_WINDOW_MS;
  let expired = 0;
  while (expired < recentProbeStarts.length && recentProbeStarts[expired] <= cutoff) {
    expired += 1;
  }
  if (expired > 0) recentProbeStarts.splice(0, expired);
};

const admitColdProbe = (now) => {
  if (geometryInFlight.size >= MAX_CONCURRENT_GEOMETRY_PROBES) return false;
  pruneRecentProbeStarts(now);
  if (recentProbeStarts.length >= MAX_GEOMETRY_PROBES_PER_WINDOW) return false;
  recentProbeStarts.push(now);
  return true;
};

export function resetVideoGeometryProbeCache() {
  geometryCache.clear();
  geometryInFlight.clear();
  recentProbeStarts.length = 0;
}

async function readVideoGeometry(path, req) {
  const info = await stat(path).catch(() => null);
  const validStat = info && (typeof info.isFile !== 'function' || info.isFile())
    && Number.isFinite(info.size) && Number.isFinite(info.mtimeMs);
  if (!validStat) {
    // Behind authGate, never spawn ffprobe for a missing/non-file path on behalf of a non-operator caller.
    if (req.portosAuthContext && !requestHasHostControl(req)) return null;
    const { probeVideoGeometry } = await import('../lib/ffmpeg.js');
    return probeVideoGeometry(path);
  }
  const key = `${path}\0${info.size}\0${info.mtimeMs}`;
  const now = Date.now();
  const cached = geometryCache.get(key);
  if (cached) {
    if (cached.status === 'ok') {
      setCachedGeometry(key, cached);
      return cached.geometry;
    }
    if (cached.status === 'invalid') {
      setCachedGeometry(key, cached);
      return null;
    }
    if (now < cached.retryAfter) {
      setCachedGeometry(key, cached);
      return null;
    }
    geometryCache.delete(key);
  }
  const pending = geometryInFlight.get(key);
  if (pending) return pending;
  if (!admitColdProbe(now)) return null;
  const run = (async () => {
    const { probeVideoGeometryResult } = await import('../lib/ffmpeg.js');
    const result = await probeVideoGeometryResult(path);
    if (result?.status === 'ok' && result.geometry) {
      setCachedGeometry(key, { status: 'ok', geometry: result.geometry });
      return result.geometry;
    }
    if (result?.status === 'invalid') {
      setCachedGeometry(key, { status: 'invalid', geometry: null });
      return null;
    }
    setCachedGeometry(key, { status: 'unavailable', retryAfter: Date.now() + UNAVAILABLE_COOLDOWN_MS });
    return null;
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
      const geometry = path ? await readVideoGeometry(path, req) : null;
      if (!geometry) throw new ServerError('Video geometry unavailable', { status: 422, code: 'VIDEO_GEOMETRY_UNAVAILABLE' });
      res.json({ ...entry, ...geometry });
      return;
    }
    res.json(entry);
  });
}

export { historyRecordIdSchema } from "../lib/video/videoHistoryReadValidation.js";
