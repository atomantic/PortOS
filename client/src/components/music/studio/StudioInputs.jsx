import { useCallback, useEffect, useRef, useState } from 'react';
import { barIndex, barTime } from './scoreLanes';
import { importSample, sampleAudio } from './sampleBank';
import { isChoppedSample, isSynthLibraryFilename } from '../../../../../server/lib/songSynth/songSynthSample.js';
import { formatDateTime, formatDurationSec, libraryAudioName } from '../../../lib/formatters';
import { listMusicLibrary } from '../../../services/apiTracks';
import { downloadBlob } from '../../../lib/downloadBlob';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import { Parameters } from './SynthControls';
import SamplerChopEditor from './SamplerChopEditor';
import useMounted from '../../../hooks/useMounted';
import useSwapFocus from '../../../hooks/useSwapFocus';
import LimitedTextarea from '../../ui/LimitedTextarea';
import Modal from '../../ui/Modal';
import MicTakeControls from '../MicTakeControls';
import useMicTake from '../useMicTake.js';
import toast from '../../ui/Toast';

function ImportSample({ onReady }) {
  const mounted = useMounted();
  return <label className="block">Import or relink local audio
    <input className={FIELD_CLASS} type="file" accept="audio/*" onChange={async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      e.target.value = '';
      try {
        const id = await importSample(file);
        if (mounted.current) onReady(id);
      } catch (error) { toast.error(error.message); }
    }} />
  </label>;
}

const sampleSpecs = { root: { min: 0, max: 127 }, start: { min: 0, max: 1 }, end: { min: 0, max: 1 },
  stretch: { min: 0.1, max: 8 }, grain: { min: 0, max: 1 } };
const choppedSampleSpecs = { stretch: { min: 0.1, max: 8 }, grain: { min: 0, max: 1 } };

function VocalPhrase({ phrase, change, lyricsRef }) {
  return <div className="grid min-w-0 gap-2">
    <label>Lyrics
      <LimitedTextarea ref={lyricsRef} autoSize className={FIELD_CLASS} rows={2} limit={512} value={phrase.lyrics}
        onChange={(e) => change({ lyrics: e.target.value })} />
    </label>
    <label>Vocal melody
      <LimitedTextarea autoSize className={FIELD_CLASS} rows={2} limit={2048} value={phrase.melody}
        onChange={(e) => change({ melody: e.target.value })} />
    </label>
    <p>One MIDI pitch per syllable. Write 60@2 for two beats on C4, 0@.5 for half a beat of rest. Hold C4 in the roll for the full phrase.</p>
    <div className="flex flex-wrap gap-2">
      <label>Voice type
        <select className={FIELD_CLASS} value={phrase.body} onChange={(e) => change({ body: e.target.value })}>
          <option value="male">Male</option><option value="female">Female</option><option value="child">Child</option>
        </select>
      </label>
      <label>Vocal BPM
        <input className={FIELD_CLASS} type="number" min="40" max="240" value={phrase.bpm} onChange={(e) => change({ bpm: Number(e.target.value) })} />
      </label>
      <label>Vibrato (cents)
        <input className={FIELD_CLASS} type="number" min="0" max="100" value={phrase.vibrato} onChange={(e) => change({ vibrato: Number(e.target.value) })} />
      </label>
    </div>
  </div>;
}

function LibrarySamplePreview({ filename }) {
  const mounted = useMounted();
  const [preview, setPreview] = useState(null);
  const swapRef = useSwapFocus(!!preview);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const blob = await sampleAudio({ origin: 'library', filename });
      if (mounted.current) setPreview(URL.createObjectURL(blob));
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      if (mounted.current) setLoading(false);
    }
  };
  if (preview) return <audio ref={swapRef} aria-label="Library sample preview" className="max-w-full" controls src={preview} />;
  return <div>
    <button ref={swapRef} type="button" className={GHOST_BTN} disabled={loading} onClick={load}>{loading ? 'Loading preview…' : 'Preview sample'}</button>
    {error && <p role="alert">{error}</p>}
  </div>;
}

