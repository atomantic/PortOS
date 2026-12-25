/**
 * Observe assistant output without owning or delaying its audio path.
 *
 * AudioWorklet resources are loaded only for the active rigged portrait. The
 * normal and realtime transports register sinks, never microphone inputs.
 */
import { NEUTRAL_RIG_POSE, weightsForViseme } from '../lib/voiceRigMotion.js';

const ROOT = '/voice-rig/head-audio';
const records = new Set();
const listeners = new Set();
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
  record.generation += 1;
  record.pose = null;
  if (record.node) {
    record.node.port.onmessage = null;
    try { record.source.disconnect(record.node); } catch { /* already disconnected */ }
    try { record.node.disconnect(); } catch { /* already disconnected */ }
    record.node = null;
  }
}

async function attach(record) {
  if (record.node || record.pending || !listeners.size || !record.context?.audioWorklet
    || typeof AudioWorkletNode !== 'function') return;
  record.pending = true;
  const generation = record.generation;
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
    const node = new AudioWorkletNode(record.context, 'headworklet', {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
      channelInterpretation: 'speakers', outputChannelCount: [],
    });
    record.node = node;
    node.port.postMessage({ event: 'model', model });
    node.port.postMessage({ event: 'start' });
    node.port.onmessage = ({ data }) => {
      if (generation !== record.generation || record.node !== node) return;
      if (data?.event === 'viseme') {
        record.pose = weightsForViseme(data.viseme);
        record.updated = performance.now();
      } else if (data?.event === 'ended' || data?.event === 'end') record.pose = null;
      else return;
      emitPose();
    };
    record.source.connect(node);
  } catch {
    // Unsupported browser or missing assets: audio is never connected through
    // the observer. The avatar stays neutral; the call continues normally.
    disconnect(record);
  } finally {
    record.pending = false;
    if (generation !== record.generation && records.has(record) && listeners.size && !record.node) {
      // A subscriber may have arrived while the old attach was pending.
      if (record.retryAfterPending) { record.retryAfterPending = false; void attach(record); }
    }
  }
}

export function registerVoiceRigOutput(context, source) {
  if (!context || !source) return noop;
  const record = { context, source, node: null, pose: null, updated: 0, generation: 0, pending: false };
  records.add(record);
  void attach(record);
  return () => {
    records.delete(record);
    disconnect(record);
    emitPose();
  };
}

export function subscribeVoiceRigSpeech(listener) {
  listeners.add(listener);
  listener(NEUTRAL_RIG_POSE);
  for (const record of records) {
    if (record.pending) record.retryAfterPending = true;
    else void attach(record);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) for (const record of records) disconnect(record);
  };
}

/** Invalidation on actual interrupt/hangup; an old callback cannot reopen a mouth. */
export function resetVoiceRigOutput(source) {
  for (const record of records) {
    if (source && record.source !== source) continue;
    disconnect(record);
    if (record.pending) record.retryAfterPending = true;
    else void attach(record);
  }
  emitPose();
}
