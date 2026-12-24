import { linkedControls } from '../../../../../server/lib/songSynth/songSynthPerformance.js';
import LinkedControls, { EffectChoice } from './LinkedControls';
import { barTime } from './scoreLanes';
import { useEffect, useRef, useState } from 'react';
import { MUSIC_CODE_MAX } from '../../../../../server/lib/musicCodeLimits.js';
import { SONG_SYNTH_BUS_CONTROLS as bus } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { busValue } from '../../../../../server/lib/songSynth/songSynthEngine.js';
import { readStudio, writeStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import StudioButton from './StudioButton';
import useStudioSource from './useStudioSource';
import { playheadBar } from './MotionEditor';
import { defaultValue } from './SynthControls';

const dials = { delay: 'Echo', room: 'Room', saturate: 'Heat', middrive: 'Mid drive' };
const levers = { volume: 'Level', width: 'Width' };
const switches = { lowwidth: ['Mono bass', 0, 1], crush: ['Bit crush', 0.65, 0] };

function Dial({ label, value, change }) {
  const start = useRef(null);
  return <label className="flex flex-col items-center gap-1">
    <span className="relative grid size-16 place-items-center rounded-full border border-port-border bg-port-bg focus-within:ring-2 focus-within:ring-port-accent"
      style={{ backgroundImage: 'conic-gradient(from 225deg, var(--color-port-accent, #2bbba5) ' + value * 270 + 'deg, transparent 0)' }}>
      <span className="absolute inset-1 rounded-full bg-port-card shadow-inner" style={{ transform: 'rotate(' + (value * 270 - 135) + 'deg)' }}>
        <span className="absolute left-1/2 top-1 h-3 w-1 -translate-x-1/2 rounded bg-current" />
      </span>
      <span className="relative text-[11px] tabular-nums">{Math.round(value * 100)}</span>
      <input type="range" min="0" max="1" step="0.01" aria-label={label} value={value}
        className="absolute inset-0 h-full w-full cursor-ns-resize touch-none opacity-0"
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.focus();
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { y: e.clientY, value };
        }}
        onLostPointerCapture={() => { start.current = null; }}
        onPointerMove={(e) => {
          if (!start.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          change(Math.min(1, Math.max(0, start.current.value + (start.current.y - e.clientY) / 140)));
        }}
        onChange={(e) => change(Number(e.target.value))} />
    </span>
    {label}
  </label>;
}

// Keep step timestamps relative to the first touch so earlier bars retain
// their authored settings. A second pass through a loop overwrites ties.
function motion(points) {
  const from = points[0][0];
  return { shape: 'step', from, points: points.map(([time, value]) => [Number((time - from).toFixed(5)), value]) };
}

