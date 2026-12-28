/** Send ordered PCM frames to the local model and retain the dry stereo return for the DAW. */
import { liveMusic } from '../../services/apiMusic.js';
import { trackAudioUrl } from '../../services/apiTracks.js';
import { uuidv4 } from '../../lib/uuid.js';
import worklet from './mrtWorklet.js?worker&url';
import { audioBufferToWav } from './daw/dawWav.js';

export const MAX_FRAMES = 7500;
export const FRAME_DURATION_SEC = 0.04;
export const MAX_DURATION_SEC = MAX_FRAMES * FRAME_DURATION_SEC;

const UNSUPPORTED_WORKLET_MESSAGE = 'This browser context does not support 48 kHz real-time audio processing. Open PortOS over HTTPS or localhost in a modern browser, then click Retry.';
const INSECURE_MIC_MESSAGE = 'Microphone capture requires a secure browser context (HTTPS or localhost). Open PortOS over HTTPS or localhost, or select a library track as the input instead.';

export function normalizeAudioError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone access was blocked. Allow microphone permission for this site in your browser settings, then click Retry.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone or audio input device was found. Connect an audio input or choose a library track as the input, then click Retry.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone is busy or could not be opened. Close other apps using the audio input, then click Retry.';
  }
  if (name === 'OverconstrainedError') {
    return 'The selected microphone does not support the required capture settings. Choose another input or a library track, then click Retry.';
  }
  if (name === 'SecurityError') {
    return INSECURE_MIC_MESSAGE;
  }
  return err?.message || 'Unable to start live accompaniment. Check your audio input and click Retry.';
}

export function decodeFrame(pcm) {
  if (pcm === '') return null; // Encoder priming.
  const bytes = Uint8Array.from(atob(pcm), char => char.charCodeAt(0));
  if (bytes.length !== 7680) throw new Error('Invalid MRT3 audio frame');
  const samples = new Int16Array(bytes.buffer);
  const buffer = new AudioBuffer({ length: 1920, sampleRate: 48000, numberOfChannels: 2 });
  for (let side = 0; side < 2; side++) {
    const channel = buffer.getChannelData(side);
    for (let i = 0; i < channel.length; i++) channel[i] = samples[i * 2 + side] / 32768;
  }
  return buffer;
}

function readAnalyserLevel(analyser, scratch) {
  if (!analyser || !scratch) return 0;
  analyser.getByteTimeDomainData(scratch);
  let sum = 0;
  for (let i = 0; i < scratch.length; i++) {
    const centered = (scratch[i] - 128) / 128;
    sum += centered * centered;
  }
  const rms = Math.sqrt(sum / scratch.length);
  return Math.min(1, rms * 2.5);
}

