/**
 * Observe assistant output without owning or delaying its audio path.
 *
 * AudioWorklet resources are loaded only for the active rigged portrait. The
 * normal and realtime transports register sinks, never microphone inputs.
 */
import { NEUTRAL_RIG_POSE, weightsForViseme } from '../lib/voiceRigMotion.js';
import { createVoiceRigSpectrum } from '../lib/voiceRigSpectrum.js';
import { deviceTimeMs } from './voicePlaybackReference.js';
import { rmsLevel } from '../lib/callAudioBridge.js';
import { createVoiceRigCallable } from './voiceRigCallable.js';

const ROOT = '/voice-rig/head-audio';
const records = new Set();
const listeners = new Set();
const callableListeners = new Set();
const worklets = new WeakMap();
let modelPromise;

// The pinned upstream float32 prototypes are serialized as readable JSON so
// reviews can inspect the data rather than accepting an opaque binary.
export function decodeHeadAudioModel(rows) {
  if (!Array.isArray(rows) || rows.length !== 39) throw new Error('Invalid speech analysis model size');
  return rows.map(row => {
    if (!Number.isInteger(row.group) || row.group < 0 || row.group > 255
      || !Number.isInteger(row.viseme) || row.viseme < 0 || row.viseme >= 15
      || !Array.isArray(row.mu) || row.mu.length !== 12 || !row.mu.every(Number.isFinite)
      || !Array.isArray(row.sigmaInvLower) || row.sigmaInvLower.length !== 78
      || !row.sigmaInvLower.every(Number.isFinite)) throw new Error('Invalid speech analysis weights');
    return { group: row.group, viseme: row.viseme, mu: Float32Array.from(row.mu), sigmaInvLower: Float32Array.from(row.sigmaInvLower) };
  });
}

const loadModel = () => modelPromise ??= fetch(`${ROOT}/model-en-mixed.json`, { credentials: 'same-origin' })
  .then((response) => {
    if (!response.ok) throw new Error('Speech analysis model unavailable');
    return response.json();
  })
  .then(decodeHeadAudioModel)
  .catch((error) => { modelPromise = undefined; throw error; });
const noop = () => {};

function emitPose() {
  let active;
  for (const record of records) {
    if (record.pose && (!active || record.updated > active.updated)) active = record;
  }
  for (const listener of listeners) {
    try { listener(active?.pose || NEUTRAL_RIG_POSE); } catch { /* An observer never owns voice playback. */ }
  }
}

function disconnect(record) {
  record.callable?.reset();
  record.generation += 1;
  record.pending = false;
  record.pose = null;
  record.samples = null;
  record.spectrum = null;
  record.frames.length = 0;
  if (record.node) {
    if (record.node.port) {
      record.node.port.onmessage = null;
      record.node.onprocessorerror = null;
    }
    try { record.source.disconnect(record.node); } catch { /* already disconnected */ }
    try { record.node.disconnect(); } catch { /* already disconnected */ }
    record.node = null;
  }
}

// Plain HTTP clients can play Web Audio without AudioWorklet. Keep the mouth
// responsive there, and when the optional classifier fails, using a parallel
// level tap. Only the visible portrait's frame loop samples it.
function attachFallback(record, generation) {
  if (generation !== record.generation) return;
  const speaking = Boolean(record.pose);
  disconnect(record);
  try {
    if (record.context.createAnalyser) {
      const analyser = record.context.createAnalyser();
      analyser.fftSize = 1024;
      record.samples = new Float32Array(analyser.fftSize);
      record.node = analyser;
      record.source.connect(analyser);
    }
  } catch { disconnect(record); }
  if (speaking && !record.clips) emitPose();
}

function sampleLevel(record) {
  if (!record.samples) return 0;
  try {
    record.node.getFloatTimeDomainData(record.samples);
    return rmsLevel(record.samples);
  } catch {
    disconnect(record);
    return 0;
  }
}

// The transports own the sources and release each one on completion. Keep
// their schedule, never a second copy of an utterance or an audio timer.
export function trackVoiceRigBuffer(output, source, at, reply = source) {
  const buffer = source.buffer;
  if (!buffer?.copyFromChannel || !Number.isFinite(at)) return noop;
  for (const record of records) {
    if (record.source !== output) continue;
    // Realtime explicitly creates 24 kHz buffers even if the output device
    // uses a different sample rate. Decoded TTS uses the context rate.
    if (record.rate !== buffer.sampleRate) {
      record.rate = buffer.sampleRate;
      record.spectrum = null;
    }
    record.clips ??= new Map();
    record.clips.set(source, { at, buffer, reply });
    if (source.element) {
      record.element = source.element;
      record.frames.length = 0;
      record.callable?.reset();
    }
    if (!record.element && record.source.gain?.value !== 0) record.callable?.pump(record.clips.values(), record.context);
    return () => {
      if (record.clips.delete(source) && source.element) record.element = null;
    };
  }
  return noop;
}

// The device may present sound well after Web Audio renders it (Bluetooth).
// Hold only the corresponding poses, including the tail of completed packets.
// Cap history if an output clock stalls or reports an invalid delay.
function speakerPose(record, time, pose) {
  const { context, frames } = record;
  const when = deviceTimeMs(context, time);
  const now = performance.now();
  if (!(when > now) || when - now > 1000) {
    frames.length = 0;
    return pose;
  }
  if (pose !== NEUTRAL_RIG_POSE || frames.at(-1)?.pose !== NEUTRAL_RIG_POSE) {
    frames.push({ when, pose });
  }
  while (frames.length > 180 || (frames.length > 1 && frames[1].when <= now)) frames.shift();
  if (frames[0].when > now) return NEUTRAL_RIG_POSE;
  const current = frames[0].pose;
  if (current === NEUTRAL_RIG_POSE) frames.shift();
  return current;
}