function buildPass(source, parts, groups, macros, pass, end, punch) {
  const settings = readStudio(source);
  const preview = {};
  const replaced = [];
  let start = Infinity;
  if (macros.length || settings.macros) settings.macros = macros;
  const patches = settings.patches ?? [];
  const layerIds = Object.keys(pass).filter((id) => !String(id).startsWith('g:'));
  if (layerIds.length) settings.patches = patches;
  for (const [id, moves] of Object.entries(pass)) {
    if (String(id).startsWith('g:')) {
      const g = Number(id.slice(2));
      const groupSettings = settings.groups?.[g];
      const groupScore = groups[g];
      if (!groupSettings || !groupScore) continue;
      preview[id] = {};
      for (const [key, points] of Object.entries(moves)) {
        const lane = motion(points);
        start = Math.min(start, lane.from);
        const original = groupScore[key];
        if (punch && end <= points.at(-1)[0]) return { error: 'Finish after the last move. For a wrapped pass, use the loop end or turn off Punch in.' };
        if (!punch && original?.points) replaced.push((groupScore.name || 'Group ' + (g + 1)) + ' · ' + key);
        const ranged = punch ? { ...lane, to: end } : lane;
        (groupSettings.automation ??= {})[key] = ranged;
        let base = original;
        while (base?.points) base = base.base;
        preview[id][key] = { ...ranged, to: punch ? end : Infinity, base };
      }
      continue;
    }
    const { name, layer, part, label } = parts[id];
    let patch = patches.find((p) => p.track === name && p.layer === layer);
    if (!patch) {
      patch = { track: name, layer };
      patches.push(patch);
    }
    preview[id] = {};
    for (const [key, points] of Object.entries(moves)) {
      const lane = motion(points);
      start = Math.min(start, lane.from);
      const original = part.bus[key];
      if (punch) {
        if (end <= points.at(-1)[0]) return { error: 'Finish after the last move. For a wrapped pass, use the loop end or turn off Punch in.' };
        (patch.punches ??= []).push({ key, from: lane.from, to: end, points: lane.points });
        if (patch.punches.length > 64) return { error: 'Remove a punch in the piano roll before adding another.' };
        preview[id][key] = { ...lane, to: end, punch: true, base: original };
      } else {
        if (original?.points) replaced.push(label + ' · ' + key);
        if (patch.punches) patch.punches = patch.punches.filter((p) => p.key !== key);
        (patch.automation ??= {})[key] = lane;
        let base = original;
        while (base?.points) base = base.base;
        preview[id][key] = { ...lane, to: Infinity, base };
      }
    }
  }
  if (patches.length > 64) return { error: 'All 64 layer patches are in use. Free one before applying.' };
  const code = writeStudio(source, settings);
  return { preview, start, code, replaced, error: code.length > MUSIC_CODE_MAX ? 'Pass exceeds the song source limit. Reduce points or shorten the pass.' : '' };
}

