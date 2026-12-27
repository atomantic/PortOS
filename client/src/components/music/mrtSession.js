/** Send ordered PCM frames to the local model and retain the dry stereo return for the DAW. */
import { liveMusic } from '../../services/apiMusic.js';
import { trackAudioUrl } from '../../services/apiTracks.js';
import worklet from './mrtWorklet.js?worker&url';
import { audioBufferToWav } from './daw/dawWav.js';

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

export function createMrtSession({ filename, role, style, offset, finish }) {
  const ctx = new AudioContext({ sampleRate: 48000 });
  const input = ctx.createGain();
  const output = ctx.createGain();
  input.connect(ctx.destination);
  output.connect(ctx.destination);
  const frames = [];
  let stream;
  let session;
  let stopped = false;
  let next = 0;
  let queue = Promise.resolve();
  let waiting = 0;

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
    stream?.getTracks().forEach(track => track.stop());
    await ctx.close().catch(() => {});
    if (session) await liveMusic({ action: 'stop', session }).catch(() => {});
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
    player.connect(output);
    next = Math.max(ctx.currentTime, next || ctx.currentTime + offset / 1000);
    player.start(next);
    next += buffer.duration;
    if (frames.length >= 7500) await stop('Five-minute limit reached. Save the take before starting again.');
  }

  async function start() {
    await ctx.resume();
    if (!ctx.audioWorklet || ctx.sampleRate !== 48000) throw new Error('Use HTTPS or localhost with 48 kHz AudioWorklet support.');
    await ctx.audioWorklet.addModule(worklet);
    let source;
    if (filename) {
      const response = await fetch(trackAudioUrl(filename));
      if (!response.ok) throw new Error('Unable to read track audio.');
      source = ctx.createBufferSource();
      source.buffer = await ctx.decodeAudioData(await response.arrayBuffer());
      source.onended = () => { void queue.then(() => stop()); };
    } else {
      if (stopped) return;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { autoGainControl: false, echoCancellation: false, noiseSuppression: false },
      });
      if (stopped) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      source = ctx.createMediaStreamSource(stream);
    }
    if (stopped) return;
    ({ session } = await liveMusic({ action: 'start', role, style }));
    if (stopped) {
      await liveMusic({ action: 'stop', session });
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
    if (filename) source.start();
  }

  return {
    start, stop,
    mix(dry, wet) {
      input.gain.value = dry;
      output.gain.value = wet;
    },
  };
}
