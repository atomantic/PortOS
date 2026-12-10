/**
 * Render a Grok video longer than one clip by chaining 15-second clips.
 *
 * Clip N+1 starts from clip N's last frame. The stitch is the queue job the
 * caller is waiting on. The part clips stay hidden in history.
 */

import { randomUUID } from 'crypto';
import { resolveGalleryImage } from '../../lib/fileUtils.js';
import { videoGenEvents } from './events.js';
import { extractLastFrame } from './frameExtraction.js';
import { stitchVideos } from './stitchVideos.js';

const CONTINUE = 'Continue from the starting frame, which is the previous clip\'s last frame. Do not reset the scene.';

function waitForClip(jobId) {
  let settled = false;
  let onDone = () => {};
  let onFail = () => {};
  const promise = new Promise((resolve, reject) => {
    const finish = (err, event) => {
      if (settled) return;
      settled = true;
      videoGenEvents.off('completed', onDone);
      videoGenEvents.off('failed', onFail);
      if (err) reject(err);
      else resolve(event);
    };
    onDone = (event) => {
      if (event?.generationId === jobId) finish(null, event);
    };
    onFail = (event) => {
      if (event?.generationId === jobId) finish(new Error(event?.error || 'Grok clip failed'));
    };
    videoGenEvents.on('completed', onDone);
    videoGenEvents.on('failed', onFail);
  });
  promise.cancel = () => {
    if (settled) return;
    settled = true;
    videoGenEvents.off('completed', onDone);
    videoGenEvents.off('failed', onFail);
  };
  return promise;
}

/**
 * @param {object} params parent Grok job, including chainDurations and jobId
 * @param {(clip: object) => Promise<unknown>} renderClip one clip, with no chain
 */
export async function runGrokDurationChain(params, renderClip, {
  extractFrame = extractLastFrame,
  stitch = stitchVideos,
  framePath = resolveGalleryImage,
} = {}) {
  const chain = params.chainDurations;
  const parentId = params.jobId || randomUUID();
  const childIds = [];
  let sourceImagePath = params.sourceImagePath || null;
  const onActivity = (event) => {
    if (childIds.includes(event?.generationId)) videoGenEvents.emit('activity', { generationId: parentId });
  };
  videoGenEvents.on('activity', onActivity);
  try {
    for (let index = 0; index < chain.length; index += 1) {
      const jobId = randomUUID();
      childIds.push(jobId);
      const pending = waitForClip(jobId);
      const { chainDurations: _chain, jobId: _parent, ...rest } = params;
      try {
        await renderClip({
          ...rest,
          jobId,
          duration: chain[index],
          sourceImagePath,
          hidden: true,
          prompt: index === 0 || !params.prompt ? params.prompt : `${params.prompt}\n\n${CONTINUE}`,
        });
        await pending;
      } catch (err) {
        pending.cancel();
        throw err;
      }
      if (index < chain.length - 1) {
        const frame = await extractFrame(jobId);
        const next = frame?.filename ? framePath(frame.filename) : null;
        if (!next) throw new Error('Could not use the previous Grok clip as the next starting frame');
        sourceImagePath = next;
      }
    }
    const stitched = await stitch(childIds, {
      id: parentId,
      promptOverride: params.prompt || null,
      filenamePrefix: 'grok',
      historyKey: 'chainedFrom',
    });
    videoGenEvents.emit('completed', {
      generationId: parentId,
      filename: stitched.filename,
      path: `/data/videos/${stitched.filename}`,
      thumbnail: stitched.thumbnail,
    });
    return stitched;
  } catch (err) {
    // The queue settles from this event. Rejecting too would fail the job twice.
    videoGenEvents.emit('failed', { generationId: parentId, error: err?.message || 'Grok chain failed' });
    return null;
  } finally {
    videoGenEvents.off('activity', onActivity);
  }
}
