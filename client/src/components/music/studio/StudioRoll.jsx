import { useState } from 'react';
import { SONG_SYNTH_WAVES, SONG_SYNTH_DRUMS, SONG_SYNTH_VOICE_CONTROLS, SONG_SYNTH_BUS_CONTROLS } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { chopIndexForNote, isChoppedSample } from '../../../../../server/lib/songSynth/songSynthSample.js';
import { readStudio, writeStudio, STUDIO_CURVE_NAMES } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { vocalNotes } from '../../../../../server/lib/songSynth/songSynthVocal.js';
import { midiNoteName } from '../../../lib/pianoKeyboard';
import useSwapFocus from '../../../hooks/useSwapFocus';
import DraftNumber from '../../ui/DraftNumber';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import MotionEditor from './MotionEditor';
import StudioButton from './StudioButton';
import { MidiCapture, Sampler } from './StudioInputs';
import { sampleIdentity } from './SamplerChopEditor';
import { SoundRack, MixerRack, Parameters, VocoderModulator, grooveSpecs } from './SynthControls';
import useStudioSource from './useStudioSource';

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

function LayerEditor({ source, score, performed, layer, patch, settings, apply, blocked, playing, controls }) {
  const [draft, setDraft] = useState(patch);
  const [global, changeGlobal] = useState({});
  const [picked, pick] = useState(null); // The studio index of a note: its place in the list changes when an edit sorts it.
  const [phrase, focus] = useState(null);
  const [grid, snap] = useState(4);
  const [ghost, show] = useState('');
  const [lastMidiNote, setLastMidiNote] = useState(null);
  const saveRef = useSwapFocus(draft.punches?.length);
  const discard = () => { setDraft(patch); changeGlobal({}); pick(null); };
  const setWritten = useStudioSource(source, (own) => { if (!own) { discard(); focus(null); } });
  const commit = (next, carrier) => { setDraft(next); setWritten(apply(next, global, carrier)); };
  const update = (fields) => setDraft((prev) => ({ ...prev, ...fields }));
  const append = (notes) => setDraft((prev) => ({ ...prev, add: [...(prev.add ?? []), ...notes] }));
  const nextIndex = layer.nextIndex ?? layer.notes.length;
  const added = (draft.add ?? []).slice(patch.add?.length ?? 0).map(({ t, d, n, velocity }, i) => ({
    t, d, n, p: { velocity }, s: draft.sound || layer.notes[0]?.s || 'sine', studioIndex: nextIndex + i,
  }));
  const notes = [...layer.notes, ...added];
  const selected = Math.max(0, notes.findIndex((item, i) => (item.studioIndex ?? i) === picked));
  const setSelected = (i) => pick(notes[i].studioIndex ?? i);
  const page = Math.floor(selected / 64);
  const note = notes[selected] ?? { t: 0, d: 0.25, n: 60, s: draft.sound ?? 'sine' };
  const index = note.studioIndex ?? selected;
  const edit = draft.notes?.[index] ?? note.anchor ?? { at: note.t, pitch: note.n };
  const setNote = (fields) => update({ notes: { ...draft.notes, [index]: { ...edit, ...fields } } });
  const beats = phrase?.beats ?? score.beats;
  const step = score.barSeconds / beats / grid;
  const start = (phrase?.from ?? 0) * score.barSeconds;
  const end = (phrase?.to ?? score.bars) * score.barSeconds;
  const inside = (t) => t >= start && t < end;
  const items = notes.map((item, id) => ({ ...item, ...draft.notes?.[item.studioIndex ?? id], id }));
  const region = phrase ? items.filter((item) => inside(item.t)) : items.slice(page * 64, page * 64 + 64);
  const cursor = phrase ? region.findIndex((v) => v.id === selected) : selected;
  const total = phrase ? region.length : notes.length;
  const offset = phrase ? Math.max(0, Math.floor(cursor / 256) * 256) : 0;
  const events = region.slice(offset, offset + 256);
  const from = phrase ? start : Math.min(...events.map((item) => item.t));
  const span = Math.max(0.005, (phrase ? end : Math.max(...events.map((item) => item.t + item.d))) - from);
  const ghosts = (score.tracks[ghost]?.layers.flatMap((l) => l.notes.filter((v) => v.t >= from && v.t < from + span)) ?? []).slice(0, 256);
  const activeSample = Object.hasOwn(draft, 'sample') ? draft.sample : layer.sample;
  const chopped = isChoppedSample(activeSample);
  const chopCount = chopped ? activeSample.cuts.length - 1 : 0;
  const chopRoot = chopped ? Math.round(activeSample.root ?? 60) : 0;
  const pitchLabel = (midi) => {
    const name = midiNoteName(Math.round(midi));
    if (!chopped || !Number.isFinite(midi)) return name;
    const chopIdx = chopIndexForNote(activeSample, midi);
    return chopIdx >= 0 ? `${name} · Chop ${chopIdx + 1}` : name;
  };
  const pitches = [...events, ...ghosts].map((item) => item.n ?? 60);
  const fallbackPitch = chopped ? chopRoot : 60;
  const lowPitch = pitches.length ? Math.min(...pitches) : fallbackPitch;
  const highPitch = pitches.length ? Math.max(...pitches) : fallbackPitch;
  const minRow = chopped ? Math.min(lowPitch, chopRoot) : lowPitch;
  const top = chopped ? Math.max(highPitch, chopRoot + chopCount - 1) : highPitch;
  const rows = Math.max(4, top - minRow + 1);
  const rollHeightPx = Math.max(144, rows * 20);
  const place = (item) => ({
    left: 'min(' + 100 * (item.t - from) / span + '%, 100% - 4px)',
    width: 100 * Math.min(item.d, from + span - item.t) / span + '%',
    top: 100 * (top - (item.n ?? 60)) / rows + '%', height: 100 / rows + '%',
  });
  const transform = (delta) => {
    const changes = { ...draft.notes };
    for (const item of region) {
      const base = notes[item.id];
      const key = base.studioIndex ?? item.id;
      if (item.remove || (delta && item.n === undefined)) continue;
      const fields = delta ? { n: Math.min(135, Math.max(0, item.n + delta)) }
        : { t: Math.min(end - step, start + Math.round((item.t - start) / step) * step) };
      changes[key] = { ...(changes[key] ?? base.anchor ?? { at: base.t, pitch: base.n }), ...fields };
    }
    update({ notes: changes });
  };
  const fit = (range) => {
    focus(range);
    if (!range) return;
    const first = items.find((item) => item.t >= range.from * score.barSeconds && item.t < range.to * score.barSeconds);
    if (first) setSelected(first.id);
  };
  const sound = draft.sound || note.s;
  let vocalError;
  if (draft.sample?.origin === 'chimera') {
    try { vocalNotes(draft.sample.phrase); } catch (error) { vocalError = error.message; }
  }
  const invalidSlice = draft.sample && !isChoppedSample(draft.sample) && (draft.sample.start ?? 0) >= (draft.sample.end ?? 1);
  // "Master" is stored as no group at all, so it is a change only while the lane has a group.
  const routed = settings.patches?.some((item) => item.track === draft.track && item.group !== undefined);
  const saved = draft.group === null && !routed ? { ...draft, group: undefined } : draft;
  const dirty = JSON.stringify([saved, { ...settings, ...global }]) !== JSON.stringify([patch, settings]);
  const add = (offset) => {
    const d = edit.d ?? note.d;
    const at = cursor < 0 ? start : (edit.t ?? note.t) + offset * d;
    const t = notes.length && inside(at) ? at : start;
    append([{ t: t >= score.seconds ? 0 : t, d, n: edit.n ?? note.n ?? 60, velocity: edit.velocity ?? note.p?.velocity ?? 1 }]);
    pick(nextIndex + added.length);
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={GHOST_BTN} onClick={() => add(1)}>Add note</button>
        {cursor >= 0 && notes.length > 0 && <>
          <button type="button" className={GHOST_BTN} onClick={() => add(0)}>Stack note</button>
          <button type="button" className={GHOST_BTN} onClick={() => setNote({ remove: !edit.remove })}>{edit.remove ? 'Restore note' : 'Delete note'}</button>
        </>}
        <MidiCapture {...{ append, controls, playing, score, performed }} onMidiNote={setLastMidiNote} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={GHOST_BTN} onClick={() => fit(phrase ? null : { from: 0, to: score.bars })}>{phrase ? 'Note pages' : 'Select phrase'}</button>
        {performed.sections?.map((section) => <button key={section.start} type="button" className={GHOST_BTN + ' max-w-full break-all'}
          onClick={() => fit({ from: section.from, to: section.to, beats: performed.meters[section.start] })}>Fit {section.name}</button>)}
        <label>Ghost lane<select className={FIELD_CLASS} value={ghost} onChange={(e) => show(e.target.value)}>
          <option value="">None</option>{score.tracks.map((track, i) => <option key={i} value={i}>{track.name}</option>)}
        </select></label>
      </div>
      {performed.sections && <p>Notes and MIDI capture edit the source of all repeats. Section transpose is applied on playback.</p>}
      {phrase && <div className="flex flex-wrap items-end gap-2">
        <label>Source start<DraftNumber value={phrase.from + 1} min={1} max={phrase.to} integer onCommit={(bar) => fit({ ...phrase, from: bar - 1 })}>
          {(field) => <input className={FIELD_CLASS + ' w-20'} type="number" {...field} />}
        </DraftNumber></label>
        <label>Source end<DraftNumber value={phrase.to} min={phrase.from + 1} max={score.bars} integer onCommit={(to) => fit({ ...phrase, to })}>
          {(field) => <input className={FIELD_CLASS + ' w-20'} type="number" {...field} />}
        </DraftNumber></label>
        <label>Steps per beat<select className={FIELD_CLASS} value={grid} onChange={(e) => snap(Number(e.target.value))}>
          {[1, 2, 3, 4, 6, 8].map((v) => <option key={v}>{v}</option>)}
        </select></label>
        <button className={GHOST_BTN} type="button" disabled={!region.length} onClick={() => transform(0)}>Snap phrase</button>
        {[-1, 1].map((n) => <button key={n} type="button" className={GHOST_BTN} disabled={!region.length} onClick={() => transform(n)}>Transpose {n > 0 ? '+1' : '−1'}</button>)}
        <p>{beats} beats per bar · {region.length} starts in range · edits affect every repeat. {region.length > 256 && 'Showing 256 notes at a time.'}</p>
      </div>}
      {notes.length > 0 && <>
      {chopped ? (
        <div className="flex max-h-96 min-w-0 overflow-y-auto rounded border border-port-border bg-port-bg">
          <div className="w-28 shrink-0 border-r border-port-border bg-port-card/40" style={{ height: rollHeightPx }}>
            {Array.from({ length: rows }, (_, rowIndex) => {
              const midi = top - rowIndex;
              const chopIdx = chopIndexForNote(activeSample, midi);
              return (
                <div
                  key={midi}
                  style={{ height: `${100 / rows}%` }}
                  className={`flex items-center truncate border-b border-port-border/30 px-1.5 text-[10px] tabular-nums ${
                    chopIdx >= 0 ? 'text-port-text' : 'text-port-text-muted/60'
                  }`}
                >
                  {chopIdx >= 0 ? `${midiNoteName(midi)} · Chop ${chopIdx + 1}` : midiNoteName(midi)}
                </div>
              );
            })}
          </div>
          <fieldset
            className="relative min-w-0 flex-1 overflow-hidden bg-port-bg"
            style={{
              height: rollHeightPx,
              ...(phrase ? {
                backgroundImage: 'linear-gradient(to right, #8886 1px, transparent 1px),linear-gradient(to right, #8883 1px, transparent 1px)',
                backgroundSize: 100 * score.barSeconds / span + '% 100%, ' + 100 * step / span + '% 100%',
              } : {}),
            }}
          >
            <legend className="sr-only">Piano roll</legend>
            {ghosts.map((item, i) => <span aria-hidden="true" key={i} className="pointer-events-none absolute min-w-1 rounded-sm bg-port-text-muted/40" style={place(item)} />)}
            {events.map((item) => (
              <button key={item.id} type="button" aria-pressed={selected === item.id}
                aria-label={`Note ${item.id + 1} ${pitchLabel(item.n) || item.s} at ${item.t}s${item.remove ? ', deleted' : ''}`}
                onClick={() => setSelected(item.id)}
                className="absolute min-w-1 rounded-sm border border-port-bg bg-port-accent/60 hover:bg-port-accent aria-pressed:bg-port-success"
                style={{ opacity: item.remove ? 0.2 : 1, ...place(item) }} />
            ))}
          </fieldset>
        </div>
      ) : (
        <fieldset className="relative h-36 min-w-0 overflow-hidden rounded bg-port-bg" style={phrase ? {
          backgroundImage: 'linear-gradient(to right, #8886 1px, transparent 1px),linear-gradient(to right, #8883 1px, transparent 1px)',
          backgroundSize: 100 * score.barSeconds / span + '% 100%, ' + 100 * step / span + '% 100%',
        } : undefined}>
          <legend className="sr-only">Piano roll</legend>
          {ghosts.map((item, i) => <span aria-hidden="true" key={i} className="pointer-events-none absolute min-w-1 rounded-sm bg-port-text-muted/40" style={place(item)} />)}
          {events.map((item) => (
            <button key={item.id} type="button" aria-pressed={selected === item.id}
              aria-label={`Note ${item.id + 1} ${midiNoteName(Math.round(item.n)) || item.s} at ${item.t}s${item.remove ? ', deleted' : ''}`}
              onClick={() => setSelected(item.id)}
              className="absolute min-w-1 rounded-sm border border-port-bg bg-port-accent/60 hover:bg-port-accent aria-pressed:bg-port-success"
              style={{ opacity: item.remove ? 0.2 : 1, ...place(item) }} />
          ))}
        </fieldset>
      )}
      {cursor >= 0 && <>
      <div className="flex flex-wrap items-center gap-2">
        <StudioButton off={!cursor} onClick={() => setSelected(phrase ? region[cursor - 1].id : selected - 1)}>Previous note</StudioButton>
        <span role="status">{cursor + 1} / {total} · {pitchLabel(edit.n ?? note.n) || sound}{edit.remove && ' · deleted'}</span>
        <StudioButton off={cursor + 1 >= total} onClick={() => setSelected(phrase ? region[cursor + 1].id : selected + 1)}>Next note</StudioButton>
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
      </>}
      <details>
        <summary className="cursor-pointer py-2">Instrument · {sound} · all notes in layer</summary>
        <select className={FIELD_CLASS} aria-label="Sound" value={sound} onChange={(e) => update({ sound: e.target.value })}>
          {[...SONG_SYNTH_WAVES, ...SONG_SYNTH_DRUMS].map((key) => <option key={key}>{key}</option>)}
        </select>
        <SoundRack {...{ draft, update, note, layer, score }} />
      </details>
      <Sampler
        bpm={score.bpm}
        sample={draft.sample}
        pcm={layer.pcm && sampleIdentity(draft.sample) === sampleIdentity(layer.sample) ? layer.pcm : null}
        lastMidiNote={lastMidiNote}
        update={update}
        vocoder={
        <VocoderModulator score={score} sourceLane={draft.track} disabled={invalidSlice || blocked} onRoute={(carrier) => {
          const curves = { ...draft.curves };
          const automation = { ...draft.automation };
          delete curves.volume;
          delete automation.volume;
          const punches = draft.punches?.filter(({ key }) => key !== 'volume');
          commit({ ...draft, curves, automation, punches, effects: { ...draft.effects, volume: 0 } }, carrier);
        }} />
      } />
      <details><summary className="cursor-pointer py-2">Groove · grid per beat · human timing in seconds</summary>
        <div className="flex flex-wrap gap-1">{Object.entries({ Straight: { grid: 4, quantize: 1 }, Shuffle: { grid: 2, swing: 0.33, accent: 0.12 }, Loose: { grid: 4, swing: 0.1, human: 0.012, accent: 0.2 } }).map(([label, groove]) =>
          <button type="button" key={label} className={GHOST_BTN} onClick={() => update({ groove })}>{label}</button>)}</div>
        <Parameters specs={grooveSpecs} values={draft.groove} inherited={{ grid: 4 }} onChange={(groove) => update({ groove })} />
      </details>
      <MotionEditor data={draft.automation} onChange={(automation) => update({ automation })} score={performed} playing={playing} controls={controls} />
      {draft.punches?.map(({ key, from, to }, i) => <div className="flex flex-wrap items-center gap-2" key={i}>
        {key} · punch {from}–{to}
        <button className={GHOST_BTN} type="button" onClick={() => update({ punches: draft.punches.filter((_, j) => j !== i) })}>Remove punch</button>
      </div>)}
      <Automation patch={draft} update={update} />
      <MixerRack groupMotion={(group, data, onChange) => <MotionEditor group={group + 1} score={performed} {...{ data, onChange, playing, controls }} />}
        settings={{ ...settings, ...global }} score={score} draft={draft} update={update} change={(delta) => changeGlobal({ ...global, ...delta })}>
        <MotionEditor master data={(global.master ?? settings.master)?.automation} score={performed} playing={playing} controls={controls}
          onChange={(automation) => changeGlobal({ ...global, master: { ...(global.master ?? settings.master), automation } })} />
      </MixerRack>
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 bg-port-bg py-2">
        {invalidSlice && <p role="alert">Move the sample end after its start.</p>}
        {vocalError && <p role="alert">{vocalError}</p>}
        <StudioButton ref={saveRef} primary off={blocked || !dirty || !!vocalError || invalidSlice} onClick={() => commit(draft)}>Apply to song</StudioButton>
        {dirty && <span>Apply before switching layers or revising.</span>}
        <StudioButton off={!dirty} onClick={discard}>Discard draft</StudioButton>
        <StudioButton off={blocked} onClick={() => { discard(); apply(null); }}>Reset layer edits</StudioButton>
      </div>
    </div>
  );
}

export default function StudioRoll({ score, source, onChange, blocked = false, controls, playing, performed = score, focusLane, focusPart = 0 }) {
  const [open, setOpen] = useState(!!focusLane);
  const [place, setPlace] = useState({ track: focusLane, layer: focusPart });
  const [next, setNext] = useState(null); // The lane or layer to show as soon as the song has it.
  const [asked, setAsked] = useState(place);
  const [name, setName] = useState('');
  if (focusLane !== asked.track || focusPart !== asked.layer) {
    const wanted = { track: focusLane, layer: focusPart };
    setAsked(wanted);
    setNext(wanted);
    if (focusLane) setOpen(true);
  }
  if (next && score.tracks.some((item) => item.name === next.track && item.layers[next.layer])) {
    setPlace(next);
    setNext(null);
  }
  const go = (track, layer) => { setPlace({ track, layer }); setNext(null); };
  const track = score.tracks.find((item) => item.name === place.track) ?? score.tracks[0];
  const number = track.layers[place.layer] ? place.layer : 0;
  const settings = readStudio(source);
  const patches = settings.patches ?? [];
  const match = (item) => item.track === track.name && item.layer === number;
  const patch = patches.find(match) ?? { track: track.name, layer: number };
  const addLayer = (newLane) => {
    const label = newLane ? name.trim() : track.name;
    const layer = newLane ? 0 : track.layers.length;
    setNext({ track: label, layer });
    setName('');
    onChange(writeStudio(source, {
      ...settings,
      lanes: [...(settings.lanes ?? []), label],
      patches: [...patches, { track: label, layer, sound: 'sine', add: [{ t: 0, n: 60, d: 0.25 }] }],
    }), label, layer);
  };
  const apply = (edited, global = {}, carrier) => {
    // Intensity and mix group belong to the whole lane: its other layers must not set them too.
    const lane = ['intensity', 'group'].filter((key) => edited?.[key] !== undefined);
    const remaining = patches.filter((item) => !match(item)).map((item) => (
      item.track === track.name ? Object.fromEntries(Object.entries(item).filter(([key]) => !lane.includes(key))) : item));
    if (edited) remaining.push(edited.group === null ? { ...edited, group: undefined } : edited);
    if (carrier) {
      const patchIndex = remaining.findIndex((item) => item.track === carrier.track && item.layer === carrier.layer);
      const routed = { ...remaining[patchIndex], ...carrier, vocodeBy: track.name };
      if (patchIndex === -1) remaining.push(routed);
      else remaining[patchIndex] = routed;
    }
    const { patches: _, ...rest } = { ...settings, ...global };
    const written = writeStudio(source, remaining.length ? { ...rest, patches: remaining } : rest);
    onChange(written, track.name, number);
    return written;
  };
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="rounded border border-port-border p-2 text-xs">
      <summary className="cursor-pointer">Piano roll · instrument · automation</summary>
      <fieldset className="mt-2 min-w-0 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <select aria-label="Edit lane" className={FIELD_CLASS} value={track.name} onChange={(event) => go(event.target.value, 0)}>
            {score.tracks.map((item) => <option key={item.name}>{item.name}</option>)}
          </select>
          <select aria-label="Edit layer" className={FIELD_CLASS} value={number} onChange={(event) => go(track.name, Number(event.target.value))}>
            {track.layers.map((_layer, i) => <option key={i} value={i}>Layer {i + 1}</option>)}
          </select>
        </div>
        <div className="flex flex-wrap gap-2">
          <StudioButton off={blocked} onClick={() => addLayer(false)}>Add layer</StudioButton>
          <input className={FIELD_CLASS + ' min-w-0 flex-1'} placeholder="Lane name" aria-label="New lane name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          <StudioButton off={blocked || !name.trim() || score.tracks.some((t) => t.name === name.trim())} onClick={() => addLayer(true)}>Add lane</StudioButton>
        </div>
        <LayerEditor key={JSON.stringify([track.name, number])} {...{ source, settings, controls, playing, performed, score, blocked }}
          layer={track.layers[number]} patch={patch} apply={apply} />
      </fieldset>
    </details>
  );
}
