import { useState } from 'react';
import { GROUP_CONTROLS, LIVE_EFFECTS } from '../../../../../server/lib/songSynth/songSynthPerformance.js';
import useSwapFocus from '../../../hooks/useSwapFocus';
import { FIELD_CLASS, GHOST_BTN } from '../designerStyles';
import StudioButton from './StudioButton';

const partIndex = (parts, target) => parts.findIndex((p) => p.name === target.track && p.layer === target.layer);
const field = FIELD_CLASS + ' min-w-0 max-w-full';

export function EffectChoice({ value, onChange, label, specs = LIVE_EFFECTS }) {
  return <select aria-label={label} className={field} value={value} onChange={(e) => onChange(e.target.value)}>
    {Object.keys(specs).sort().map((key) => <option key={key}>{key}</option>)}
  </select>;
}

export default function LinkedControls({ parts, groups = [], index, macros, change, move, disabled, editing }) {
  const [opened, open] = useState(-1);
  const [positions, setPositions] = useState({});
  const linkRef = useSwapFocus(macros[opened]?.targets.length);
  const addRef = useSwapFocus(macros.length);
  const layerTarget = (i, key) => ({ track: parts[i].name, layer: parts[i].layer, key, low: LIVE_EFFECTS[key].min, high: LIVE_EFFECTS[key].max });
  const groupTarget = (g, key) => {
    const safeKey = Object.hasOwn(GROUP_CONTROLS, key) ? key : 'buslpf';
    return { group: g, key: safeKey, low: GROUP_CONTROLS[safeKey].min, high: GROUP_CONTROLS[safeKey].max };
  };
  const groupLabel = (g) => groups[g]?.name || 'Group ' + (g + 1);
  const targetLabel = (t) => (t.group !== undefined ? 'Group · ' + groupLabel(t.group) : parts[partIndex(parts, t)]?.label ?? t.track) + ' · ' + t.key;
  const replace = (i, updates) => change(macros.map((m, j) => j === i ? { ...m, ...updates } : m));
  return <div className="space-y-2">
    {macros.map(({ name, targets }, i) => {
      const edit = (k, delta) => replace(i, { targets: targets.map((t, j) => j === k ? { ...t, ...delta } : t) });
      const swap = (k, next) => replace(i, { targets: targets.map((t, j) => j === k ? next : t) });
      const value = positions[i] ?? 0.5;
      return <div key={i} className="rounded border border-port-border bg-port-card p-2">
        <label className="flex flex-wrap items-center gap-2">
          <span className="break-all font-medium">{name}</span>
          <input type="range" aria-label={'Perform ' + name} aria-disabled={disabled} min="0" max="1" step="0.001" value={value}
            className="h-9 min-w-0 flex-1 touch-none accent-port-accent" onChange={(e) => {
              if (disabled) return;
              const x = Number(e.target.value);
              setPositions({ ...positions, [i]: x });
              move(targets.map((t) => [t.group !== undefined ? 'g:' + t.group : partIndex(parts, t), t.key, t.low + (t.high - t.low) * x]));
            }} />
          {positions[i] === undefined ? 'Ready' : Math.round(value * 100) + '%'}
        </label>
        <details open={opened === i} onToggle={(e) => { if (e.currentTarget.open) open(i); else if (opened === i) open(-1); }}><summary className="cursor-pointer break-words py-1 text-gray-400">{targets.map(targetLabel).join(' / ')}</summary>
          <fieldset disabled={!editing} className="min-w-0 space-y-2">
            <input className={field} aria-label="Control name" maxLength={40} value={name} onChange={(e) => replace(i, { name: e.target.value })} />
            {targets.map((t, k) => {
              const isGroup = t.group !== undefined;
              const specs = isGroup ? GROUP_CONTROLS : LIVE_EFFECTS;
              const part = isGroup ? 'g:' + t.group : String(partIndex(parts, t));
              const { min, max } = specs[t.key] ?? LIVE_EFFECTS.buslpf;
              return <div key={k} className="grid grid-cols-2 items-end gap-1 @xl:grid-cols-5">
                <select aria-label="Linked layer" className={field} value={part} onChange={(e) => {
                  const raw = e.target.value;
                  if (raw.startsWith('g:')) swap(k, groupTarget(Number(raw.slice(2)), t.key));
                  else swap(k, layerTarget(Number(raw), t.key));
                }}>
                  {parts.map((p, j) => <option key={j} value={String(j)}>{p.label}</option>)}
                  {groups.map((_, g) => <option key={'g:' + g} value={'g:' + g}>Group · {groupLabel(g)}</option>)}
                </select>
                <EffectChoice label="Linked effect" specs={specs} value={t.key}
                  onChange={(key) => swap(k, isGroup ? groupTarget(t.group, key) : layerTarget(partIndex(parts, t), key))} />
                {['low', 'high'].map((end) => <label className="min-w-0" key={end}>{end === 'low' ? 'Left' : 'Right'}
                  <input type="number" className={field} step="any" {...{ min, max }} value={t[end]}
                    onChange={(e) => edit(k, { [end]: e.target.value === '' ? '' : Number(e.target.value) })} />
                </label>)}
                <StudioButton off={targets.length === 1} onClick={() => replace(i, { targets: targets.filter((_, j) => j !== k) })}>Unlink</StudioButton>
              </div>;
            })}
            <div className="flex flex-wrap gap-2">
              <StudioButton ref={opened === i ? linkRef : undefined} off={targets.length >= 16}
                onClick={() => replace(i, { targets: [...targets, layerTarget(index, 'width')] })}>Link target</StudioButton>
              <button type="button" className={GHOST_BTN} onClick={() => change(macros.filter((_, j) => i !== j))}>Remove control</button>
            </div>
          </fieldset>
        </details>
      </div>;
    })}
    <StudioButton ref={addRef} off={!editing || macros.length >= 16}
      onClick={() => {
        open(macros.length);
        change([...macros, { name: 'Sweep ' + (macros.length + 1), targets: [layerTarget(index, 'buslpf')] }]);
      }}>Add linked control</StudioButton>
  </div>;
}
