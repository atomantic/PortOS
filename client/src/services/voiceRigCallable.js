/** Observe a bounded window of scheduled assistant speech and sample learned mouth poses without delaying playback. */
import { callableMouthPose } from '../lib/voiceRigCallablePose.js';
import { createCallableSandboxWorker } from './voiceRigCallableSandbox.js';
import { deviceTimeMs } from './voicePlaybackReference.js';

// A bounded side channel: one inference request at a time and no utterance
// copy. A slow or unavailable model loses visual frames, never audio.
const LOOKAHEAD_S = .12;
const CHUNK_S = .08;
const CATCHUP_S = .12;
const MAX_FRAME_AGE_S = .055;
const CLOCK_JUMP_MS = 250;
const MAX_FRAMES = 50;
const WORKER_STALL_MS = 2000;
const WORKER_INIT_TIMEOUT_MS = 30000;

function mono(buffer, start, count) {
  if (!(buffer.numberOfChannels > 0 && buffer.numberOfChannels <= 32)) throw new Error('Unsupported speech channels');
  const pcm = new Float32Array(count);
  const channel = new Float32Array(count);
  for (let c = 0; c < buffer.numberOfChannels; c += 1) {
    buffer.copyFromChannel(channel, c, start);
    for (let i = 0; i < count; i += 1) pcm[i] += channel[i] / buffer.numberOfChannels;
  }
  if (!pcm.every(Number.isFinite)) throw new Error('Invalid PCM');
  return pcm;
}

const startWorker = createCallableSandboxWorker;

export function createVoiceRigCallable({ createWorker = startWorker, now = () => performance.now() } = {}) {
  const createdAt = now();
  let worker;
  let ready = false;
  let closed = false;
  let epoch = 0;
  let pending = null;
  let reply;
  let rate;
  let streamStart;
  let fedUntil;
  let lastContextTime;
  let lastDeviceOffset;
  let frames = [];

  const reset = () => {
    epoch += 1;
    reply = rate = streamStart = fedUntil = lastContextTime = lastDeviceOffset = undefined;
    frames = [];
    // Keep the old request in flight until its acknowledgement. A reset cannot
    // create additional queued work; the next request carries the new epoch.
  };
  const close = () => {
    reset();
    closed = true;
    pending = null;
    ready = false;
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      worker = null;
    }
  };
  try {
    worker = createWorker();
    worker.onerror = worker.onmessageerror = close;
    worker.onmessage = ({ data }) => {
      if (closed) return;
      if (data?.event === 'ready') { ready = true; return; }
      if (data?.event === 'failed') { close(); return; }
      if (data?.event !== 'result' || !pending || data.epoch !== pending.epoch) return;
      const completed = pending;
      pending = null;
      if (data.epoch !== epoch || !Array.isArray(data.frames) || data.frames.length > 8) return;
      for (const frame of data.frames) {
        if (!Number.isFinite(frame?.at) || frame.at < streamStart - .001 || frame.at > completed.end + .04
          || frame.at <= (frames.at(-1)?.at ?? -Infinity)) continue;
        const pose = callableMouthPose(frame.weights);
        if (pose) frames.push({ at: frame.at, pose });
      }
      if (frames.length > MAX_FRAMES) frames = frames.slice(-MAX_FRAMES);
    };
  } catch { close(); }

  const clock = context => {
    const time = context.currentTime;
    const wall = now();
    if (!Number.isFinite(time) || context.state !== 'running') return null;
    const device = deviceTimeMs(context, time);
    const offset = device == null ? 0 : device - wall;
    if (!Number.isFinite(offset) || Math.abs(offset) > 1000) { reset(); return null; }
    if ((lastContextTime !== undefined && time < lastContextTime)
      || (lastDeviceOffset !== undefined && Math.abs(offset - lastDeviceOffset) > CLOCK_JUMP_MS)) reset();
    lastContextTime = time;
    lastDeviceOffset = offset;
    return { time, audible: time - offset / 1000, wall };
  };

  function usable() {
    if (!ready && !closed && now() - createdAt > WORKER_INIT_TIMEOUT_MS) close();
    return !closed && ready;
  }

  function pump(clips, context) {
    if (!usable()) return;
    const timing = clock(context);
    if (!timing) { reset(); return; }
    const { time, wall, audible } = timing;
    if (pending) {
      if (wall - pending.sent > WORKER_STALL_MS) close();
      return;
    }
    // Realtime sources are scheduled in order, and completed sources disappear
    // from clips. Retain only poses for device-latency tails, not the PCM.
    for (const clip of clips) {
      const { at, buffer, reply: id } = clip;
      if (!Number.isFinite(at) || !buffer?.copyFromChannel) continue;
      const end = at + buffer.duration;
      if (end <= (fedUntil ?? time - CATCHUP_S) + .000001) continue;
      if (at >= time + LOOKAHEAD_S) break;
      const newStream = fedUntil === undefined || fedUntil < time - CATCHUP_S || reply !== id || rate !== buffer.sampleRate
        || at > fedUntil + 1 / buffer.sampleRate + .000001;
      // Do not replace the previous reply's remaining speaker frames with a
      // future reply. Starting late simply uses the baseline until ready.
      if (newStream && fedUntil !== undefined && audible < at) return;
      const start = newStream ? Math.max(at, time - CATCHUP_S) : Math.max(at, fedUntil);
      const offset = Math.max(0, Math.round((start - at) * buffer.sampleRate));
      const count = Math.min(buffer.length - offset, Math.floor(CHUNK_S * buffer.sampleRate),
        Math.floor((time + LOOKAHEAD_S - at) * buffer.sampleRate) - offset);
      if (!(count > 0) || !Number.isInteger(buffer.sampleRate) || buffer.sampleRate < 8000 || buffer.sampleRate > 192000) continue;
      try {
        const pcm = mono(buffer, offset, count);
        const startsAt = at + offset / buffer.sampleRate;
        if (newStream) {
          reset();
          reply = id;
          rate = buffer.sampleRate;
          streamStart = startsAt;
        }
        fedUntil = at + (offset + count) / rate;
        pending = { epoch, end: fedUntil, sent: wall };
        worker.postMessage({ event: 'pcm', epoch, at: startsAt, rate, samples: pcm }, [pcm.buffer]);
      } catch { close(); }
      break;
    }
  }

  return {
    pump, reset, close,
    sample(clips, context) {
      if (!usable()) return null;
      const timing = clock(context);
      if (!timing) { reset(); return null; }
      pump(clips, context);
      const target = timing.audible;
      while (frames.length > 1 && frames[1].at <= target) frames.shift();
      const frame = frames[0];
      return frame && frame.at <= target && target - frame.at <= MAX_FRAME_AGE_S ? frame.pose : null;
    },
  };
}
