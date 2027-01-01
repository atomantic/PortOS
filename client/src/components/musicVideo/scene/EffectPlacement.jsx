// Position one effect relative to the original picture without moving its timing or footage.
import { useId, useRef, useState } from 'react';
import { EFFECT_BOUNDS, FULL_FRAME, effectPlacement } from '../../../../../server/lib/musicVideo/effectPlacement.js';

const labels = { x: 'Horizontal', y: 'Vertical', width: 'Width', height: 'Height' };
const regions = {
  Top: { y: -25, height: 50 }, Bottom: { y: 25, height: 50 },
  Left: { x: -25, width: 50 }, Right: { x: 25, width: 50 },
};

export default function EffectPlacement({ placement, label, disabled, onCommit, onPreview }) {
  const prefix = useId();
  const [draft, setDraft] = useState(null);
  const pending = useRef(null);
  const saved = effectPlacement(placement) ?? FULL_FRAME;
  const value = draft ? { ...saved, ...draft } : saved;
  const preview = patch => {
    pending.current = patch;
    setDraft(patch);
    onPreview?.(effectPlacement({ ...saved, ...patch }));
  };
  const finish = () => {
    if (!pending.current) return;
    const next = { ...saved, ...pending.current };
    pending.current = null;
    setDraft(null);
    if (Object.keys(labels).some(key => next[key] !== saved[key])) onCommit(effectPlacement(next));
    else onPreview?.(null);
  };
  const cancel = () => {
    pending.current = null;
    setDraft(null);
    onPreview?.(null);
  };
  const move = e => {
    const rect = e.currentTarget.getBoundingClientRect();
    const offset = ratio => Math.round(Math.max(-50, Math.min(50, ratio * 100 - 50)));
    preview({ x: offset((e.clientX - rect.left) / rect.width), y: offset((e.clientY - rect.top) / rect.height) });
  };
  return (
    <details className="min-w-0 basis-full">
      <summary className="cursor-pointer py-1 text-port-text-muted">
        <span className="sr-only">{label} </span>Position &amp; size
        {saved !== FULL_FRAME && <span className="ml-2 tabular-nums">{saved.x}%, {saved.y}% · {saved.width}×{saved.height}%</span>}
      </summary>
      <fieldset disabled={disabled} className="min-w-0 space-y-1">
        <legend className="sr-only">{label} placement</legend>
        <div className="flex flex-wrap items-center gap-2">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"
            className="h-16 w-24 touch-none cursor-crosshair rounded border border-port-border bg-port-bg text-port-accent"
            onPointerDown={e => {
              if (disabled || !e.isPrimary || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              move(e);
            }}
            onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e); }}
            onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={finish}>
            <path d="M50 0V100 M0 50H100" className="stroke-port-border" vectorEffect="non-scaling-stroke" />
            <g transform={`translate(${50 + value.x} ${50 + value.y})`}>
              <rect x={-value.width / 2} y={-value.height / 2} width={value.width} height={value.height} fill="currentColor" fillOpacity=".24" stroke="currentColor" />
              <path d="M-6 0H6 M0 -9V9" className="stroke-port-text" strokeWidth="2" vectorEffect="non-scaling-stroke" />
            </g>
          </svg>
          <div className="grid min-w-0 flex-1 basis-32 grid-cols-2 gap-1">
            {Object.entries(regions).map(([name, patch]) => (
              <button key={name} type="button" className="port-studio-btn" aria-label={`${label} ${name.toLowerCase()} half`}
                onClick={() => onCommit(effectPlacement(patch))}>{name}</button>
            ))}
          </div>
        </div>
        <p className="text-port-text-muted">Drag the crosshair or adjust offsets. Negative values move left or up.</p>
        {Object.entries(labels).map(([key, name]) => {
          const id = prefix + key;
          const [min, max] = EFFECT_BOUNDS[key];
          return (
            <div key={key} className="flex items-center gap-1">
              <label className="w-16" htmlFor={id}><span className="sr-only">{label} placement </span>{name}</label>
              <input id={id} type="range" min={min} max={max} step={1} value={value[key]} aria-valuetext={value[key] + '%'}
                className="min-w-0 flex-1 accent-port-accent pointer-coarse:min-h-11"
                onChange={e => preview({ [key]: Number(e.target.value) })}
                onPointerUp={finish} onKeyUp={finish} onBlur={finish} onPointerCancel={cancel} />
              <span className="w-10 text-right tabular-nums">{value[key]}%</span>
            </div>
          );
        })}
        <div className="flex flex-wrap gap-1">
          <button type="button" className="port-studio-btn" disabled={!value.x && !value.y}
            onClick={() => onCommit(effectPlacement({ ...value, x: 0, y: 0 }))}>Center</button>
          <button type="button" className="port-studio-btn" disabled={saved === FULL_FRAME}
            onClick={() => onCommit(undefined)}>Reset placement</button>
        </div>
      </fieldset>
    </details>
  );
}