export default function LiveRemix({ score, controls, source, playing, blocked = false, onChange, loop }) {
  const parts = score.tracks.flatMap((t) => t.layers.map((part, i) => ({
    name: t.name, layer: i, part, label: t.name + (t.layers.length > 1 ? ' · ' + (i + 1) : ''),
  })));
  const [index, choose] = useState(0);
  const [held, hold] = useState({});
  const [pass, store] = useState({});
  const [mode, setMode] = useState('live');
  const [notice, notify] = useState('');
  const [effect, pick] = useState('buslpf');
  const [macros, edit] = useState(score.macros ?? []);
  const [punch, setPunch] = useState(!!loop);
  const [reduction, reduce] = useState(1);
  const [end, stopAt] = useState(score.bars);
  const [resetId, bump] = useState(0);
  const touched = useRef(new Map());
  const { part } = parts[index] ?? {};
  const writing = mode === 'write';
  const audition = mode === 'preview';
  const count = Object.values(pass).reduce((n, moves) => n + Object.keys(moves).length, 0);
  const dirty = count > 0 || Object.keys(held).length > 0;
  const edited = JSON.stringify(macros) !== JSON.stringify(score.macros ?? []);
  const groups = score.groups ?? [];
  const clear = () => {
    for (const entry of touched.current.values()) {
      if (entry.group !== undefined) controls.setGroupRemix?.(entry.group, null);
      else controls.setRemix(entry.name, entry.layer, null);
    }
    touched.current.clear();
  };
  useEffect(() => clear, [controls, source]);
  const drop = () => {
    hold({});
    store({});
    setMode('live');
    notify('');
    reduce(1);
    stopAt(score.bars);
    if (dirty) bump(resetId + 1);
  };
  const setWritten = useStudioSource(source, (own) => {
    drop();
    if (index >= parts.length) choose(0);
    if (!own) edit(score.macros ?? []);
  });
  if (!part || !controls?.setRemix) return null;
  let invalid = '';
  try { linkedControls(macros, score); } catch (error) { invalid = error.message; }
  // Keep the original recording in memory until Apply. Thin the preview and
  // export together, retaining both endpoints and each target's first touch.
  let removed = 0;
  const reduced = {};
  for (const [id, moves] of Object.entries(pass)) {
    reduced[id] = {};
    for (const [key, points] of Object.entries(moves)) {
      reduced[id][key] = points.filter((_, i) => i % reduction === 0 || i === points.length - 1);
      removed += points.length - reduced[id][key].length;
    }
  }
  const result = buildPass(source, parts, groups, macros, reduced, writing ? score.bars : end, punch);
  const monitor = (values) => {
    for (const [id, changes] of Object.entries(values)) {
      if (String(id).startsWith('g:')) {
        const group = Number(id.slice(2));
        touched.current.set(id, { group });
        controls.setGroupRemix?.(group, changes);
      } else {
        const p = parts[id];
        touched.current.set(id, p);
        controls.setRemix(p.name, p.layer, changes);
      }
    }
  };
  const current = (key) => held[index]?.[key] ?? busValue(part.bus[key], playheadBar(score, controls), defaultValue(key, bus[key]));
  const add = (values) => {
    const time = Number(playheadBar(score, controls).toFixed(5));
    const next = { ...pass };
    for (const [id, moves] of Object.entries(values)) {
      next[id] = { ...pass[id] };
      for (const [key, value] of Object.entries(moves)) {
        const points = (pass[id]?.[key] ?? []).filter(([at]) => at !== time);
        if (points.length >= 1024) {
          notify('Point limit reached. Finish this pass before recording more.');
          return false;
        }
        points.push([time, value]);
        next[id][key] = points.sort(([a], [b]) => a - b);
      }
    }
    store(next);
    return true;
  };
  const locked = !playing || count > 0 && !writing;
  const move = (targets) => {
    if (locked) return;
    const delta = {};
    const next = { ...held };
    for (const [id, key, value] of targets) {
      (delta[id] ??= {})[key] = Number(value.toFixed(5));
      next[id] = { ...held[id], ...delta[id] };
    }
    if (writing && !add(delta)) return;
    hold(next);
    monitor(Object.fromEntries(Object.keys(delta).map((id) => [id, next[id]])));
  };
  const change = (key, value) => move([[index, key, value]]);
  const preview = () => {
    setMode('preview');
    monitor(result.preview);
    const bar = Math.floor(result.start);
    const seconds = barTime(score, bar) + (result.start - bar) * (barTime(score, bar + 1) - barTime(score, bar));
    controls.seek(Math.max(0, seconds - 1));
  };
  const reset = () => { clear(); drop(); };
  const write = () => { setWritten(result.code); onChange(result.code); };
  const { min, max } = bus[effect];
  const log = min > 0 && max / min >= 100;
  const value = current(effect);
  let step = '';
  if (writing) step = 'Recording moves.';
  else if (audition) step = 'Replaying the pass.';
  else if (count > 0) step = 'Pass recorded.';
  return <details className="@container rounded-lg border border-port-border bg-port-bg p-3 text-xs">
    <summary className="cursor-pointer font-medium">Live remix · {writing ? 'Recording' : audition ? 'Preview' : 'Monitor'} · {count} recorded controls</summary>
    <span role="status" className="sr-only">{step}</span>
    <div className="my-3 flex flex-wrap items-center gap-2">
      <select aria-label="Remix layer" className={FIELD_CLASS + ' max-w-full'} value={index}
        onChange={(e) => choose(Number(e.target.value))}>
        {parts.map((p, i) => <option value={i} key={i}>{p.label}</option>)}
      </select>
      <StudioButton primary={writing} off={!writing && (!playing || count > 0 || !!invalid)}
        onClick={() => {
          if (writing) {
            stopAt(loop?.[1] ?? Number(playheadBar(score, controls).toFixed(5)));
            setMode('live');
          } else if (add(held)) setMode('write');
        }}>{writing ? 'Finish pass' : 'Record moves'}</StudioButton>
      <StudioButton off={!playing || writing || !count || !!result.error} onClick={preview}>Replay pass</StudioButton>
      <StudioButton primary off={blocked || writing || !count || !!result.error} onClick={write}>Apply pass to song</StudioButton>
      <StudioButton off={!dirty && !writing} onClick={reset}>Discard / reset</StudioButton>
      <label><input type="checkbox" checked={punch} disabled={audition} onChange={(e) => setPunch(e.target.checked)} /> Punch in</label>
      <span>{punch ? 'Restore earlier automation after ' + (loop ? 'the loop ends' : 'Finish pass') : 'Replace touched lanes'}</span>
    </div>
    {/* Not `disabled`: Space pauses the song from a dial, which would then drop the keyboard. */}
    <fieldset aria-disabled={locked}
      className="flex min-w-0 flex-wrap items-center justify-evenly gap-4 rounded-lg border border-port-border bg-port-card p-3">
      {Object.entries(dials).map(([key, label]) => <Dial key={key} label={label} value={current(key)} change={(v) => change(key, v)} />)}
      {Object.entries(levers).map(([key, label]) => <label className="flex flex-col items-center gap-1" key={key}>
        <input type="range" aria-label={label} className="h-24 w-11 touch-none accent-port-accent" min="0" max="2" step="0.01"
          style={{ writingMode: 'vertical-lr', direction: 'rtl' }} value={current(key)} onChange={(e) => change(key, Number(e.target.value))} />
        {label} {current(key).toFixed(2)}
      </label>)}
      <div className="grid gap-2">{Object.entries(switches).map(([key, [label, on, off]]) => {
        const active = key === 'lowwidth' ? current(key) === 0 : current(key) > 0;
        return <button key={key} type="button" role="switch" aria-checked={active} className={`${GHOST_BTN} min-h-[44px]`}
          onClick={() => change(key, active ? off : on)}>
          <span className={'flex w-9 rounded-full p-1 ' + (active ? 'justify-end bg-port-accent' : 'bg-port-border')}>
            <span className="size-3 rounded-full bg-port-card" />
          </span>{label}
        </button>;
      })}</div>
    </fieldset>
    <div className="my-2 grid grid-cols-2 items-center gap-2 @lg:grid-cols-4">
      <EffectChoice label="Live effect" value={effect} onChange={pick} />
      <span className="tabular-nums">{Number(value.toFixed(4))}</span>
      {/* The slider can hold a logarithm: its text is the value beside it. */}
      <input aria-label={'Live ' + effect} aria-valuetext={String(Number(value.toFixed(4)))} type="range" aria-disabled={locked} className="col-span-2 h-9 w-full touch-none accent-port-accent"
        min={log ? Math.log(min) : min} max={log ? Math.log(max) : max} step="any" value={log ? Math.log(value) : value}
        onChange={(e) => change(effect, log ? Math.exp(Number(e.target.value)) : Number(e.target.value))} />
    </div>
    <p className="mb-2 text-port-text-muted">Filter cutoff uses Hz. Delay feedback needs Echo. Enable the relevant effect before adjusting its rate or tone.</p>
    <LinkedControls key={resetId} {...{ parts, groups, index, macros, move }} change={edit} disabled={locked || !!invalid} editing={!dirty && !writing} />
    <StudioButton primary off={blocked || !edited || dirty || writing || !!invalid || !!result.error} onClick={write}>Save mappings to song</StudioButton>
    <p className="mt-2">{!playing && 'Start playback to perform. '}Drag dials vertically. Switch layers during a pass. Apply, then Save as take to keep the remix.</p>
    <p className="my-1 tabular-nums">{MUSIC_CODE_MAX - (result.code?.length ?? source.length)} characters left · {Object.keys(pass).length} layers recorded</p>
    {count > 0 && !writing && <div className="flex flex-wrap items-center gap-2">Point density
      <select aria-label="Point density" className={FIELD_CLASS + ' max-w-36'} disabled={audition} value={reduction} onChange={(e) => reduce(Number(e.target.value))}>
        {[1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024].map((n) => <option key={n} value={n}>{n === 1 ? 'Original' : '1 in ' + n}</option>)}
      </select>
      {removed > 0 && <span>{removed} points omitted</span>}
      <StudioButton off={!audition} onClick={() => { monitor(held); setMode('live'); }}>Return to settings</StudioButton>
    </div>}
    {!!result.replaced?.length && <p role="status">Applying replaces timed automation for {result.replaced.join(', ')}. Punch in to preserve it outside this pass.</p>}
    {(invalid || result.error || notice) && <p role="alert">{invalid || result.error || notice}</p>}
  </details>;
}