function LibrarySamplePicker({ onPick }) {
  const [library, setLibrary] = useState(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [search, setSearch] = useState('');
  const [filename, setFilename] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    listMusicLibrary({ silent: true, signal: controller.signal }).then(({ tracks }) => {
      if (!controller.signal.aborted) setLibrary(tracks.filter((file) => isSynthLibraryFilename(file.filename)));
    }).catch((err) => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [retry]);

  if (error) return <div role="alert">
    <p>{error}</p>
    <button type="button" className={GHOST_BTN} onClick={() => { setError(''); setRetry((value) => value + 1); }}>Retry library</button>
  </div>;
  if (library === null) return <p role="status">Loading music library…</p>;
  if (!library.length) return <p>No audio files in the music library. Upload one with Add lane in the DAW.</p>;
  const query = search.trim().toLowerCase();
  const matches = library.filter((file) => [libraryAudioName(file), file.filename, file.label, file.title, file.artist].some((item) => item?.toLowerCase().includes(query)));
  const visible = matches.slice(0, 100);
  const selected = visible.find((file) => file.filename === filename);
  return <div className="grid min-w-0 gap-2">
    <label>Search tracks and stems
      <input type="search" className={FIELD_CLASS + ' w-full min-w-0'} value={search} onChange={(event) => setSearch(event.target.value)} />
    </label>
    {!matches.length && <p>No audio matches your search.</p>}
    {matches.length > visible.length && <p>Showing {visible.length} of {matches.length} files. Refine your search to see more.</p>}
    {!!visible.length && <label>Library audio
      <select className={FIELD_CLASS + ' w-full min-w-0'} value={selected?.filename ?? ''} onChange={(event) => setFilename(event.target.value)}>
        <option value="">Choose a track or stem</option>
        {visible.map((file) => <option key={file.filename} value={file.filename} title={file.filename}>
          {/* An unnamed entry already reads as its date; a named one adds it, so takes sharing a name stay apart. */}
          {[libraryAudioName(file), Number.isFinite(file.durationSec) && formatDurationSec(file.durationSec), file.title && file.updatedAt && formatDateTime(file.updatedAt)].filter(Boolean).join(' · ')}
        </option>)}
      </select>
    </label>}
    {selected && <div className="flex flex-wrap gap-2">
      <button type="button" className={GHOST_BTN} onClick={() => onPick({
        origin: 'library', filename: selected.filename, label: libraryAudioName(selected).slice(0, 255),
      })}>Use library sample</button>
      <LibrarySamplePreview key={selected.filename} filename={selected.filename} />
    </div>}
  </div>;
}

function sampleName(sample) {
  if (!sample) return 'no sample';
  if (sample.origin === 'chimera') return 'Chimera voice';
  if (sample.origin === 'library') return sample.label || sample.filename;
  return sample.origin + ' ' + sample.id.slice(0, 10);
}

// The take is recorded in a dialog: nothing behind it can then close the panel that holds it.
function SamplerRecorder({ onSaved, onClose }) {
  const mic = useMicTake({
    // Leave a little room for container padding in a two-minute sample.
    maxMs: 119000,
    save: async ({ blob }) => {
      onSaved(await importSample(blob));
      onClose();
    },
  });
  const [refused, setRefused] = useState(0);
  useEffect(() => { mic.start(); }, []);
  const close = () => (mic.unsaved ? setRefused((times) => times + 1) : onClose());
  return <Modal open onClose={close} size="sm" ariaLabel="Record a sample" panelClassName="space-y-2 rounded-lg border border-port-border bg-port-card p-4 text-sm text-port-text">
    <h2 className="text-base font-semibold text-port-text">Record a sample</h2>
    <MicTakeControls mic={mic} onDiscard={() => { mic.discard(); onClose(); }} />
    {/* The key makes each try announce it again. */}
    {refused > 0 && mic.hold && <p key={refused} role="alert" className="text-xs text-port-warning">{mic.hold}</p>}
    {!mic.unsaved && <button type="button" className={GHOST_BTN} onClick={onClose}>Close</button>}
  </Modal>;
}

export function Sampler({ sample, update, bpm, vocoder, lastMidiNote, pcm = null }) {
  const [open, setOpen] = useState(false);
  const [recorderOpen, setRecorderOpen] = useState(false);
  const closeRecorder = useCallback(() => setRecorderOpen(false), []);
  const [pickingLibrary, setPickingLibrary] = useState(false);
  const pickRef = useSwapFocus(pickingLibrary);
  const voiceRef = useSwapFocus(sample?.origin);
  const set = (descriptor) => update({ table: undefined, sample: { root: 60, start: 0, end: 1, stretch: 1, grain: 0, ...descriptor } });
  const chopped = isChoppedSample(sample);
  return <details className="space-y-2">
    <summary className="cursor-pointer break-all py-2" onClick={(event) => setOpen(!event.currentTarget.parentElement.open)}>Sampler · {sampleName(sample)}</summary>
    <button ref={pickRef} type="button" className={GHOST_BTN} aria-expanded={pickingLibrary} onClick={() => setPickingLibrary((value) => !value)}>
      {pickingLibrary ? 'Close library picker' : 'Pick from Library'}
    </button>
    {pickingLibrary && <LibrarySamplePicker onPick={(descriptor) => { set(descriptor); setPickingLibrary(false); }} />}
    <p>Chimera sings on the PortOS host. The score keeps the lyrics and notes for up to 60 seconds per phrase. Choose this lane as a vocoder source for a robotic voice.</p>
    {sample?.origin === 'chimera'
      ? <VocalPhrase lyricsRef={voiceRef} phrase={sample.phrase} change={(fields) => update({ sample: { ...sample, phrase: { ...sample.phrase, ...fields } } })} />
      : <button ref={voiceRef} type="button" className={GHOST_BTN} onClick={() => update({ table: undefined, sample: { origin: 'chimera',
        phrase: { lyrics: 'Moon light', melody: '60 57', body: 'male', bpm: Math.max(40, Math.min(240, bpm)), vibrato: 10 } } })}>
        Use Chimera voice
      </button>}
    <p>Imports and recordings stay in this browser. Use up to two minutes of audio. Rendered takes include the sound.</p>
    <ImportSample onReady={(id) => set({ id, origin: 'import' })} />
    {navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder && <button type="button" className={GHOST_BTN} onClick={() => setRecorderOpen(true)}>Record microphone</button>}
    {recorderOpen && <SamplerRecorder onSaved={(id) => set({ id, origin: 'recording' })} onClose={closeRecorder} />}
    {sample && <>
      {sample.origin === 'library' && vocoder}
      <SamplerChopEditor sample={sample} pcm={pcm} active={open} lastMidiNote={lastMidiNote} onChange={(next) => update({ sample: next })} />
      <p>{chopped
        ? 'Chops trigger chromatically from First key at original pitch. Grain sets the window in seconds. Stretch changes duration.'
        : 'Start and end are fractions of the clip. Root is MIDI pitch. Grain sets the window in seconds. Stretch changes duration.'}</p>
      <Parameters prefix="Sample " specs={chopped ? choppedSampleSpecs : sampleSpecs} values={sample}
        inherited={chopped ? { stretch: 1 } : { root: 60, end: 1, stretch: 1 }} onChange={(v) => update({ sample: v })} />
      <label><input type="checkbox" checked={!!sample.reverse} onChange={(e) => update({ sample: { ...sample, reverse: e.target.checked } })} /> Reverse</label>
      <div className="flex flex-wrap gap-1">
        <button type="button" className={GHOST_BTN} onClick={async () => {
          try {
            const blob = await sampleAudio(sample);
            const name = sample.origin === 'library' ? sample.filename.replace(/\.[^.]+$/, '') : sample.id ?? 'chimera';
            downloadBlob(blob, name + '.' + (blob.type.split('/')[1]?.split(';')[0] || 'audio'));
          } catch (error) { toast.error(error.message); }
        }}>{sample.origin === 'library' ? 'Export sample WAV' : 'Export original'}</button>
        <button type="button" className={GHOST_BTN} onClick={() => update({ sample: undefined })}>Detach sample</button>
      </div>
    </>}
  </details>;
}

// The roll edits source notes. Invert the section stretch and transposition
// at note-on and clip held notes at the same boundary as the arranger.
function capturePosition(score, performed, time) {
  const i = Math.min(performed.bars - 1, barIndex(performed.barTimes, performed.barSeconds, time));
  const section = performed.sections?.findLast((s) => s.start <= i);
  if (!section) return { t: time, nudge: 0, stop: score.seconds };
  const fraction = (time - barTime(performed, i)) / (barTime(performed, i + 1) - barTime(performed, i));
  return { t: (section.from + i - section.start + fraction) * score.barSeconds, nudge: section.transpose,
    stop: section.to * score.barSeconds, section: section.start };
}

export function MidiCapture({ append, controls, playing, score, performed = score, onMidiNote }) {
  const [armed, arm] = useState(false);
  const [count, setCount] = useState(0);
  const disconnect = useRef(null);
  const mounted = useMounted();
  const live = useRef();
  live.current = { append, playing, score, performed, onMidiNote };
  useEffect(() => () => disconnect.current?.(), []);
  const toggle = async () => {
    if (armed) { disconnect.current(); arm(false); return; }
    try {
      const access = await navigator.requestMIDIAccess({ sysex: false });
      if (!mounted.current || disconnect.current) return;
      const inputs = Array.from(access.inputs.values());
      if (!inputs.length) throw new Error('Connect a MIDI input and try again.');
      const held = new Map();
      const receive = (event) => {
        const [status, n, velocity] = event.data;
        const type = status & 240;
        if (type === 144 && velocity > 0 && n >= 0 && n <= 127) live.current.onMidiNote?.(n);
        if (!live.current.playing) { held.clear(); return; }
        const key = [event.target.id, status & 15, n].join('/');
        const at = capturePosition(live.current.score, live.current.performed, controls.position());
        if (type === 144 && velocity > 0) held.set(key, { ...at, n: Math.max(0, Math.min(135, n - at.nudge)), velocity: Number((velocity / 127).toFixed(3)) });
        else if ((type === 128 || type === 144) && held.has(key)) {
          const note = held.get(key);
          held.delete(key);
          const end = at.section !== note.section || at.t < note.t ? note.stop : at.t;
          const d = Number((end - note.t).toFixed(4));
          if (d >= 0.005) {
            live.current.append([{ n: note.n, t: note.t, velocity: note.velocity, d }]);
            setCount((v) => v + 1);
          }
        }
      };
      inputs.forEach((input) => input.addEventListener('midimessage', receive));
      disconnect.current = () => {
        inputs.forEach((input) => input.removeEventListener('midimessage', receive));
        disconnect.current = null;
      };
      arm(true);
      setCount(0);
    } catch (error) { toast.error(error.message); }
  };
  if (!navigator.requestMIDIAccess) return <span>Web MIDI unavailable here. Use the note controls or a Web MIDI browser.</span>;
  return <>
    <button type="button" className={GHOST_BTN} onClick={toggle}>{armed ? 'Stop MIDI capture' : 'Capture MIDI during playback'}</button>
    {armed && <span className="tabular-nums">Captured {count}</span>}
  </>;
}
