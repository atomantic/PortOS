/**
 * Render a Grok video longer than one clip by chaining clips (lib/grokVideoClip.js plans them).
 *
 * Clip N+1 starts from clip N's last frame. The stitch is the queue job the
 * caller is waiting on. The part clips stay hidden in history. Each clip's
 * status reaches the parent job as "Clip N of M".
 */

import { randomUUID } from 'node:crypto';
import { resolveGalleryImage, unlinkGuarded } from '../../lib/fileUtils.js';
import { carriedPromptAdditions, promptAddition } from '../../lib/modelInput.js';
import { videoGenEvents } from './events.js';
import { extractLastFrame } from './frameExtraction.js';
import { CLOUD_RENDER_PHASE } from './generateVideoHelpers.js';
import { stitchVideos } from './stitchVideos.js';

const CONTINUE = promptAddition(
  'continue-clip', 'Continue from the previous clip',
  'Continue from the starting frame, which is the previous clip\'s last frame. Do not reset the scene.',
);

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

// Chains in flight, by parent job id, so a cancel of the job the queue holds
// reaches the clip rendering now and stops the chain before its next clip.
const activeChains = new Map();

/**
 * Cancel a chained Grok job. Returns null when `jobId` is not a chain, so the
 * caller falls through to its single-clip cancel.
 * @param {string} jobId
 * @param {(clipId: string) => unknown} cancelClip
 */
export function cancelGrokChain(jobId, cancelClip) {
  const chain = activeChains.get(jobId);
  if (!chain) return null;
  chain.canceled = true;
  if (chain.clipId) cancelClip(chain.clipId);
  return true;
}

/**
 * Cancel every chained Grok job, including ones between clips (frame
 * extraction, stitching) that have no child process for a global cancel to find.
 * @param {(clipId: string) => unknown} cancelClip
 * @returns {boolean} true when at least one chain was canceled
 */
export function cancelAllGrokChains(cancelClip) {
  for (const chain of activeChains.values()) {
    chain.canceled = true;
    if (chain.clipId) cancelClip(chain.clipId);
  }
  return activeChains.size > 0;
}

const CHAIN_INPUT_KEYS = ['chainDurations', 'jobId', 'uploadedTempPath', 'uploadedTempPaths'];
// Inputs that build clip 1's first frame. Later clips animate the previous
// clip's last frame, so a storyboard panel or start-frame layout must not
// rebuild it. Cast references stay: they keep likeness across clips.
const FIRST_CLIP_ONLY_KEYS = ['guidanceImagePath', 'referenceImagePaths', 'startFrameLayout'];

const omit = (source, keys) => Object.fromEntries(Object.entries(source).filter(([key]) => !keys.includes(key)));

/** What PortOS adds to the prompt of every clip after the first. A job without a prompt gets none. */
export const laterClipAdditions = (params) => (params.prompt ? [CONTINUE] : []);

/**
 * What clip `index` of a chain renders. The preview uses it too, so it shows the text each clip sends.
 * @param {object} params parent Grok job, including chainDurations
 * @param {number} index
 * @param {string|null} sourceImagePath the job's own start frame, then the previous clip's last frame
 */
export function grokChainClip(params, index, sourceImagePath) {
  const clip = { ...omit(params, CHAIN_INPUT_KEYS), duration: params.chainDurations[index], sourceImagePath };
  if (index === 0) return clip;
  const added = laterClipAdditions(params);
  return {
    ...omit(clip, FIRST_CLIP_ONLY_KEYS),
    prompt: added.length ? [params.prompt, ...added.map(({ text }) => text)].join('\n\n') : params.prompt,
    promptAdditions: [...carriedPromptAdditions(params), ...added],
  };
}

/**
 * @param {object} params parent Grok job, including chainDurations and jobId
 * @param {(clip: object) => Promise<unknown>} renderClip one clip, with no chain
 */
export async function runGrokDurationChain(params, renderClip, {
  extractFrame = extractLastFrame,
  stitch = stitchVideos,
  framePath = resolveGalleryImage,
  removeTemp = unlinkGuarded,
} = {}) {
  const chain = params.chainDurations;
  const parentId = params.jobId || randomUUID();
  const childIds = [];
  const state = { canceled: false, clipId: null };
  activeChains.set(parentId, state);
  let sourceImagePath = params.sourceImagePath || null;
  const status = (message, phase = CLOUD_RENDER_PHASE.RENDER) => {
    videoGenEvents.emit('status', { generationId: parentId, message, phase });
  };
  const progress = (value) => videoGenEvents.emit('progress', { generationId: parentId, progress: value });
  const clipLabel = (index) => `Clip ${index + 1} of ${chain.length}`;
  const onActivity = (event) => {
    if (childIds.includes(event?.generationId)) videoGenEvents.emit('activity', { generationId: parentId });
  };
  // Each clip's own status line reaches the parent job, labeled with its place in the chain.
  const onStatus = (event) => {
    const index = childIds.indexOf(event?.generationId);
    if (index >= 0 && event.message) status(`${clipLabel(index)} · ${event.message}`, event.phase);
  };
  videoGenEvents.on('activity', onActivity);
  videoGenEvents.on('status', onStatus);
  const assertLive = () => {
    if (state.canceled) throw new Error('Render canceled');
  };
  try {
    for (let index = 0; index < chain.length; index += 1) {
      assertLive();
      const jobId = randomUUID();
      childIds.push(jobId);
      state.clipId = jobId;
      progress(index / chain.length);
      status(clipLabel(index), CLOUD_RENDER_PHASE.SUBMIT);
      const pending = waitForClip(jobId);
      try {
        await renderClip({ ...grokChainClip(params, index, sourceImagePath), jobId, hidden: true });
        await pending;
      } catch (err) {
        pending.cancel();
        throw err;
      }
      state.clipId = null;
      if (index < chain.length - 1) {
        assertLive();
        const frame = await extractFrame(jobId);
        const next = frame?.filename ? framePath(frame.filename) : null;
        if (!next) throw new Error('Could not use the previous Grok clip as the next starting frame');
        sourceImagePath = next;
      }
    }
    assertLive();
    progress(0.97);
    status(`Joining ${chain.length} clips`, CLOUD_RENDER_PHASE.FETCH);
    const stitched = await stitch(childIds, {
      id: parentId,
      promptOverride: params.prompt || null,
      filenamePrefix: 'grok',
      historyKey: 'chainedFrom',
      laterClipAdditions: laterClipAdditions(params),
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
    activeChains.delete(parentId);
    videoGenEvents.off('activity', onActivity);
    videoGenEvents.off('status', onStatus);
    // The chain owns the staged uploads: every clip may read them, so none of
    // the clips removes them. ENOENT means already gone.
    const temps = [params.uploadedTempPath, ...(params.uploadedTempPaths || [])].filter(Boolean);
    await Promise.allSettled(temps.map((path) => Promise.resolve().then(() => removeTemp(path))));
  }
}
