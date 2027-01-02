/** Tune a travelling band of tape distortion and color on one shot effect. */
import { useId, useRef, useState } from 'react';
import { DAMAGE_DEFAULTS, SIGNAL_PRESETS, TUNING_AXES, TUNING_RANGES, normalizeSignalTuning } from '../../../../../server/lib/musicVideo/signalTuning.js';
import { formatCount } from '../../../lib/formatters.js';
import { selectXsShrinkClass } from '../controlClasses.js';

const SWATCHES = { Blue: '#1558ff', Green: '#16ed83', Cyan: '#00dbff', Red: '#f03038' };
const AXES = { vertical: 'Vertical', horizontal: 'Horizontal' };
const TICKS = Array.from({ length: 13 }, (_, i) => i / 12);
const STEPS = { waves: 0.25, speed: 0.05 };
const UNITS = { waves: '', speed: ' Hz', phase: '°', density: '', strips: '', thickness: ' px', cadence: ' f' };

function BandGuide({ tuning: { axis, position, width, travel, amount, waves, phase } }) {
  // Sketch the main bend at its starting phase. Sample the band, even when it is very narrow.
  const trace = Array.from({ length: 97 }, (_, i) => {
    const offset = i / 96 - 0.5;
    const envelope = Math.min(1, 3 - 6 * Math.abs(offset));
    const y = 50 + 0.35 * amount * envelope * Math.sin(2 * Math.PI * (waves * offset - phase / 360));
    return `${position + width * offset},${y}`;
  });
  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"
      className="h-14 w-full rounded border border-port-border bg-port-bg text-port-accent">
      <g transform={axis === 'vertical' ? undefined : 'matrix(0 1 1 0 0 0)'}>
        <path d="M25 0V100 M50 0V100 M75 0V100 M0 25H100 M0 50H100 M0 75H100" className="stroke-port-border" fill="none" />
        <rect x={position - width / 2} y="0" width={width} height="100" fill="currentColor" opacity="0.22" />
        <path d={`M${position} 0V100`} stroke="currentColor" strokeWidth="2" />
        <polyline points={trace.join(' ')} fill="none" className="stroke-port-text" vectorEffect="non-scaling-stroke" />
        {travel !== 0 && <path d={`M${position + travel} 0V100`} className="stroke-port-text" strokeDasharray="6 4" strokeWidth="2" />}
      </g>
    </svg>
  );
}

// Keep a native range under each dial for keyboard steps, Home/End and assistive technology.
function Dial({ control, readout, change, label, name }) {
  const drag = useRef(null);
  const { min, max, value, step } = control;
  const ratio = (value - min) / (max - min);
  const start = e => {
    if (e.button !== 0 || e.isPrimary === false) return;
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { y: e.clientY, value, id: e.pointerId };
  };
  const move = e => {
    const origin = drag.current;
    if (!origin || origin.id !== e.pointerId) return;
    const next = origin.value + (origin.y - e.clientY) * (max - min) / 160;
    const snapped = Math.round(next / step) * step;
    change(Math.max(min, Math.min(max, Math.round(snapped * 100) / 100)));
  };
  return (
    <div className="flex min-w-0 flex-col items-center">
      <span className="relative grid size-14 place-items-center rounded-full focus-within:ring-2 focus-within:ring-port-accent">
        <svg viewBox="0 0 56 56" className="absolute inset-0" aria-hidden="true">
          <circle cx="28" cy="28" r="21" className="fill-port-card stroke-port-border" />
          {TICKS.map(tick => (
            <path key={tick} d="M28 1V5" transform={`rotate(${tick * 270 - 135} 28 28)`}
              className={tick <= ratio ? 'stroke-port-accent' : 'stroke-port-text-muted/50'} strokeWidth="2" />
          ))}
          <path d="M28 8V13" transform={`rotate(${ratio * 270 - 135} 28 28)`} className="stroke-port-accent" strokeWidth="3" />
        </svg>
        <span className="relative text-[11px] font-medium tabular-nums" aria-hidden="true">{readout}</span>
        <input {...control} type="range" aria-label={name} title="Drag up or down, or use the arrow keys"
          className="absolute inset-0 h-full w-full cursor-ns-resize touch-none opacity-0 disabled:cursor-not-allowed"
          onPointerDown={start} onPointerMove={move}
          onLostPointerCapture={() => { drag.current = null; control.onPointerUp(); }} />
      </span>
      <label htmlFor={control.id} className="whitespace-nowrap text-[11px]">{label}</label>
    </div>
  );
}

