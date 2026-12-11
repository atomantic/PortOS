/**
 * Media generation (image, video, audio), media job queue, sprite, GPU
 * reservation, and prompt history Socket.IO bridges.
 */
import { audioGenEvents } from '../audioGen/events.js';
import { gpuReservationEvents } from '../gpuReservation.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { getJob, getMediaJobEmitter, mediaJobEvents } from '../mediaJobQueue/index.js';
import { mediaPromptHistoryEvents } from '../mediaPromptHistory.js';
import { emitToOperators } from '../socketIo.js';
import { spriteEvents } from '../sprites/events.js';
import { videoGenEvents } from '../videoGen/events.js';

const GEN_LIFECYCLE_EVENTS = ['started', 'progress', 'completed', 'failed', 'canceled'];
const SPRITE_TAG_KEYS = ['spriteRef', 'spriteWalk', 'spriteAnimation'];

const GEN_CHANNELS = [
  [imageGenEvents, 'image-gen'],
  [videoGenEvents, 'video-gen'],
  [audioGenEvents, 'audio-gen'],
];

export function genEvtPrefix(job) {
  const emitter = getMediaJobEmitter(job.kind);
  return GEN_CHANNELS.find(([bus]) => bus === emitter)?.[1] ?? null;
}

export function setupMediaGenBridge(subscribers) {
  for (const [emitter, prefix] of GEN_CHANNELS) {
    for (const event of GEN_LIFECYCLE_EVENTS) {
      emitter.on(event, (data) => {
        const job = data?.generationId && getJob(data.generationId);
        if (job) {
          if (job.status !== 'running' || job.terminating || (event !== 'started' && event !== 'progress')) return;
          // The queue already announced running. Keep runner timing/step metadata on progress.
          emitToOperators(`${prefix}:progress`, data);
          return;
        }
        emitToOperators(`${prefix}:${event}`, data);
      });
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

  // A busy accelerator can requeue and promote the same live row again.
  const announcedStarts = new WeakSet();
  // The queue announces the committed outcome after local finishing and verification.
  for (const event of ['started', 'completed', 'failed', 'canceled']) {
    mediaJobEvents.on(event, (job) => {
      const prefix = genEvtPrefix(job);
      if (!prefix || !job.id) return;
      if (event === 'started') {
        if (announcedStarts.has(job)) return;
        announcedStarts.add(job);
      }
      const payload = event === 'completed' ? job.result : event === 'failed' ? { error: job.error } : {};
      const frame = { ...payload, generationId: job.id };
      if ((event === 'failed' || event === 'canceled') && job.result?.results) frame.results = job.result.results;
      emitToOperators(`${prefix}:${event}`, frame);
    });
  }
}
