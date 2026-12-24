import { useState } from 'react';
import { SONG_SYNTH_MASTER_CONTROLS } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { AUTOMATION, EXPRESSION, GROUP_CONTROLS } from '../../../../../server/lib/songSynth/songSynthPerformance.js';
import { automationValue } from '../../../../../server/lib/songSynth/songSynthEngine.js';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import { barIndex, barTime } from './scoreLanes';
import DraftNumber from '../../ui/DraftNumber';
import StudioButton from './StudioButton';
import { defaultValue } from './SynthControls';

export function playheadBar(score, controls) {
  const time = controls?.position() ?? 0;
  const bar = Math.min(score.bars - 1, barIndex(score.barTimes, score.barSeconds, time));
  return bar + (time - barTime(score, bar)) / (barTime(score, bar + 1) - barTime(score, bar));
}

// Typed text stays local until blur/Enter so a half-typed offset never passes over (and replaces) another point.
function CommitNumber({ label, value, low, high, change }) {
  const [draft, setDraft] = useState(null);
  const finish = () => {
    const text = draft;
    setDraft(null);
    if (text === null || text.trim() === '' || !Number.isFinite(Number(text))) return;
    const next = Math.max(low, Math.min(high, Number(text)));
    if (next !== value) change(next);
  };
  return <label className="min-w-0">{label}
    <input className={FIELD_CLASS} type="number" step="any" min={low} max={high} value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)} onBlur={finish}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(); }
        else if (e.key === 'Escape') setDraft(null);
      }} /></label>;
}

