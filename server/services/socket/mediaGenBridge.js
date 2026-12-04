/**
 * Media generation (image, video, audio), media job queue, sprite, GPU
 * reservation, and prompt history Socket.IO bridges.
 */
import { audioGenEvents } from '../audioGen/events.js';
import { gpuReservationEvents } from '../gpuReservation.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { mediaJobEvents } from '../mediaJobQueue/index.js';
import { mediaPromptHistoryEvents } from '../mediaPromptHistory.js';
import { emitToOperators, getIo } from '../socketIo.js';
import { spriteEvents } from '../sprites/events.js';
import { videoGenEvents } from '../videoGen/events.js';

const GEN_LIFECYCLE_EVENTS = ['started', 'progress', 'completed', 'failed'];
const SPRITE_TAG_KEYS = ['spriteRef', 'spriteWalk', 'spriteAnimation'];

// Map a media-job kind to its gen-event namespace prefix. image/video/audio
// jobs drive per-job spinners/toasts and have `*-gen:*` consumers; the shared
// media queue also runs `training` (LoRA) jobs, which have their own UI and NO
// `*-gen:*` listener — so they must NOT be forwarded onto the image channel
// (returning null skips them) rather than falling through to `image-gen:*`.
export function genEvtPrefix(job) {
  if (
    job.kind === 'video'
    || ((job.kind === 'video-upscale' || job.kind === 'video-erase') && job.params?.musicVideo?.sceneId)
  ) {
    return 'video-gen';
  }
  if (job.kind === 'image') return 'image-gen';
  if (job.kind === 'audio') return 'audio-gen';
  return null;
}

export function setupMediaGenBridge(subscribers) {
  for (const [emitter, prefix] of [
    [imageGenEvents, 'image-gen'],
    [videoGenEvents, 'video-gen'],
    [audioGenEvents, 'audio-gen'],
  ]) {
    for (const event of GEN_LIFECYCLE_EVENTS) {
      emitter.on(event, (data) => emitToOperators(`${prefix}:${event}`, data));
    }
  }

  videoGenEvents.on('continuity-report', (data) => emitToOperators('continuity:report', data));

  spriteEvents.on('changed', ({ recordId }) => {
    emitToOperators('sprites:changed', { recordId });
  });

  // Queue lifecycle events carry the persisted job's routing tags. Generation
  // transport events can precede the queue's terminal state, so do not use them.
  for (const event of ['enqueued', 'started', 'completed', 'failed', 'canceled']) {
    mediaJobEvents.on(event, (job) => {
      for (const tagKey of SPRITE_TAG_KEYS) {
        const recordId = job.params?.[tagKey]?.recordId;
        if (recordId) emitToOperators('sprites:jobs-changed', { recordId, kind: job.kind, tagKey });
      }
    });
  }

  mediaJobEvents.on('reference-sheet:changed', ({ universeId, entryId, jobId, variant, status }) => {
    emitToOperators('reference-sheet:changed', { universeId, entryId, jobId, variant, status });
  });
  mediaJobEvents.on('progress', ({ id, startedAt, progress, statusMsg, etaMs }) => {
    subscribers.broadcast('media-jobs', 'media-jobs:progress', { id, startedAt, progress, statusMsg, etaMs });
  });
  gpuReservationEvents.on('changed', () => {
    emitToOperators('media:gpu-reservation:changed', {});
  });
  mediaJobEvents.on('changed', () => {
    emitToOperators('media-jobs:changed', {});
  });
  mediaPromptHistoryEvents.on('changed', () => {
    emitToOperators('media-prompt-history:changed', {});
  });

  // Bridge media-job cancellation and pre-start failure onto `*-gen:canceled`
  // / `*-gen:failed` keyed by `generationId` (#1791, #1799) so queued or
  // early-failing jobs clear per-scene spinners uniformly across consumers.
  mediaJobEvents.on('canceled', (job) => {
    if (!getIo() || !job?.id) return;
    const prefix = genEvtPrefix(job);
    if (!prefix) return;
    emitToOperators(`${prefix}:canceled`, { generationId: job.id });
  });

  mediaJobEvents.on('failed', (job) => {
    if (!getIo() || !job?.id) return;
    const prefix = genEvtPrefix(job);
    if (!prefix) return;
    emitToOperators(`${prefix}:failed`, { generationId: job.id, error: job.error });
  });
}
