// Shot length field with the choice of what gives way: the film's length or the next shot.

import useFieldDraft from '../../hooks/useFieldDraft.js';
import { formatTimecode } from '../../lib/formatters.js';
import { CLIP_TIMING_FPS } from '../../lib/musicVideoLayers.js';
import { commitOnEnterToGroup } from '../../lib/a11yKeyboard.js';
import { Minus, Plus, Scissors } from '../icons';

const roundSec = (value) => Math.round(value * 100) / 100;
const SCOPES = [['film', 'Change film length'], ['next', 'Keep film length']];

/**
 * `shotLength` is the page's side of the edit: `{ scope, onScope, filmSec, nextId, minSec, maxSec, blocked, keepBlocked, onChange }`.
 * `scope` is 'film' (later shots move) or 'next' (the next shot makes up the difference), `blocked` says why this
 * shot's length cannot change here, `keepBlocked` why the film's length cannot be kept, and `onChange(seconds)` saves.
 * `endHereSec` is the length that would end the shot on the previewed frame, or null when nothing is playing.
 */
export default function ShotLengthControl({ idPrefix, shotSec, shotLength, fps = CLIP_TIMING_FPS, endHereSec = null, disabled = false }) {
  const { scope, onScope, filmSec, nextId, minSec, maxSec, blocked, blockedAction = null, keepBlocked, onChange } = shotLength;
  const locked = disabled || Boolean(blocked);
  const commit = (seconds) => {
    const next = Math.min(maxSec, Math.max(minSec, seconds));
    if (Math.abs(next - shotSec) > 0.0005) onChange(next);
  };
  const draft = useFieldDraft(roundSec(shotSec), (text) => {
    if (Number(text) > 0) commit(Number(text));
  });
  const step = (delta) => commit((Math.round(shotSec * fps) + delta) / fps);
  const stepBtn = 'port-studio-btn px-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11';

  return (
    <div className="space-y-1 text-xs text-port-text-muted">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <label htmlFor={`${idPrefix}-shot-length`}>Shot length</label>
          <button type="button" className={stepBtn} disabled={locked || shotSec <= minSec} aria-label="Shorten shot 1 frame" title="1 frame shorter"
            onClick={() => step(-1)}>
            <Minus size={12} aria-hidden="true" />
          </button>
          <span role="group" aria-label="Shot length" className="inline-flex">
            <input id={`${idPrefix}-shot-length`} type="number" min={minSec} max={maxSec} step="0.1" disabled={locked}
              className="min-h-7 w-16 rounded border border-port-border bg-port-bg px-1.5 text-xs tabular-nums pointer-coarse:min-h-11"
              value={draft.value} onChange={draft.onChange} onBlur={draft.onBlur} onKeyDown={commitOnEnterToGroup} />
          </span>
          <button type="button" className={stepBtn} disabled={locked || shotSec >= maxSec} aria-label="Lengthen shot 1 frame" title="1 frame longer"
            onClick={() => step(1)}>
            <Plus size={12} aria-hidden="true" />
          </button>
          <span>s</span>
          {endHereSec !== null && (
            <button type="button" className="port-studio-btn ml-1" disabled={locked || endHereSec < minSec}
              title="End the shot on the current preview frame" onClick={() => commit(endHereSec)}>
              <Scissors size={12} aria-hidden="true" /> Set Out here
            </button>
          )}
        </div>
        <div role="group" aria-label="When the shot length changes" className="flex flex-wrap items-center gap-1">
          {SCOPES.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={scope === id} disabled={locked || (id === 'next' && Boolean(keepBlocked))}
              title={id === 'next' ? keepBlocked || undefined : undefined}
              className={`port-studio-btn pointer-coarse:min-h-11 ${scope === id ? 'port-studio-btn-primary' : ''}`} onClick={() => onScope(id)}>{label}</button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <p>
          {blocked || (scope === 'next'
            ? `Shot ${nextId} makes up the difference. Film stays ${formatTimecode(filmSec)}.`
            : `${nextId ? 'Later shots move with the cut. ' : ''}Film is ${formatTimecode(filmSec)}.`)}
        </p>
        {blocked && blockedAction && (
          <button type="button" className="port-studio-btn" onClick={blockedAction.onClick}>{blockedAction.label}</button>
        )}
      </div>
    </div>
  );
}