export default function MotionEditor({ data = {}, onChange, score, playing, controls, expression = false, master = false, group }) {
  const specs = group ? GROUP_CONTROLS : master ? SONG_SYNTH_MASTER_CONTROLS : expression ? EXPRESSION : AUTOMATION;
  const prefix = group ? 'Group ' + group + ' ' : master ? 'Master ' : '';
  const [name, setName] = useState(expression ? 'bend' : 'volume');
  const [zoom, setZoom] = useState(1);
  const [start, setStart] = useState(0);
  const [active, select] = useState(0);
  const [recording, record] = useState(false);
  const { min, max } = specs[name];
  const initial = name === 'pressure' ? 1 : defaultValue(name, specs[name]);
  const length = expression ? 1 : score.bars;
  const lane = { shape: 'linear', from: 0, to: length, repeat: 0, points: [[0, initial], [length, initial]], ...data[name] };
  const { from, to, repeat, points } = lane;
  const span = length / zoom;
  const index = Math.min(active, points.length - 1);
  const [at, value, tension = 0.5] = points[index];
  const update = (change) => onChange({ ...data, [name]: { ...lane, ...change } });
  const put = (x, y, move = false, weight = 0.5) => {
    x = Math.max(0, Math.min(length, x));
    y = Math.max(lane.shape === 'exp' ? Math.max(0.0001, min) : min, Math.min(max, y));
    const next = points.filter(([time], i) => time !== x && (!move || i !== index));
    if (next.length >= 1024) return;
    next.push([x, y, weight]);
    next.sort((a, b) => a[0] - b[0]);
    select(next.findIndex(([time]) => time === x));
    update({ points: next });
  };
  const position = (t) => 100 * (t - start) / span;
  const height = (v) => 98 - 96 * (v - min) / (max - min);
  const path = Array.from({ length: 161 }, (_, i) => {
    const v = automationValue({ ...lane, repeat: 0, from: 0, to: length }, start + i * span / 160, initial);
    return [i / 1.6, height(v)].join(',');
  });
  const number = (label, v, low, high, change) => <label key={label} className="min-w-0">{prefix}{label}
    <DraftNumber value={v} min={low} max={high} onCommit={change}>
      {(field) => <input className={FIELD_CLASS} type="number" step="any" {...field} />}
    </DraftNumber></label>;
  return <details className="space-y-2 rounded border border-port-border p-2">
    <summary className="cursor-pointer">{group ? prefix + 'automation' : master ? 'Master automation' : expression ? 'Note expression · bend, pressure, brightness' : 'Timed automation · draw or record'} · {Object.keys(data).length}</summary>
    <div className="grid grid-cols-2 gap-2">
      <select aria-label={group ? prefix + 'destination' : master ? 'Master destination' : expression ? 'Expression' : 'Timed destination'} className={FIELD_CLASS} value={name} onChange={(e) => { setName(e.target.value); select(0); record(false); }}>
        {Object.keys(specs).map((key) => <option key={key} value={key}>{key}{data[key] ? ' •' : ''}</option>)}
      </select>
      <select aria-label={prefix + name + ' shape'} className={FIELD_CLASS} value={lane.shape} onChange={(e) => update({ shape: e.target.value })}>
        {['linear', 'step', 'bezier', 'exp'].map((shape) => <option disabled={shape === 'exp' && points.some(([, v]) => v <= 0)} key={shape}>{shape}</option>)}
      </select>
    </div>
    {!expression && <>
      <button type="button" className={GHOST_BTN} onClick={() => {
        setZoom(Math.max(1, Math.min(2048, length / (repeat || to - from || length))));
        setStart(0);
      }}>Fit pattern</button>
      <p>Times use bars from zero. Points start at the range offset. Repeat loops a pattern. Timed lanes override whole-song curves.</p>
      <div className="grid grid-cols-3 gap-2">
        {number('From', from, 0, to, (v) => update({ from: v }))}
        {number('Until', to, from, length, (v) => update({ to: v }))}
        {number('Repeat', repeat, 0, length, (v) => update({ repeat: v }))}
      </div>
      <div className="flex flex-wrap gap-1">{score.sections?.map((section) => <button type="button" className={GHOST_BTN} key={section.start}
        onClick={() => update({ from: section.start, to: section.start + section.to - section.from })}>{section.name}</button>)}</div>
    </>}
    <svg className="h-32 w-full touch-none rounded bg-port-bg text-port-accent" viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label={prefix + name + ' point editor'}
      onPointerDown={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        if (!r.width || !r.height) return;
        const x = start + span * (e.clientX - r.left) / r.width;
        const y = max - (max - min) * (e.clientY - r.top) / r.height;
        const near = points.findIndex(([t, v]) => Math.abs(x - t) < span * 0.015 && Math.abs(y - v) < (max - min) * 0.07);
        if (near >= 0) select(near);
        else put(Number(x.toFixed(4)), Number(y.toFixed(4)));
      }}>
      <polyline points={path.join(' ')} stroke="currentColor" strokeWidth="2" fill="none" vectorEffect="non-scaling-stroke" />
      {points.map(([x, y], i) => <rect key={x} x={position(x) - 0.7} y={height(y) - 2.5} width="1.4" height="5" fill="currentColor" className={i === index ? 'text-port-success' : ''} />)}
    </svg>
    <div className="grid grid-cols-2 gap-2">
      <label>Zoom ×{zoom}<input aria-label={prefix + name + ' zoom'} className="w-full" type="range" min="1" max={Math.min(2048, Math.max(length * 8, 16))} value={zoom} onChange={(e) => { setZoom(Number(e.target.value)); setStart(0); }} /></label>
      <label>Offset {start.toFixed(2)}<input aria-label={prefix + name + ' offset'} aria-valuetext={start.toFixed(2)} className="w-full" type="range" min="0" step="any" max={length - span} value={start} onChange={(e) => setStart(Number(e.target.value))} /></label>
      <CommitNumber label={prefix + (expression ? 'Note fraction' : 'Bar offset')} value={at} low={0} high={length} change={(x) => put(x, value, true, tension)} />
      {number(name + ' point', value, min, max, (y) => put(at, y, true, tension))}
      {lane.shape === 'bezier' && number('Handle', tension, 0, 1, (v) => put(at, value, true, v))}
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <StudioButton off={!index} onClick={() => select(index - 1)}>Previous point</StudioButton>
      <span role="status">{index + 1} / {points.length}</span>
      <StudioButton off={index + 1 >= points.length} onClick={() => select(index + 1)}>Next point</StudioButton>
      <StudioButton off={points.length <= 1} onClick={() => update({ points: points.filter((_, i) => i !== index) })}>Delete point</StudioButton>
      <button type="button" className={GHOST_BTN} onClick={() => { const next = { ...data }; delete next[name]; onChange(next); }}>Clear {name}</button>
    </div>
    {!expression && <div>
      <label><input type="checkbox" checked={recording} onChange={(e) => record(e.target.checked)} /> Write fader during playback</label>
      <input aria-label={prefix + 'Record automation'} type="range" min={min} max={max} step="any" disabled={!playing || !recording} value={value} className="w-full"
        onChange={(e) => {
          const bar = playheadBar(score, controls);
          if (bar >= from && bar <= to) put(Number(((bar - from) % (repeat || length + 1)).toFixed(3)), Number(Number(e.target.value).toFixed(4)));
        }} />
    </div>}
  </details>;
}
