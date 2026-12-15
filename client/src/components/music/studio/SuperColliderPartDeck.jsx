/**
 * Listen to the stereo pairs from one contained SuperCollider render. All
 * lanes share an AudioBufferSource clock; faders never rerender contents.
 */
import { useEffect, useState } from 'react';
import { acquireAudioSession, getAudioContext, resumeAudioContext } from '../../../lib/audioContext.js';
import { trackAudioUrl } from '../../../services/apiTracks.js';
import { GHOST_BTN } from '../designerStyles';
import StudioDeck from './StudioDeck';
import { audioBufferPeaks } from './useAudioDeck';

function createPartPlayer(context, buffer, names, setState) {
  const splitter = context.createChannelSplitter(buffer.numberOfChannels);
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  const outputs = new Map();
  for (const [index, name] of names.entries()) {
    const stereo = context.createChannelMerger(2);
    const gain = context.createGain();
    splitter.connect(stereo, index * 2, 0);
    splitter.connect(stereo, index * 2 + 1, 1);
    stereo.connect(gain).connect(analyser);
    outputs.set(name, { stereo, gain, level: 1 });
  }
  analyser.connect(context.destination);
  let source = null;
  let startedAt = 0;
  let held = 0;
  let generation = 0;
  let disposed = false;
  let muted = new Set();
  let release = null;
  const position = () => source ? Math.min(buffer.duration, context.currentTime - startedAt) : held;
  const closeSource = () => {
    generation += 1;
    if (!source) return;
    source.onended = null;
    source.stop();
    source.disconnect();
    source = null;
  };
  const releaseOutput = () => { release?.(); release = null; };
  const move = (time, paused = false) => {
    held = time;
    closeSource();
    releaseOutput();
    setState({ playing: false, paused, error: '' });
  };
  const start = async () => {
    if (disposed || source) return;
    const token = ++generation;
    release ??= acquireAudioSession('playback');
    try {
      await resumeAudioContext(context);
      if (disposed || token !== generation) return;
      if (held >= buffer.duration) held = 0;
      const next = context.createBufferSource();
      next.buffer = buffer;
      next.connect(splitter);
      source = next;
      startedAt = context.currentTime - held;
      next.onended = () => {
        if (source !== next) return;
        source = null;
        next.disconnect();
        move(0);
      };
      next.start(0, held);
      setState({ playing: true, paused: false, error: '' });
    } catch (err) {
      if (disposed || token !== generation) return;
      move(held);
      setState({ playing: false, paused: false, error: err?.message || 'Could not play the part preview.' });
    }
  };
  const seek = (seconds) => {
    if (!Number.isFinite(seconds)) return;
    const next = Math.max(0, Math.min(seconds, buffer.duration));
    const wasPlaying = !!source;
    move(next, next > 0);
    if (wasPlaying && next < buffer.duration) void start();
  };
  const applyLevel = (name, output) => {
    output.gain.gain.setTargetAtTime(muted.has(name) ? 0 : output.level, context.currentTime, 0.01);
  };
  const setTrackLevel = (name, level) => {
    const output = outputs.get(name);
    if (!output || !Number.isFinite(level)) return;
    output.level = Math.max(0, Math.min(level, 2));
    applyLevel(name, output);
  };
  const setSilent = (namesToMute) => {
    muted = new Set(namesToMute);
    for (const [name, output] of outputs) applyLevel(name, output);
  };
  return {
    partMix: () => names.map((name, index) => ({ index, gain: outputs.get(name).level, muted: muted.has(name) })),
    controls: {
      start, resume: start, pause: () => move(position(), true), stop: () => move(0), seek,
      position, analyser: () => analyser, setTrackLevel, setSilent,
    },
    dispose: () => {
      disposed = true;
      closeSource();
      releaseOutput();
      splitter.disconnect();
      for (const { stereo, gain } of outputs.values()) {
        stereo.disconnect();
        gain.disconnect();
      }
      analyser.disconnect();
    },
  };
}

const pairPeaks = (buffer, index) => audioBufferPeaks({
  length: buffer.length,
  numberOfChannels: 2,
  getChannelData: (channel) => buffer.getChannelData(index * 2 + channel),
});

export default function SuperColliderPartDeck({ url, partCount, partNames, onBounce, disabled, canSave, bouncing }) {
  const [stems, setStems] = useState([]);
  const [deck, setDeck] = useState(null);
  const [state, setState] = useState({ playing: false, paused: false, error: '' });
  useEffect(() => {
    const abort = new AbortController();
    let player;
    const load = async () => {
      const response = await fetch(url, { signal: abort.signal });
      if (!response.ok) throw new Error('The part preview expired or could not be loaded. Open the part mixer again.');
      const bytes = await response.arrayBuffer();
      if (abort.signal.aborted) return;
      const context = getAudioContext();
      const buffer = await context.decodeAudioData(bytes);
      if (abort.signal.aborted) return;
      if (buffer.numberOfChannels !== partCount * 2) throw new Error('This browser could not decode all stereo parts.');
      const names = partNames ?? Array.from({ length: partCount }, (_, index) => `Part ${index + 1}`);
      const lanes = names.map((name, index) => ({ name, peaks: pairPeaks(buffer, index) }));
      player = createPartPlayer(context, buffer, names, setState);
      setDeck({ controls: player.controls, partMix: player.partMix, timeline: { seconds: buffer.duration, lanes } });
    };
    load().catch((err) => {
      if (!abort.signal.aborted) setState({ playing: false, paused: false, error: err?.message || 'Could not open the part preview.' });
    });
    return () => { abort.abort(); player?.dispose(); };
  }, [url, partCount, partNames]);

  const exportStems = async () => {
    const result = await onBounce('stems');
    if (result) setStems(result);
  };
  return (
    <div role="group" aria-label="SuperCollider part mixer" className="grid gap-3">
      <StudioDeck {...state} controls={deck?.controls} timeline={deck?.timeline}
        canPlay={!!deck} busy={!deck && !state.error} engineInfo="SuperCollider · synchronized stereo parts" />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={GHOST_BTN} disabled={disabled || !canSave || !deck}
          onClick={() => onBounce('mix', deck.partMix())}>Bounce Mix as Take</button>
        <button type="button" className={GHOST_BTN} disabled={disabled} onClick={exportStems}>Export Part Stems to Library</button>
      </div>
      {bouncing && <p role="status" className="text-xs text-gray-500">Bouncing SuperCollider audio…</p>}
      {stems.length > 0 && (
        <ul className="grid gap-1 text-sm">
          {stems.map(({ index, name, audioFilename }) => (
            <li key={index} className="flex flex-wrap items-center gap-2">
              <a className="text-port-accent underline" href={trackAudioUrl(audioFilename)} download>{name} WAV</a>
              <a className="text-port-accent underline" href={trackAudioUrl(audioFilename)} target="_blank" rel="noreferrer">Audition {name}</a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
