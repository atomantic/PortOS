import { useEffect, useRef, useState } from 'react';
import { MUSIC_CODE_MAX } from '../../../../../server/lib/musicCodeLimits.js';
import { SONG_SYNTH_BUS_CONTROLS as bus } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { busValue } from '../../../../../server/lib/songSynth/songSynthEngine.js';
import { readStudio, writeStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import { FIELD_CLASS, GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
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

export default function LiveRemix({ score, controls, source, playing, disabled, onChange }) {
  const parts = score.tracks.flatMap((t) => t.layers.map((part, i) => ({
    name: t.name, layer: i, part, label: t.name + (t.layers.length > 1 ? ' · ' + (i + 1) : ''),
  })));
  const [index, choose] = useState(0);
  const [held, hold] = useState({});
  const [pass, store] = useState({});
  const [mode, setMode] = useState('live');
  const [notice, notify] = useState('');
  const { name, layer, part } = parts[index] ?? parts[0] ?? {};
  const writing = mode === 'write';
  const audition = mode === 'preview';
  const keys = Object.keys(pass);
  const dirty = keys.length > 0 || Object.keys(held).length > 0;
  useEffect(() => () => controls?.setRemix?.(name, layer, null), [controls, name, layer]);
  if (!part || !controls?.setRemix) return null;
  const settings = readStudio(source);
  const patches = settings.patches ?? [];
  const patch = patches.find((p) => p.track === name && p.layer === layer);
  const replaced = keys.filter((key) => patch?.automation?.[key]);
  const monitor = (values) => controls.setRemix(name, layer, values);
  const current = (key) => held[key] ?? busValue(part.bus[key], playheadBar(score, controls), defaultValue(key, bus[key]));
  const add = (values) => {
    const time = Number(playheadBar(score, controls).toFixed(5));
    const next = { ...pass };
    for (const [key, value] of Object.entries(values)) {
      const points = (pass[key] ?? []).filter(([at]) => at !== time);
      if (points.length >= 1024) {
        notify('Point limit reached. Finish this pass before recording more.');
        setMode('live');
        return false;
      }
      points.push([time, value]);
      next[key] = points.sort(([a], [b]) => a - b);
    }
    store(next);
    return true;
  };
  const change = (key, value) => {
    const move = { [key]: Number(value.toFixed(3)) };
    if (writing && !add(move)) return;
    const updated = { ...held, ...move };
    hold(updated);
    monitor(updated);
  };
  const automation = Object.fromEntries(keys.map((key) => [key, motion(pass[key])]));
  const preview = () => {
    const values = {};
    for (const key of keys) {
      const original = part.bus[key];
      values[key] = { ...automation[key], to: score.bars, base: original?.points ? original.base : original };
    }
    setMode('preview');
    monitor(values);
    controls.seek(0);
  };
  const reset = () => {
    monitor(null);
    hold({});
    store({});
    setMode('live');
    notify('');
  };
  const apply = () => {
    if (!patch && patches.length >= 64) return notify('All 64 layer patches are in use. Free one before applying.');
    const next = { ...patch, track: name, layer, automation: { ...patch?.automation, ...automation } };
    const code = writeStudio(source, { ...settings, patches: patch ? patches.map((p) => p === patch ? next : p) : [...patches, next] });
    if (code.length > MUSIC_CODE_MAX) return notify('Pass exceeds the song source limit. Discard and record a shorter pass.');
    onChange(code);
  };
  return <details className="rounded-lg border border-port-border bg-port-bg p-3 text-xs">
    <summary className="cursor-pointer font-medium">Live remix · {writing ? 'Recording' : audition ? 'Preview' : 'Monitor'} · {keys.length} recorded controls</summary>
    <div className="my-3 flex flex-wrap items-center gap-2">
      <select aria-label="Remix layer" className={FIELD_CLASS} value={index} disabled={dirty || writing || disabled}
        onChange={(e) => choose(Number(e.target.value))}>
        {parts.map((p, i) => <option value={i} key={i}>{p.label}</option>)}
      </select>
      <button type="button" className={writing ? PRIMARY_BTN : GHOST_BTN} disabled={disabled || !writing && (!playing || keys.length > 0)}
        onClick={() => {
          if (writing) setMode('live');
          else if (add(held)) setMode('write');
        }}>{writing ? 'Finish pass' : 'Record moves'}</button>
      <button type="button" className={GHOST_BTN} disabled={!playing || writing || !keys.length || disabled} onClick={preview}>Replay pass</button>
      <button type="button" className={PRIMARY_BTN} disabled={disabled || writing || !keys.length} onClick={apply}>Apply pass to song</button>
      <button type="button" className={GHOST_BTN} disabled={!dirty && !writing} onClick={reset}>Discard / reset</button>
    </div>
    <fieldset disabled={!playing || disabled || keys.length > 0 && !writing}
      className="flex min-w-0 flex-wrap items-center justify-evenly gap-4 rounded-lg border border-port-border bg-port-card p-3 disabled:opacity-60">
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
    <p className="mt-2">{!playing && 'Start playback to perform. '}Drag dials vertically. Record moves captures held settings and new changes on this layer. Apply, then Save as take to keep the remix. Discard to switch layers.</p>
    {!!replaced.length && <p role="status">Applying replaces timed automation for {replaced.join(', ')}. Undo revision restores it.</p>}
    {notice && <p role="alert">{notice}</p>}
  </details>;
}
