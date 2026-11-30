/** Server-owned Video Gen model downloads, with detachable SSE observers. */

import { openSseStream, onClientDisconnect } from '../../lib/sseDownload.js';
import { createBoundedStateMap } from '../../lib/boundedStateMap.js';

const sessions = new Map();
// Cover the race between the status read and the SSE attach without keeping
// completed downloads in the active list or accumulating their progress.
const RESULT_TTL_MS = 60_000;
const recentResults = createBoundedStateMap({ maxSize: 64, ttlMs: RESULT_TTL_MS });
const downloadKey = ({ modelId, speedProfileId }) => JSON.stringify([modelId, speedProfileId]);
const terminal = (frame) => ['complete', 'error', 'canceled'].includes(frame.type);

export function activeVideoModelDownloads() {
  return [...sessions.values()].map(({ modelId, speedProfileId }) => ({ modelId, speedProfileId }));
}

export function watchVideoModelDownload(target, req, res) {
  if (res.destroyed) return;
  const key = downloadKey(target);
  const session = sessions.get(key);
  const stream = openSseStream(res);
  if (!session) {
    const result = recentResults.get(key);
    stream.send(result && result.expiresAt > Date.now() ? result.frame : { type: 'complete' });
    return stream.safeEnd();
  }
  const observer = {
    send: (frame) => {
      if (!res.destroyed && (!res.writableNeedDrain || terminal(frame))) stream.send(frame);
    },
    safeEnd: stream.safeEnd,
  };
  session.observers.add(observer);
  onClientDisconnect(req, res, () => session.observers.delete(observer));
  observer.send(session.latest);
}

export function cancelVideoModelDownload(target) {
  const session = sessions.get(downloadKey(target));
  if (!session) return false;
  session.controller.abort();
  return true;
}

export function runVideoModelDownload(target, req, res, run) {
  const key = downloadKey(target);
  if (sessions.has(key)) return watchVideoModelDownload(target, req, res);
  recentResults.delete(key);
  const controller = new AbortController();
  const session = { ...target, controller, observers: new Set(), latest: { type: 'stage', stage: 'starting' } };
  sessions.set(key, session);
  watchVideoModelDownload(target, req, res);
  return finishVideoModelDownload(key, session, run);
}

async function finishVideoModelDownload(key, session, run) {
  const { controller } = session;
  const send = (frame) => {
    session.latest = frame;
    for (const stream of session.observers) stream.send(frame);
  };
  try {
    // The job's lifetime is owned by the server and its explicit cancel
    // endpoint. Closing an observer only releases that observer's reference.
    await run({ signal: controller.signal, send });
    if (controller.signal.aborted) send({ type: 'canceled' });
    else if (!terminal(session.latest)) send({ type: 'error', message: 'Model download ended without a result.' });
  } catch (error) {
    console.error(`❌ Video model download failed: ${error.message}`);
    send({ type: 'error', message: 'Model download failed. Try again.' });
  } finally {
    recentResults.set(key, { frame: session.latest, expiresAt: Date.now() + RESULT_TTL_MS });
    sessions.delete(key);
    for (const stream of session.observers) stream.safeEnd();
    session.observers.clear();
  }
}
