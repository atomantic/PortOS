/** Stitch the rendered portion of a Music Video into a playable preview. */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { runFfmpegProcess } from '../../../lib/ffmpeg.js';
import { assertRenderCleanupIdle } from './renderCleanupActivity.js';
import { planForLooks, hash } from './shotSegmentPlan.js';
import { segmentRendered, previewBuilds } from './shotSegmentActivity.js';
import { cleanupAfterShot } from './shotSegmentCleanup.js';
import { stitchSegments } from './shotSegmentRender.js';

// Preview only the contiguous rendered portion. A lighter encode is available for phones.
const LIGHT_ENCODE_ARGS = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-maxrate', '5M', '-bufsize', '10M', '-pix_fmt', 'yuv420p'];

export async function buildRenderPreview(projectId, { light = false } = {}) {
  const { plan } = await planForLooks(projectId);
  if (!plan) throw new ServerError('Rendered-so-far playback needs the composed render style', { status: 409, code: 'SHOT_RENDER_NEEDS_COMPOSED' });
  if (plan.error) throw new ServerError(plan.error.message, { status: 409, code: plan.error.code || 'SHOT_RENDER_REFUSED' });
  const lead = [];
  for (const segment of plan.segments) {
    if (!segmentRendered(segment)) break;
    lead.push(segment);
  }
  if (lead.length === plan.segments.length && plan.outro && segmentRendered(plan.outro)) lead.push(plan.outro);
  if (!lead.length) throw new ServerError('No shot is rendered yet: the first shot plays here once it is done', { status: 409, code: 'NO_SHOTS_RENDERED' });
  // The cold open's mix is part of the sound: a volume or layer edit alone changes no segment path.
  const key = hash({ parts: lead.map((s) => s.path), audio: plan.audioPath, bed: plan.soundBed || null, voices: plan.voices || [], coldOpen: plan.coldOpen?.audio || null });
  const name = `preview-${key}${light ? '-light' : ''}.mp4`;
  const path = join(plan.dir, name);
  const shots = new Set(lead.filter((s) => !s.outro).map((s) => s.sceneId)).size;
  const result = {
    name, light,
    durationSec: lead.reduce((sum, s) => sum + s.frames, 0) / plan.fps,
    shots, totalShots: new Set(plan.segments.map((s) => s.sceneId)).size,
    complete: lead.length === plan.segments.length + (plan.outro ? 1 : 0),
  };
  assertRenderCleanupIdle(projectId);
  if (existsSync(path)) return result;
  let build = previewBuilds.get(path);
  if (!build) {
    build = writePreview(plan, lead, path, { light }).finally(async () => {
      previewBuilds.delete(path);
      await cleanupAfterShot(projectId).catch(err => console.warn(`⚠️ Music-video shot cache cleanup failed: ${err.message}`));
    });
    previewBuilds.set(path, build);
  }
  await build;
  return result;
}

async function writePreview(plan, lead, path, { light }) {
  const jobId = randomUUID();
  const full = `${path}.${jobId}.full.mp4`;
  const partial = `${path}.${jobId}.partial.mp4`;
  try {
    await stitchSegments(plan, light ? full : partial, { segments: lead });
    if (light) {
      const encoded = await runFfmpegProcess({ bin: plan.ffmpeg, args: ['-hide_banner', '-loglevel', 'error', '-i', full,
        '-vf', "scale=-2:'min(720,ih)'", ...LIGHT_ENCODE_ARGS, '-c:a', 'copy', '-movflags', '+faststart', '-y', partial] });
      if (!encoded.ok) throw new ServerError(`The phone copy failed: ${encoded.reason}`, { status: 500, code: 'SHOT_PREVIEW_ENCODE' });
    }
    // Only the newest preview of each kind is kept.
    const variant = light ? /^preview-[0-9a-f]{32}-light\.mp4$/ : /^preview-[0-9a-f]{32}\.mp4$/;
    for (const old of await readdir(plan.dir).catch(() => [])) {
      if (variant.test(old)) await rm(join(plan.dir, old), { force: true }).catch(() => {});
    }
    await rename(partial, path);
  } finally {
    await rm(full, { force: true }).catch(() => {});
    await rm(partial, { force: true }).catch(() => {});
  }
}