export function sampleVoiceRigSpeech() {
  if (!listeners.size) return NEUTRAL_RIG_POSE;
  let active;
  let level = 0;
  for (const record of records) {
    const { element, context } = record;
    const silent = element ? element.paused || element.muted || element.volume === 0
      : context.state !== 'running' || record.source.gain?.value === 0;
    if (silent) {
      record.frames.length = 0;
      continue;
    }
    if (record.clips) {
      if (!record.clips.size && !record.frames.length) continue;
      try {
        record.spectrum ??= createVoiceRigSpectrum(record.rate);
        const time = (element || context).currentTime;
        const hint = !element && performance.now() - record.updated < 200 ? record.pose : null;
        const target = record.spectrum(record.clips.values(), time, hint);
        const pose = element ? target : speakerPose(record, time, target);
        if (pose !== NEUTRAL_RIG_POSE) return pose;
        continue;
      } catch {
        // A buffer may be unavailable. Use the parallel tap for this clip.
      }
    }
    level = Math.max(level, sampleLevel(record));
    if (record.pose && (!active || record.updated > active.updated)) active = record;
  }
  if (active && performance.now() - active.updated < 200) return active.pose;
  // Gate the noise floor and cap opening at the driver's widest vowel.
  return level > .005 ? { jaw_drop: Math.min(.57, (level - .005) * 4) } : NEUTRAL_RIG_POSE;
}

// Null means use the existing driver. An actual all-zero learned mouth pose is
// a valid closure, not an absent result. HTML media fallback remains baseline.
export function sampleVoiceRigCallableSpeech() {
  if (!callableListeners.size) return null;
  for (const record of records) {
    if (!record.callable) continue;
    if (record.element || record.context.state !== 'running' || record.source.gain?.value === 0) {
      record.callable.reset();
      continue;
    }
    const pose = record.callable.sample(record.clips?.values() ?? [], record.context);
    if (pose !== null) return pose;
  }
  return null;
}

async function attach(record) {
  if (record.node || record.pending || !listeners.size) return;
  const generation = record.generation;
  if (!record.context.audioWorklet || typeof AudioWorkletNode !== 'function') {
    attachFallback(record, generation);
    return;
  }
  record.pending = true;
  try {
    let worklet = worklets.get(record.context);
    if (!worklet) {
      worklet = record.context.audioWorklet.addModule(`${ROOT}/headworklet.mjs`).catch(error => {
        worklets.delete(record.context); throw error;
      });
      worklets.set(record.context, worklet);
    }
    const [, model] = await Promise.all([worklet, loadModel()]);
    if (!records.has(record) || !listeners.size || generation !== record.generation) return;
    record.pending = false;
    const node = new AudioWorkletNode(record.context, 'headworklet', {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
      channelInterpretation: 'speakers', outputChannelCount: [],
    });
    record.node = node;
    node.onprocessorerror = () => attachFallback(record, generation);
    node.port.postMessage({ event: 'model', model });
    node.port.postMessage({ event: 'start' });
    node.port.onmessage = ({ data }) => {
      if (generation !== record.generation || record.node !== node) return;
      if (data?.event === 'viseme') {
        record.pose = weightsForViseme(data.viseme);
        record.updated = performance.now();
      } else if (data?.event === 'ended' || data?.event === 'end') record.pose = null;
      else return;
      // With a playback clock, a late worklet end is only the end of a
      // consonant hint. It must not reset a vowel already on the screen.
      if (!record.clips) emitPose();
    };
    record.source.connect(node);
  } catch {
    attachFallback(record, generation);
  }
}

export function registerVoiceRigOutput(context, source) {
  if (!context || !source) return noop;
  const record = { context, source, frames: [], node: null, samples: null, pose: null, updated: 0, generation: 0, pending: false };
  records.add(record);
  if (callableListeners.size) record.callable = createVoiceRigCallable();
  void attach(record);
  return () => {
    records.delete(record);
    record.callable?.close();
    record.clips?.clear();
    disconnect(record);
    emitPose();
  };
}

export function subscribeVoiceRigSpeech(listener, { driver } = {}) {
  listeners.add(listener);
  if (driver === 'callable-tiny') {
    callableListeners.add(listener);
    for (const record of records) record.callable ??= createVoiceRigCallable();
  }
  listener(NEUTRAL_RIG_POSE);
  for (const record of records) void attach(record);
  return () => {
    listeners.delete(listener);
    callableListeners.delete(listener);
    if (!callableListeners.size) for (const record of records) {
      record.callable?.close();
      record.callable = null;
    }
    if (!listeners.size) for (const record of records) disconnect(record);
  };
}

/** Invalidation on actual interrupt/hangup; an old callback cannot reopen a mouth. */
export function resetVoiceRigOutput(source, stoppedSources) {
  for (const record of records) {
    if (source && record.source !== source) continue;
    if (stoppedSources) {
      for (const stopped of stoppedSources) record.clips?.delete(stopped);
    } else {
      record.clips?.clear();
      record.element = null;
    }
    disconnect(record);
    void attach(record);
  }
  emitPose();
}

// A successful optional setup can be used immediately without restarting audio.
export function reloadVoiceRigCallable() {
  if (!callableListeners.size) return;
  for (const record of records) {
    record.callable?.close();
    record.callable = createVoiceRigCallable();
  }
}
