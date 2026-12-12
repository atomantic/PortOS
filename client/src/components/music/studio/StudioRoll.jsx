import { useState } from 'react';
import { SONG_SYNTH_WAVES, SONG_SYNTH_DRUMS, SONG_SYNTH_BUS_CONTROLS } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { readStudio, writeStudio, STUDIO_CURVE_NAMES, STUDIO_EFFECT_NAMES, STUDIO_VOICE_NAMES } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { midiNoteName } from '../../../lib/pianoKeyboard';
import { FIELD_CLASS, GHOST_BTN, PRIMARY_BTN } from '../designerStyles';

const VOICE = [
  [0, 2, 0.003], [0, 2, 0.2], [0, 1, 0.8], [0, 3, 0.08],
  [20, 20000, 20000], [0, 1, 0.5], [0, 2, 1], [0, 1, 0.5], [0, 1, 0.18],
];
const CURVES = [
  [0, 2, 1],
  [SONG_SYNTH_BUS_CONTROLS.buslpf.min, SONG_SYNTH_BUS_CONTROLS.buslpf.max, SONG_SYNTH_BUS_CONTROLS.buslpf.max],
  [0, 1, 0], [0, 1, 0],
];

function Field({ name, value, min, max, step = 0.01, onChange }) {
  return (
    <label className="block min-w-0">
      <span className="flex flex-wrap justify-between gap-1 capitalize">{name}<span className="tabular-nums">{Number(value.toFixed(3))}</span></span>
      <input aria-label={name} className="block w-full accent-port-accent" type="range" min={min} max={max} step={step}
        value={value} onChange={(event) => onChange(Number(event.target.value))} />
    </label>
  );
}

function Automation({ patch, update }) {
  const [name, setName] = useState('volume');
  const [low, high, initial] = CURVES[STUDIO_CURVE_NAMES.indexOf(name)];
  const values = patch.curves?.[name] ?? Array(9).fill(initial);
  const draw = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    const next = [...values];
    next[Math.round(x * (values.length - 1))] = Number((high - y * (high - low)).toFixed(3));
    update({ curves: { ...patch.curves, [name]: next } });
  };
  return (
    <details>
      <summary className="cursor-pointer py-2">Automation · whole song</summary>
      <select className={FIELD_CLASS} aria-label="Automation parameter" value={name} onChange={(e) => setName(e.target.value)}>
        {STUDIO_CURVE_NAMES.map((key) => <option key={key}>{key}</option>)}
      </select>
      <svg role="img" aria-label={`${name} automation, draw across the song`} className="my-2 h-24 w-full touch-none rounded bg-port-bg text-port-accent"
        viewBox="0 0 100 100" preserveAspectRatio="none"
        onPointerDown={(e) => { e.currentTarget.setPointerCapture?.(e.pointerId); draw(e); }}
        onPointerMove={(e) => { if (e.buttons === 1) draw(e); }}>
        <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"
          points={values.map((value, i) => `${100 * i / (values.length - 1)},${99 - (value - low) / (high - low) * 98}`).join(' ')} />
      </svg>
      <div className="grid grid-cols-3 gap-2">
        {values.map((value, i) => <Field key={i} name={`${Math.round(100 * i / (values.length - 1))}%`} min={low} max={high}
          step={high > 2 ? 1 : 0.01} value={value} onChange={(v) => update({ curves: { ...patch.curves, [name]: values.map((old, j) => j === i ? v : old) } })} />)}
      </div>
    </details>
  );
}

