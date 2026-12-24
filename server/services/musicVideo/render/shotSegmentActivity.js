/** Track in-flight shot renders and preview builds for Music Video cleanup. */

import { existsSync } from 'node:fs';
import { sep } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { shotSegmentDir } from './shotSegmentPaths.js';
import { musicVideoEvents } from '../events.js';
import { trackedRenderMap } from '../../renderActivity.js';

/** Each planned segment's state: `rendered` when its final file is cached. */
export const segmentRendered = (segment) => existsSync(segment.path);

// One render per cache file at a time: a shot render and a final render that
// both need it share the one in flight.
export const inFlight = new Map();

export function segmentCleanupBusy(projectId) {
  const dir = shotSegmentDir(projectId);
  return [...inFlight.keys(), ...previewBuilds.keys()].some(path => path.startsWith(`${dir}${sep}`))
    || [...shotJobs.keys()].some(key => key.startsWith(`${projectId}:`));
}

export function assertSegmentCleanupIdle(projectId) {
  if (segmentCleanupBusy(projectId)) {
    throw new ServerError('Wait for shot renders and preview builds to finish before cleanup.', { status: 409, code: 'SHOT_RENDER_ACTIVE' });
  }
}

// One shot render per shot at a time: `${projectId}:${sceneId}` → { controller }.
export const shotJobs = trackedRenderMap('music-video-shot', {
  noun: 'music video shot render',
  link: (key) => { const [projectId, sceneId] = key.split(':'); return `/music-video/${encodeURIComponent(projectId)}/scene/${encodeURIComponent(sceneId)}`; },
});

export const emitShotRender = (payload) => musicVideoEvents.emit('shot-render', payload);

export const previewBuilds = new Map();
