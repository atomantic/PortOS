import { useEffect, useRef, useState } from 'react';
import { getTrack, trackAudioUrl } from '../../../services/apiTracks';
import { formatDateTime } from '../../../lib/formatters';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import { describeDifference, describeMix, maskingHints } from './mixMeasurements';
import { currentCodeLanguage } from './savedCodeSong';
import useMounted from '../../../hooks/useMounted';

async function inspect(bytes, spectrumOnly = false) {
  const decoded = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes);
  const left = decoded.getChannelData(0);
  const right = decoded.getChannelData(Math.min(decoded.numberOfChannels - 1, 1));
  const worker = new Worker(new URL('./mixMeasurementWorker.js', import.meta.url), { type: 'module' });
  try {
    const report = await new Promise((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = () => reject(new Error('Could not measure the audio.'));
      worker.postMessage({ left, right, spectrumOnly });
    });
    return { decoded, report };
  } finally { worker.terminate(); }
}

export default function TakeComparison({ trackId, controls, score, disabled, onOpen, onGuide, source, transportPlaying }) {
  const [takes, setTakes] = useState(null);
  const [slots, setSlots] = useState({});
  const [overlap, setOverlap] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState('');
  const player = useRef(null);
  const mounted = useMounted();
  const stop = () => {
    player.current?.context.close().catch(() => {});
    player.current = null;
    if (mounted.current) setPlaying('');
  };
  useEffect(() => () => { player.current?.context.close().catch(() => {}); }, []);
  const run = async (label, action) => {
    stop();
    setBusy(label);
    setError('');
    try { await action(); } catch (err) { if (mounted.current) setError(err.message); }
    finally { if (mounted.current) setBusy(''); }
  };
  const load = () => run('Reading takes', async () => {
    const track = await getTrack(trackId, { silent: true });
    if (!Array.isArray(track.renders)) throw new Error('No take list returned. Retry loading takes.');
    if (mounted.current) setTakes(track.renders.filter((take) => take.audioFilename));
  });
  const capture = (key, take, file) => run('Measuring ' + key, async () => {
    let bytes;
    if (take) {
      const response = await fetch(trackAudioUrl(take.audioFilename), { mode: 'same-origin' });
      if (!response.ok) throw new Error('Take audio unavailable. Reload takes and try again.');
      bytes = await response.arrayBuffer();
    } else if (file) bytes = await file.arrayBuffer();
    else bytes = await controls.record(score.seconds);
    if (!mounted.current) return;
    const result = await inspect(bytes).catch((err) => {
      if (file && err.name === 'EncodingError') throw new Error('This browser could not decode the reference. Try a WAV of the audio track.');
      throw err;
    });
    if (mounted.current) setSlots((prev) => ({ ...prev, [key]: { ...result, label: file ? 'Local reference' : take ? formatDateTime(take.createdAt) : 'Editor snapshot' } }));
  });
  const scan = () => run('Scanning stems', async () => {
    const stems = [];
    setOverlap(null);
    for (const [index, track] of score.tracks.entries()) {
      const { report } = await inspect(await controls.stem(track.name), true);
      if (!mounted.current) return;
      stems.push({ number: index + 1, spectrum: report });
    }
    setOverlap({ source, hints: maskingHints(stems) });
  });
  const a = slots.A;
  const b = slots.B;
  const play = async (key) => {
    try {
      if (transportPlaying) await controls?.pause();
      if (!mounted.current) return;
      if (player.current) {
        for (const [slot, gain] of Object.entries(player.current.gains)) gain.gain.setTargetAtTime(slot === key ? player.current.levels[slot] : 0, player.current.context.currentTime, 0.005);
      } else {
        const context = new AudioContext();
        const gains = {};
        const levels = {};
        player.current = { context, gains, levels };
        const start = context.currentTime + 0.05;
        const end = Math.min(a.decoded.duration, b.decoded.duration);
        const offset = Math.min(controls?.position() ?? 0, Math.max(0, end - 0.1));
        const target = Math.min(a.report.lufs, b.report.lufs, -16);
        for (const [slot, item] of Object.entries(slots)) {
          const node = context.createBufferSource();
          node.buffer = item.decoded;
          const gain = context.createGain();
          gains[slot] = gain;
          levels[slot] = 10 ** ((target - item.report.lufs) / 20);
          gain.gain.value = key === slot ? levels[slot] : 0;
          node.connect(gain).connect(context.destination);
          node.onended = () => { if (player.current?.context === context && mounted.current) stop(); };
          node.start(start, offset, end - offset);
        }
        await context.resume();
        if (player.current?.context !== context) return;
      }
      setPlaying(key);
    } catch (err) { stop(); setError(err.message); }
  };
  const lines = Object.entries(slots).map(([key, item]) => key + ' · ' + item.label + ' · ' + describeMix(item.report));
  const difference = describeDifference(a?.report, b?.report);
  if (difference) lines.push(difference);
  if (overlap && overlap.source === source) lines.push('Possible spectral masking at unity gain · ' + (overlap.hints.join(', ') || 'none detected'));
  return <details className="space-y-2 rounded border border-port-border p-2 text-xs">
    <summary className="cursor-pointer">Listen & compare · render analysis</summary>
    <p>{score ? 'Capture the current mix or load a take into each slot.' : 'Load a take or a local reference into each slot.'} Switch at matched loudness from the playhead. Snapshots stay fixed while you edit.</p>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">{busy}…</p>}
    <fieldset className="min-w-0 space-y-2" disabled={disabled || !!busy}>
      <div className="flex flex-wrap gap-2">
        {trackId && <button type="button" className={GHOST_BTN} onClick={load}>{takes ? 'Reload takes' : 'Load saved takes'}</button>}
        {score && <button type="button" className={GHOST_BTN} onClick={scan}>Check masking</button>}
      </div>
      {takes?.length === 0 && <p>No saved takes.</p>}
      {takes?.map((take, i) => <div key={take.id} className="flex flex-wrap items-center gap-1">
        {i + 1} · {formatDateTime(take.createdAt)} · {take.durationSec}s
        {['A', 'B'].map((key) => <button key={key} type="button" className={GHOST_BTN} onClick={() => capture(key, take)}>Load {key}</button>)}
        {onOpen && currentCodeLanguage(take.codeProvenance?.language) === 'synth' && take.codeProvenance?.source && <button type="button" className={GHOST_BTN} onClick={() => { stop(); onOpen(take.codeProvenance.source); }}>Edit take {i + 1}</button>}
      </div>)}
      {['A', 'B'].map((key) => <div key={key} className="flex flex-wrap items-center gap-2">
        {score && <button type="button" className={GHOST_BTN} onClick={() => capture(key)}>Measure mix as {key}</button>}
        <button type="button" aria-pressed={key === playing} className={GHOST_BTN} disabled={a?.report.lufs == null || b?.report.lufs == null} onClick={() => play(key)}>Listen {key}</button>
      </div>)}
      <label className="block">Local reference for B<input type="file" className={FIELD_CLASS} accept="audio/*,video/mp4" onChange={(e) => {
        const file = e.target.files[0];
        if (file) capture('B', null, file);
        e.target.value = '';
      }} /></label>
      {lines.map((line) => <p key={line} className="break-words font-mono">{line}</p>)}
      {onGuide && lines.length > 0 && <p>Only the text above goes into guidance. Review the prompt before asking the model to revise.</p>}
      {onGuide && lines.length > 0 && <button type="button" className={GHOST_BTN} onClick={() => onGuide('Refine the mix using these measured snapshots. Treat B as a reference if available. Preserve the composition. ' + lines.join(' | '))}>Add measurements to AI guidance</button>}
    </fieldset>
    {playing && <button type="button" className={GHOST_BTN} onClick={stop}>Stop comparison</button>}
  </details>;
}