function LayerEditor({ score, layer, patch, apply }) {
  const [draft, setDraft] = useState(patch);
  const [selected, setSelected] = useState(0);
  const page = Math.floor(selected / 64);
  const update = (fields) => setDraft((prev) => ({ ...prev, ...fields }));
  const note = layer.notes[selected];
  if (!note) return <p>No notes in this layer.</p>;
  const index = note.studioIndex ?? selected;
  const edit = draft.notes?.[index] ?? { at: note.t, pitch: note.n };
  const setNote = (fields) => update({ notes: { ...draft.notes, [index]: { ...edit, ...fields } } });
  const events = layer.notes.slice(page * 64, page * 64 + 64).map((item, i) => {
    const id = page * 64 + i;
    return { ...item, ...draft.notes?.[item.studioIndex ?? id], id };
  });
  const from = Math.min(...events.map((item) => item.t));
  const span = Math.max(...events.map((item) => item.t + item.d)) - from;
  const pitches = events.map((item) => item.n ?? 60);
  const top = Math.max(...pitches);
  const rows = Math.max(4, top - Math.min(...pitches) + 1);
  const sound = draft.sound || note.s;
  return (
    <div className="space-y-2">
      <fieldset className="relative h-36 min-w-0 rounded bg-port-bg">
        <legend className="sr-only">Piano roll</legend>
        {events.map((item) => (
          <button key={item.id} type="button" aria-pressed={selected === item.id}
            aria-label={`Note ${item.id + 1} ${midiNoteName(Math.round(item.n)) || item.s} at ${item.t}s`}
            onClick={() => setSelected(item.id)}
            className="absolute min-w-1 rounded-sm border border-port-bg bg-port-accent/60 hover:bg-port-accent aria-pressed:bg-port-success"
            style={{ left: `min(${100 * (item.t - from) / span}%, 100% - 4px)`, width: `${100 * item.d / span}%`,
              top: `${100 * (top - (item.n ?? 60)) / rows}%`, height: `${100 / rows}%` }} />
        ))}
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={GHOST_BTN} disabled={!selected} onClick={() => setSelected(selected - 1)}>Previous note</button>
        <span>{selected + 1} / {layer.notes.length} · {midiNoteName(Math.round(edit.n ?? note.n)) || sound}</span>
        <button type="button" className={GHOST_BTN} disabled={selected + 1 >= layer.notes.length} onClick={() => setSelected(selected + 1)}>Next note</button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {note.n !== undefined && <Field name="Pitch" value={edit.n ?? note.n} min={0} max={127} step={1} onChange={(n) => setNote({ n })} />}
        <Field name="Start (s)" value={edit.t ?? note.t} min={0} max={score.seconds - 0.001} step={0.001} onChange={(t) => setNote({ t })} />
        <Field name="Duration (s)" value={edit.d ?? note.d} min={0.005} max={Math.max(4, note.d)} step={0.005} onChange={(d) => setNote({ d })} />
        <Field name="Velocity" value={edit.velocity ?? note.p?.velocity ?? 1} min={0} max={2} onChange={(velocity) => setNote({ velocity })} />
      </div>
      <details>
        <summary className="cursor-pointer py-2">Instrument · {sound} · all notes in layer</summary>
        <select className={FIELD_CLASS} aria-label="Sound" value={sound} onChange={(e) => update({ sound: e.target.value })}>
          {[...SONG_SYNTH_WAVES, ...SONG_SYNTH_DRUMS].map((key) => <option key={key}>{key}</option>)}
        </select>
        <div className="mt-2 grid grid-cols-2 gap-2">
          {STUDIO_VOICE_NAMES.map((key, index) => ({ key, spec: VOICE[index] })).filter(({ key }) => (key !== 'morph' || sound === 'wavetable') && (key !== 'damping' || sound === 'string')).map(({ key, spec: [min, max, initial] }) => {
            return (
            <Field key={key} name={key} min={min} max={max} step={max > 10 ? 1 : 0.001} value={draft.voice?.[key] ?? note.p?.[key] ?? initial}
              onChange={(value) => update({ voice: { ...draft.voice, [key]: value } })} />
            );
          })}
          {STUDIO_EFFECT_NAMES.map((key) => <Field key={key} name={key} min={0} max={1}
            value={draft.effects?.[key] ?? (Number.isFinite(layer.bus[key]) ? layer.bus[key] : 0)}
            onChange={(value) => update({ effects: { ...draft.effects, [key]: value } })} />)}
        </div>
      </details>
      <Automation patch={draft} update={update} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={PRIMARY_BTN} disabled={JSON.stringify(draft) === JSON.stringify(patch)} onClick={() => apply(draft)}>Apply to song</button>
        <button type="button" className={GHOST_BTN} onClick={() => { setDraft(patch); apply(null); }}>Reset layer edits</button>
      </div>
    </div>
  );
}

export default function StudioRoll({ score, source, onChange, disabled }) {
  const [lane, setLane] = useState(0);
  const [part, setPart] = useState(0);
  const track = score.tracks[lane] ?? score.tracks[0];
  const number = track.layers[part] ? part : 0;
  const settings = readStudio(source);
  const patches = settings.patches ?? [];
  const match = (item) => item.track === track.name && item.layer === number;
  const patch = patches.find(match) ?? { track: track.name, layer: number };
  const apply = (next) => {
    const remaining = patches.filter((item) => !match(item));
    if (next) remaining.push(next);
    if (remaining.length) settings.patches = remaining;
    else delete settings.patches;
    onChange(writeStudio(source, settings));
  };
  return (
    <details className="rounded border border-port-border p-2 text-xs">
      <summary className="cursor-pointer">Piano roll · instrument · automation</summary>
      <fieldset disabled={disabled} className="mt-2 min-w-0 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <select aria-label="Edit lane" className={FIELD_CLASS} value={lane} onChange={(event) => { setLane(Number(event.target.value)); setPart(0); }}>
            {score.tracks.map(({ name }, i) => <option key={name} value={i}>{name}</option>)}
          </select>
          <select aria-label="Edit layer" className={FIELD_CLASS} value={number} onChange={(event) => setPart(Number(event.target.value))}>
            {track.layers.map((_layer, i) => <option key={i} value={i}>Layer {i + 1}</option>)}
          </select>
        </div>
        <LayerEditor key={JSON.stringify([track.name, number, source])} score={score} layer={track.layers[number]} patch={patch} apply={apply} />
      </fieldset>
    </details>
  );
}