export function createMrtSession({ filename, role, style, offset, onState, onMetrics, finish }) {
  const ctx = new AudioContext({ sampleRate: 48000 });
  const input = ctx.createGain();
  const output = ctx.createGain();
  const accompanimentBus = ctx.createGain();
  input.connect(ctx.destination);
  accompanimentBus.connect(output);
  output.connect(ctx.destination);

  const inputAnalyser = typeof ctx.createAnalyser === 'function' ? ctx.createAnalyser() : null;
  const outputAnalyser = typeof ctx.createAnalyser === 'function' ? ctx.createAnalyser() : null;
  let inputSamples = null;
  let outputSamples = null;
  if (inputAnalyser) {
    inputAnalyser.fftSize = 256;
    inputSamples = new Uint8Array(inputAnalyser.fftSize);
  }
  if (outputAnalyser) {
    outputAnalyser.fftSize = 256;
    outputSamples = new Uint8Array(outputAnalyser.fftSize);
    accompanimentBus.connect(outputAnalyser);
  }

  const frames = [];
  let stream;
  let session;
  let stopped = false;
  let warming = false;
  let startupToken = null;
  let startAbort = null;
  let metricsTimer = null;
  let recordingStartedAt = 0;
  let next = 0;
  let queue = Promise.resolve();
  let waiting = 0;

  function emitMetrics() {
    if (stopped || !onMetrics) return;
    const frameElapsed = frames.length * FRAME_DURATION_SEC;
    const wallElapsed = recordingStartedAt ? (Date.now() - recordingStartedAt) / 1000 : 0;
    const elapsedSec = Math.min(MAX_DURATION_SEC, Math.max(frameElapsed, wallElapsed));
    const remainingSec = Math.max(0, MAX_DURATION_SEC - elapsedSec);
    onMetrics({
      elapsedSec,
      remainingSec,
      maxDurationSec: MAX_DURATION_SEC,
      frames: frames.length,
      maxFrames: MAX_FRAMES,
      inputLevel: readAnalyserLevel(inputAnalyser, inputSamples),
      accompanimentLevel: readAnalyserLevel(outputAnalyser, outputSamples),
    });
  }

  function clearMetricsTimer() {
    if (!metricsTimer) return;
    clearInterval(metricsTimer);
    metricsTimer = null;
  }

  function file() {
    const audio = new AudioBuffer({ length: frames.length * 1920, numberOfChannels: 2, sampleRate: 48000 });
    frames.forEach((frame, index) => {
      for (let side = 0; side < 2; side++) audio.copyToChannel(frame.getChannelData(side), side, index * 1920);
    });
    return new File([audioBufferToWav(audio)], 'accompaniment.wav', { type: 'audio/wav' });
  }

  async function stop(error) {
    if (stopped) return;
    stopped = true;
    const wasWarming = warming;
    const activeStartupToken = startupToken;
    clearMetricsTimer();
    startAbort?.abort();
    onState?.('stopping');
    stream?.getTracks().forEach(track => track.stop());
    await ctx.close().catch(() => {});
    if (session) await liveMusic({ action: 'stop', session }).catch(() => {});
    else if (wasWarming && activeStartupToken) {
      await liveMusic({ action: 'cancel', startupToken: activeStartupToken }).catch(() => {});
    }
    finish(frames.length ? file : null, error);
  }

  async function send(frame) {
    if (stopped) return;
    const pcm = btoa(String.fromCharCode(...new Uint8Array(frame.buffer)));
    const result = await liveMusic({ action: 'frame', session, pcm });
    waiting--;
    if (stopped) return;
    const buffer = decodeFrame(result.pcm);
    if (!buffer) return;
    frames.push(buffer);
    const player = ctx.createBufferSource();
    player.buffer = buffer;
    player.connect(accompanimentBus);
    next = Math.max(ctx.currentTime, next || ctx.currentTime + offset / 1000);
    player.start(next);
    next += buffer.duration;
    emitMetrics();
    if (frames.length >= MAX_FRAMES) await stop('Five-minute limit reached. Save the take before starting again.');
  }

  async function start() {
    onState?.('starting_audio');
    await ctx.resume();
    if (!ctx.audioWorklet || ctx.sampleRate !== 48000) throw new Error(UNSUPPORTED_WORKLET_MESSAGE);
    await ctx.audioWorklet.addModule(worklet);
    let source;
    if (filename) {
      const response = await fetch(trackAudioUrl(filename));
      if (!response.ok) throw new Error('Unable to read the selected track audio. Choose another track or try again.');
      source = ctx.createBufferSource();
      source.buffer = await ctx.decodeAudioData(await response.arrayBuffer());
      source.onended = () => { void queue.then(() => stop()); };
    } else {
      if (stopped) return;
      if (!navigator.mediaDevices?.getUserMedia) throw new Error(INSECURE_MIC_MESSAGE);
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { autoGainControl: false, echoCancellation: false, noiseSuppression: false },
        });
      } catch (err) {
        if (stopped) return;
        throw new Error(normalizeAudioError(err), { cause: err });
      }
      if (stopped) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      source = ctx.createMediaStreamSource(stream);
    }
    if (stopped) return;
    onState?.('warming_up');
    const token = uuidv4();
    startupToken = token;
    warming = true;
    startAbort = new AbortController();
    try {
      ({ session } = await liveMusic({ action: 'start', role, style, startupToken: token }, { signal: startAbort.signal }));
    } catch (err) {
      if (stopped) return;
      throw err;
    } finally {
      warming = false;
      startupToken = null;
      startAbort = null;
    }
    if (stopped) {
      await liveMusic({ action: 'stop', session }).catch(() => {});
      return;
    }
    const node = new AudioWorkletNode(ctx, 'mrt-input');
    node.port.onmessage = ({ data }) => {
      if (stopped) return;
      if (++waiting > 25) {
        void stop('MRT3 fell behind by one second. Check the host load and connection.');
        return;
      }
      queue = queue.then(() => send(data)).catch(err => stop(err.message));
    };
    source.connect(node).connect(ctx.destination);
    source.connect(input);
    if (inputAnalyser) source.connect(inputAnalyser);
    if (filename) source.start();
    recordingStartedAt = Date.now();
    onState?.('recording');
    emitMetrics();
    // biome-ignore lint/plugin/lint-no-view-interval: Local Web Audio level meter and elapsed-time tick; no I/O.
    metricsTimer = setInterval(emitMetrics, 100);
  }

  return {
    start, stop,
    mix(dry, wet) {
      input.gain.value = dry;
      output.gain.value = wet;
    },
  };
}