function TuningRange({ field, label, prefix, value, preview, finish, cancel, hint }) {
  const id = useId();
  const [min, max] = TUNING_RANGES[field];
  const formatted = formatCount(value, { maximumFractionDigits: 2 });
  const readout = formatted + (UNITS[field] ?? '%');
  const change = next => preview(field, next);
  const name = `${prefix} ${label}`;
  const control = {
    id, min, max, value, step: STEPS[field] ?? 1, 'aria-valuetext': readout,
    onChange: e => change(Number(e.target.value)), onPointerUp: finish, onPointerCancel: cancel, onKeyUp: finish, onBlur: finish,
  };
  if (STEPS[field]) return <Dial control={control} name={name} label={label} readout={formatted} change={change} />;
  return (
    <div className="grid min-h-7 grid-cols-[4.5rem_minmax(0,1fr)_3rem] items-center gap-1" title={hint}>
      <label htmlFor={id} className="text-port-text-muted">{label}</label>
      <input {...control} type="range" aria-label={name} className="h-6 w-full min-w-0 accent-port-accent scheme-dark [[data-port-theme-mode=day]_&]:scheme-light pointer-coarse:h-11" />
      <span className="text-right tabular-nums">{readout}</span>
    </div>
  );
}

export default function SignalTuningControls({ glitch, index, disabled, onCommit, onPreview }) {
  const prefix = `Effect ${formatCount(index + 1)}`;
  const id = useId();
  const saved = normalizeSignalTuning(glitch.tuning);
  const [draft, setDraft] = useState(null);
  const active = useRef(null);
  const tuning = { ...saved, ...draft };
  const preset = SIGNAL_PRESETS.find(p => Object.keys(tuning).every(key => p.tuning[key] === tuning[key]));
  const apply = patch => onCommit({ tuning: { ...saved, ...patch } });
  // A preview may be echoed as props. Track only the active field, and merge into the
  // latest siblings when either focus or pointer capture is released.
  const preview = (field, value) => {
    if (disabled || value === tuning[field] || (active.current && active.current.field !== field)) return;
    active.current ??= { initial: saved[field], field };
    const patch = field === 'color' && !saved.mix ? { color: value, mix: 90 } : { [field]: value };
    active.current.patch = patch;
    setDraft(patch);
    onPreview?.({ tuning: { ...saved, ...patch } });
  };
  const finish = (field, cancelled = false) => {
    const edit = active.current;
    if (edit?.field !== field) return;
    active.current = null;
    setDraft(null);
    if (disabled || cancelled || edit.initial === edit.patch[field]) onPreview?.(null);
    else apply(edit.patch);
  };
  const range = (field, label, hint) => (
    <TuningRange field={field} label={label} hint={hint} prefix={prefix} value={tuning[field] ?? DAMAGE_DEFAULTS[field]}
      preview={preview} finish={() => finish(field)} cancel={() => finish(field, true)} />
  );
  const pickColor = color => apply({ color, mix: tuning.mix || 90 });
  // React folds the picker's final change event into its input events. Listen for
  // the native confirmation so closing the picker saves even if it retains focus.
  const bindColor = input => {
    const confirmTint = () => {
      preview('color', input.value);
      finish('color');
    };
    input.addEventListener('change', confirmTint);
    return () => input.removeEventListener('change', confirmTint);
  };
  const vertical = tuning.axis === 'vertical';
  return (
    <fieldset className="min-w-0 rounded-lg border border-port-border bg-port-bg/50 p-2 text-xs text-port-text disabled:opacity-60"
      disabled={disabled} aria-label={`${prefix} signal tuning`}>
      <div className="mb-2 flex flex-wrap items-center gap-1">
        <label htmlFor={`${id}-preset`} className="text-port-text-muted"><span className="sr-only">{prefix} </span>Preset</label>
        <select id={`${id}-preset`} value={preset?.id ?? ''} className={`${selectXsShrinkClass} flex-1 basis-28`}
          onChange={e => onCommit({ tuning: SIGNAL_PRESETS.find(p => p.id === e.target.value).tuning })}>
          <option value="" disabled>Custom</option>
          {SIGNAL_PRESETS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
        <button type="button" className="port-studio-btn" aria-label={`${prefix} Reset tuning`}
          title="Restore the default weave and color" onClick={() => onCommit({ tuning: normalizeSignalTuning() })}>Reset</button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-x-5 gap-y-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-auto font-medium">Detune</span>
            {TUNING_AXES.map(axis => (
              <button key={axis} type="button" aria-label={`${prefix} ${AXES[axis]} band`} aria-pressed={tuning.axis === axis}
                className={`port-studio-btn px-2 ${tuning.axis === axis ? 'port-btn-tint' : ''}`}
                onClick={() => apply({ axis })}>{AXES[axis]}</button>
            ))}
          </div>
          <p className="my-1 text-port-text-muted">{vertical ? 'Columns move up and down.' : 'Rows move left and right.'} Drag dials vertically.</p>
          <div className="grid grid-cols-[minmax(0,1fr)_3.75rem_3.75rem] gap-1 py-1">
            <div className="min-w-0 text-center text-port-text-muted" title="The shaded band moves from the solid line toward the dashed line.">
              <BandGuide tuning={tuning} />Band
            </div>
            {range('waves', 'Waves')}
            {range('speed', 'Speed (Hz)')}
          </div>
          {range('amount', 'Intensity', 'How far the picture bends inside the band')}
          {range('position', 'Position', vertical ? 'Start from the left edge' : 'Start from the top edge')}
          {range('width', 'Width', 'How much of the frame the band covers')}
          {range('travel', 'Travel', vertical ? 'Negative moves left, positive moves right' : 'Negative moves up, positive moves down')}
          {range('phase', 'Phase', 'Where the wave starts in its cycle')}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <label htmlFor={`${id}-zone`} className="font-medium"><span className="sr-only">{prefix} </span>Color shift</label>
            <select id={`${id}-zone`} className={selectXsShrinkClass} value={tuning.zone} onChange={e => apply({ zone: e.target.value })}>
              <option value="frame">Whole frame</option>
              <option value="band">Band only</option>
            </select>
          </div>
          <div className="my-1 flex flex-wrap items-center gap-1">
            {Object.entries(SWATCHES).map(([name, color]) => (
              <button key={color} type="button" aria-label={`${prefix} ${name} tint`} aria-pressed={tuning.color === color && tuning.mix > 0}
                title={name} onClick={() => pickColor(color)}
                className="port-studio-btn size-8 p-0 aria-pressed:ring-2 aria-pressed:ring-port-accent pointer-coarse:size-11">
                <span aria-hidden="true" className="size-4 rounded-full" style={{ backgroundColor: color }} />
              </button>
            ))}
            <label className="sr-only" htmlFor={`${id}-color`}>{prefix} Custom tint</label>
            <input ref={bindColor} type="color" id={`${id}-color`} value={tuning.color} title="Custom tint"
              onInput={e => preview('color', e.target.value)} onBlur={() => finish('color')}
              className="h-8 min-w-10 flex-1 cursor-pointer rounded border border-port-border bg-port-card p-0.5 pointer-coarse:h-11" />
          </div>
          {range('mix', 'Tint mix', 'Blend the original colors with the selected tint')}
          {range('contrast', 'Contrast')}
          {range('saturation', 'Saturation')}
          <p className="mt-1 border-t border-port-border pt-2 font-medium">Interference</p>
          {range('carrier', 'Ripple', 'Intensity of the fine interference lines')}
          {range('density', 'Density', 'Number of ripples across the frame')}
          {range('fringe', 'Fringe', 'Shift the color channels in either direction')}
          {range('lines', 'Scan lines')}
          <details className="mt-2 border-t border-port-border pt-2">
            <summary className="cursor-pointer font-medium">Tape damage</summary>
            <p className="my-1 text-port-text-muted">Use the band above to place and move the damage. Stack narrow bands to move strips independently.</p>
            {range('dropouts', 'Dropouts', 'Density of broken horizontal streaks')}
            {range('streakLength', 'Length')}
            {range('thickness', 'Thickness', 'Pixels at 1080p')}
            {range('brightness', 'Brightness')}
            {range('slip', 'Slip', 'Shift alternate strips in opposite directions')}
            {range('strips', 'Strips')}
            {range('rowHold', 'Row hold', 'Stretch the source row across the band')}
            {range('sourceRow', 'Source row', 'Position from the top of the picture')}
            {range('cellWidth', 'Block width')}
            {range('cellHeight', 'Block height')}
            {range('cadence', 'Hold', 'Frames between changes of the damage pattern')}
            {range('recovery', 'Recovery', 'Percentage of the pass spent returning to a clean picture')}
          </details>
        </div>
      </div>
    </fieldset>
  );
}
