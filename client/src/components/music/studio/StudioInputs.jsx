import { useEffect, useRef, useState } from 'react';
import { barIndex, barTime } from './scoreLanes';
import { importSample, sampleAudio } from './sampleBank';
import { downloadBlob } from '../../../lib/downloadBlob';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import { Parameters } from './SynthControls';
import useMounted from '../../../hooks/useMounted';
import LimitedTextarea from '../../ui/LimitedTextarea';
import toast from '../../ui/Toast';

export function ImportSample({ onReady }) {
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

function VocalPhrase({ phrase, change }) {
  return <div className="grid min-w-0 gap-2">
    <label>Lyrics
      <LimitedTextarea autoSize className={FIELD_CLASS} rows={2} limit={512} value={phrase.lyrics}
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

export function Sampler({ sample, update, bpm }) {
  const recorder = useRef(null);
  const mounted = useMounted();
  const [recording, setRecording] = useState(false);
  useEffect(() => {
    if (!recording) return undefined;
    // Leave a little room for container padding in a two-minute sample.
    const timeout = setTimeout(() => {
      if (recorder.current?.state === 'recording') recorder.current.stop();
    }, 119000);
    return () => clearTimeout(timeout);
  }, [recording]);
  const set = (id, origin) => update({ table: undefined, sample: { id, origin, root: 60, start: 0, end: 1, stretch: 1, grain: 0 } });
  useEffect(() => () => { recorder.current?.stream.getTracks().forEach((t) => t.stop()); }, []);
  const capture = async () => {
    if (recorder.current) {
      if (recorder.current.state !== 'inactive') recorder.current.stop();
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!mounted.current || recorder.current) { stream.getTracks().forEach((t) => t.stop()); return; }
      const media = new MediaRecorder(stream);
      const parts = [];
      media.ondataavailable = (event) => { parts.push(event.data); };
      media.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        recorder.current = null;
        if (!mounted.current) return;
        setRecording(false);
        try {
          const id = await importSample(new Blob(parts, { type: media.mimeType }));
          if (mounted.current) set(id, 'recording');
        } catch (err) { toast.error(err.message); }
      };
      media.onerror = () => {
        stream.getTracks().forEach((t) => t.stop());
        if (mounted.current) toast.error('Microphone recording failed.');
      };
      media.start();
      recorder.current = media;
      setRecording(true);
    } catch (err) {
      stream?.getTracks().forEach((t) => t.stop());
      toast.error(err.message);
    }
  };
  return <details className="space-y-2">
    <summary className="cursor-pointer py-2">Sampler · {sample?.origin === 'chimera' ? 'Chimera voice' : sample ? sample.origin + ' ' + sample.id.slice(0, 10) : 'no sample'}</summary>
    <p>Chimera sings on the PortOS host. The score keeps the lyrics and notes for up to 60 seconds per phrase. Choose this lane as a vocoder source for a robotic voice.</p>
    {sample?.origin === 'chimera'
      ? <VocalPhrase phrase={sample.phrase} change={(fields) => update({ sample: { ...sample, phrase: { ...sample.phrase, ...fields } } })} />
      : <button type="button" className={GHOST_BTN} onClick={() => update({ table: undefined, sample: { origin: 'chimera',
        phrase: { lyrics: 'Moon light', melody: '60 57', body: 'male', bpm: Math.max(40, Math.min(240, bpm)), vibrato: 10 } } })}>
        Use Chimera voice
      </button>}
    <p>Imports and recordings stay in this browser. Use up to two minutes of audio. Rendered takes include the sound.</p>
    <ImportSample onReady={(id) => set(id, 'import')} />
    {navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder && <button type="button" className={GHOST_BTN} onClick={capture}>{recording ? 'Stop recording' : 'Record microphone'}</button>}
    {sample && <>
      <p>Start and end are fractions of the clip. Root is MIDI pitch. Grain sets the window in seconds. Stretch changes duration.</p>
      <Parameters prefix="Sample " specs={sampleSpecs} values={sample} inherited={{ root: 60, end: 1, stretch: 1 }} onChange={(v) => update({ sample: v })} />
      <label><input type="checkbox" checked={!!sample.reverse} onChange={(e) => update({ sample: { ...sample, reverse: e.target.checked } })} /> Reverse</label>
      <div className="flex flex-wrap gap-1">
        <button type="button" className={GHOST_BTN} onClick={async () => {
          try {
            const blob = await sampleAudio(sample);
            downloadBlob(blob, (sample.id ?? 'chimera') + '.' + (blob.type.split('/')[1]?.split(';')[0] || 'audio'));
          } catch (error) { toast.error(error.message); }
        }}>Export original</button>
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

export function MidiCapture({ append, controls, playing, score, performed = score }) {
  const [armed, arm] = useState(false);
  const [count, setCount] = useState(0);
  const disconnect = useRef(null);
  const mounted = useMounted();
  const live = useRef();
  live.current = { append, playing };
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
        if (!live.current.playing) { held.clear(); return; }
        const [status, n, velocity] = event.data;
        const type = status & 240;
        const key = [event.target.id, status & 15, n].join('/');
        const at = capturePosition(score, performed, controls.position());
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
  return <button type="button" aria-pressed={armed} className={GHOST_BTN} onClick={toggle}>{armed ? 'Stop MIDI capture · ' + count : 'Capture MIDI during playback'}</button>;
}
