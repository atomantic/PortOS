import { useState } from 'react';
import { SONG_SYNTH_WAVES, SONG_SYNTH_DRUMS, SONG_SYNTH_VOICE_CONTROLS, SONG_SYNTH_BUS_CONTROLS } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { readStudio, writeStudio, STUDIO_CURVE_NAMES } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { midiNoteName } from '../../../lib/pianoKeyboard';
import { FIELD_CLASS, GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
import MotionEditor from './MotionEditor';
import { MidiCapture, Sampler } from './StudioInputs';
import { SoundRack, MixerRack, Parameters, grooveSpecs } from './SynthControls';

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

function LayerEditor({ score, performed, layer, patch, settings, apply, playing, controls }) {
  const [draft, setDraft] = useState(patch);
  const [global, changeGlobal] = useState({});
  const [selected, setSelected] = useState(0);
  const page = Math.floor(selected / 64);
  const update = (fields) => setDraft((prev) => ({ ...prev, ...fields }));
  const append = (notes) => setDraft((prev) => ({ ...prev, add: [...(prev.add ?? []), ...notes] }));
  const added = (draft.add ?? []).slice(patch.add?.length ?? 0).map(({ t, d, n, velocity }, i) => ({
    t, d, n, p: { velocity }, s: draft.sound || layer.notes[0]?.s || 'sine', studioIndex: (layer.nextIndex ?? layer.notes.length) + i,
  }));
  const notes = [...layer.notes, ...added];
  const note = notes[selected] ?? { t: 0, d: 0.25, n: 60, s: draft.sound ?? 'sine' };
  const index = note.studioIndex ?? selected;
  const edit = draft.notes?.[index] ?? note.anchor ?? { at: note.t, pitch: note.n };
  const setNote = (fields) => update({ notes: { ...draft.notes, [index]: { ...edit, ...fields } } });
  const events = notes.slice(page * 64, page * 64 + 64).map((item, i) => {
    const id = page * 64 + i;
    return { ...item, ...draft.notes?.[item.studioIndex ?? id], id };
  });
  const from = Math.min(...events.map((item) => item.t));
  const span = Math.max(0.005, Math.max(...events.map((item) => item.t + item.d)) - from);
  const pitches = events.map((item) => item.n ?? 60);
  const top = Math.max(...pitches);
  const rows = Math.max(4, top - Math.min(...pitches) + 1);
  const sound = draft.sound || note.s;
  const dirty = Object.keys(global).length > 0 || JSON.stringify(draft) !== JSON.stringify(patch);
  const add = (offset) => {
    const d = edit.d ?? note.d;
    const t = !notes.length ? 0 : (edit.t ?? note.t) + offset * d;
    append([{ t: t >= score.seconds ? 0 : t, d, n: edit.n ?? note.n ?? 60, velocity: edit.velocity ?? note.p?.velocity ?? 1 }]);
    setSelected(notes.length);
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={GHOST_BTN} onClick={() => add(1)}>Add note</button>
        {notes.length > 0 && <>
          <button type="button" className={GHOST_BTN} onClick={() => add(0)}>Stack note</button>
          <button type="button" className={GHOST_BTN} onClick={() => setNote({ remove: !edit.remove })}>{edit.remove ? 'Restore note' : 'Delete note'}</button>
        </>}
        {performed.sections ? <span>Capture MIDI in the source arrangement.</span> : <MidiCapture {...{ append, controls, playing, score }} />}
      </div>
      {notes.length > 0 && <>
      <fieldset className="relative h-36 min-w-0 rounded bg-port-bg">
        <legend className="sr-only">Piano roll</legend>
        {events.map((item) => (
          <button key={item.id} type="button" aria-pressed={selected === item.id}
            aria-label={`Note ${item.id + 1} ${midiNoteName(Math.round(item.n)) || item.s} at ${item.t}s`}
            onClick={() => setSelected(item.id)}
            className="absolute min-w-1 rounded-sm border border-port-bg bg-port-accent/60 hover:bg-port-accent aria-pressed:bg-port-success"
            style={{ opacity: item.remove ? 0.2 : 1, left: `min(${100 * (item.t - from) / span}%, 100% - 4px)`, width: `${100 * item.d / span}%`,
              top: `${100 * (top - (item.n ?? 60)) / rows}%`, height: `${100 / rows}%` }} />
        ))}
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={GHOST_BTN} disabled={!selected} onClick={() => setSelected(selected - 1)}>Previous note</button>
        <span>{selected + 1} / {notes.length} · {midiNoteName(Math.round(edit.n ?? note.n)) || sound}</span>
        <button type="button" className={GHOST_BTN} disabled={selected + 1 >= notes.length} onClick={() => setSelected(selected + 1)}>Next note</button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {note.n !== undefined && <Field name="Pitch" value={edit.n ?? note.n} min={0} max={135} step={1} onChange={(n) => setNote({ n })} />}
        <Field name="Start (s)" value={edit.t ?? note.t} min={0} max={score.seconds - 0.001} step={0.001} onChange={(t) => setNote({ t })} />
        <Field name="Duration (s)" value={edit.d ?? note.d} min={0.005} max={Math.max(score.seconds, note.d)} step={0.005} onChange={(d) => setNote({ d })} />
        <Field name="Velocity" value={edit.velocity ?? note.p?.velocity ?? 1} min={0} max={2} onChange={(velocity) => setNote({ velocity })} />
      </div>
      <MotionEditor key={index} expression data={edit.expression} onChange={(expression) => setNote({ expression })} />
      <details><summary className="cursor-pointer py-2">Note overrides</summary>
        <Parameters prefix="Note " specs={SONG_SYNTH_VOICE_CONTROLS} values={edit.voice} inherited={note.p} onChange={(voice) => setNote({ voice })} />
      </details>
      </>}
      <details>
        <summary className="cursor-pointer py-2">Instrument · {sound} · all notes in layer</summary>
        <select className={FIELD_CLASS} aria-label="Sound" value={sound} onChange={(e) => update({ sound: e.target.value })}>
          {[...SONG_SYNTH_WAVES, ...SONG_SYNTH_DRUMS].map((key) => <option key={key}>{key}</option>)}
        </select>
        <SoundRack {...{ draft, update, note, layer, score }} />
      </details>
      <Sampler sample={draft.sample} update={update} />
      <details><summary className="cursor-pointer py-2">Groove · grid per beat · human timing in seconds</summary>
        <div className="flex flex-wrap gap-1">{Object.entries({ Straight: { grid: 4, quantize: 1 }, Shuffle: { grid: 2, swing: 0.33, accent: 0.12 }, Loose: { grid: 4, swing: 0.1, human: 0.012, accent: 0.2 } }).map(([label, groove]) =>
          <button type="button" key={label} className={GHOST_BTN} onClick={() => update({ groove })}>{label}</button>)}</div>
        <Parameters specs={grooveSpecs} values={draft.groove} inherited={{ grid: 4 }} onChange={(groove) => update({ groove })} />
      </details>
      <MotionEditor data={draft.automation} onChange={(automation) => update({ automation })} score={performed} playing={playing} controls={controls} />
      <Automation patch={draft} update={update} />
      <MixerRack settings={{ ...settings, ...global }} score={score} draft={draft} update={update} change={(delta) => changeGlobal({ ...global, ...delta })}>
        <MotionEditor master data={(global.master ?? settings.master)?.automation} score={performed} playing={playing} controls={controls}
          onChange={(automation) => changeGlobal({ ...global, master: { ...(global.master ?? settings.master), automation } })} />
      </MixerRack>
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 bg-port-bg py-2">
        {draft.sample && (draft.sample.start ?? 0) >= (draft.sample.end ?? 1) && <p role="alert">Move the sample end after its start.</p>}
        <button type="button" className={PRIMARY_BTN} disabled={!dirty || (draft.sample && (draft.sample.start ?? 0) >= (draft.sample.end ?? 1))} onClick={() => apply(draft, global)}>Apply to song</button>
        {dirty && <><span>Apply before switching layers or revising.</span>
          <button type="button" className={GHOST_BTN} onClick={() => { setDraft(patch); changeGlobal({}); setSelected(0); }}>Discard draft</button></>}
        <button type="button" className={GHOST_BTN} onClick={() => { setDraft(patch); changeGlobal({}); setSelected(0); apply(null); }}>Reset layer edits</button>
      </div>
    </div>
  );
}

export default function StudioRoll({ score, source, onChange, disabled, controls, playing, performed = score, focusLane, focusPart = 0 }) {
  const [lane, setLane] = useState(() => Math.max(0, score.tracks.findIndex((item) => item.name === focusLane)));
  const [name, setName] = useState('');
  const [part, setPart] = useState(focusPart);
  const track = score.tracks[lane] ?? score.tracks[0];
  const number = track.layers[part] ? part : 0;
  const settings = readStudio(source);
  const patches = settings.patches ?? [];
  const match = (item) => item.track === track.name && item.layer === number;
  const patch = patches.find(match) ?? { track: track.name, layer: number };
  const addLayer = (newLane) => {
    const label = newLane ? name.trim() : track.name;
    settings.lanes = [...(settings.lanes ?? []), label];
    const target = newLane ? score.tracks.length : lane;
    const layer = newLane ? 0 : track.layers.length;
    settings.patches = [...patches, { track: label, layer, sound: 'sine', add: [{ t: 0, n: 60, d: 0.25 }] }];
    onChange(writeStudio(source, settings), label, layer);
    setLane(target);
    setPart(layer);
    setName('');
  };
  const apply = (next, global = {}) => {
    Object.assign(settings, global);
    const remaining = patches.filter((item) => !match(item));
    if (next?.intensity !== undefined) {
      for (const item of remaining) if (item.track === next.track) delete item.intensity;
    }
    if (next?.group !== undefined) {
      for (const item of remaining) if (item.track === next.track) delete item.group;
      if (next.group === null) delete next.group;
    }
    if (next) remaining.push(next);
    if (remaining.length) settings.patches = remaining;
    else delete settings.patches;
    onChange(writeStudio(source, settings), track.name, number);
  };
  return (
    <details open={!!focusLane} className="rounded border border-port-border p-2 text-xs">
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
        <div className="flex flex-wrap gap-2">
          <button type="button" className={GHOST_BTN} onClick={() => addLayer(false)}>Add layer</button>
          <input className={FIELD_CLASS + ' min-w-0 flex-1'} placeholder="Lane name" aria-label="New lane name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          <button type="button" className={GHOST_BTN} disabled={!name.trim() || score.tracks.some((t) => t.name === name.trim())} onClick={() => addLayer(true)}>Add lane</button>
        </div>
        <LayerEditor {...{ settings, controls, playing, performed }} key={JSON.stringify([track.name, number, source])} score={score} layer={track.layers[number]} patch={patch} apply={apply} />
      </fieldset>
    </details>
  );
}
