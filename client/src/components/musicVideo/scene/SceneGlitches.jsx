import { selectXsClass as selectCls } from '../controlClasses.js';
import { useEffect } from 'react';
import useFieldDraft from '../../../hooks/useFieldDraft.js';
import { Plus, X } from '../../icons';
import {
  MUSIC_VIDEO_GLITCH_EDGES, MUSIC_VIDEO_GLITCH_LENGTHS, MUSIC_VIDEO_GLITCH_REPEAT_LIMIT, MUSIC_VIDEO_SHOT_GLITCH_LIMIT, MUSIC_VIDEO_TINTED_GLITCHES,
  MUSIC_VIDEO_TINTED_GLITCH_DEFAULT_COLORS, MUSIC_VIDEO_TRANSITION_GROUPS, MUSIC_VIDEO_TRANSITION_GROUP_LABELS, MUSIC_VIDEO_TRANSITION_LABELS,
} from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { normalizePreMusic } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { canRewindFootage, rewindFootageUnavailableReason } from '../../../../../server/lib/musicVideo/musicVideoLayers.js';
import { round3 } from '../../../../../server/lib/primitives/roundNumber.js';

// The time slider moves a frame at a time on the render's 24 fps grid.
const STEP_SEC = 1 / 24;
const LENGTH_LABELS = { 0.125: '⅛ s', 0.25: '¼ s', 0.5: '½ s', 1: '1 s', 2: '2 s' };
const REPEAT_COUNTS = [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, MUSIC_VIDEO_GLITCH_REPEAT_LIMIT];
const REPEAT_EVERY_SEC = [0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8];
const EDGE_LABELS = { left: 'Left edge', right: 'Right edge', top: 'Top edge', bottom: 'Bottom edge' };
/** The style a newly added effect starts as. */
export const NEW_GLITCH_STYLE = 'color-block';
const DEFAULT_LEAK_COLOR = '#ff4f8a';
/** One glitch: its style, when it hits (a slider over the shot), how long and strong it is, and how often it repeats. */
function GlitchRow({ fieldId, index, glitch, spanSec, onCommit, onPreview, onRemove, disabled, canRewind, rewindReason }) {
  // The sliders and color keep their own value while dragging and save once let go.
  const at = useFieldDraft(glitch.atSec, (text) => { if (Number(text) !== glitch.atSec) onCommit({ atSec: round3(Number(text)) }); });
  const savedStrength = glitch.strength ?? 1;
  // Full strength is the style as it always played, so it is stored as no strength at all.
  const strengthDraft = useFieldDraft(savedStrength, (text) => {
    const next = Number(text);
    if (next !== savedStrength) onCommit({ strength: next === 1 ? undefined : next });
  });
  const savedColor = glitch.color || MUSIC_VIDEO_TINTED_GLITCH_DEFAULT_COLORS[glitch.style] || DEFAULT_LEAK_COLOR;
  const color = useFieldDraft(savedColor, (next) => onCommit({ color: next }));
  const atSec = Number(at.value);
  const strength = Number(strengthDraft.value);
  const repeats = glitch.count > 1;
  const tinted = MUSIC_VIDEO_TINTED_GLITCHES.includes(glitch.style);
  const id = (name) => fieldId(`glitch-${index}-${name}`);
  return (
    <li className="space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <label htmlFor={id('style')} className="sr-only">Effect {index + 1} style</label>
        <select id={id('style')} value={glitch.style} disabled={disabled}
          onChange={(e) => onCommit({ style: e.target.value })}
          className={`min-w-0 ${selectCls}`}>
          {Object.entries(MUSIC_VIDEO_TRANSITION_GROUPS).map(([group, styles]) => (
            <optgroup key={group} label={MUSIC_VIDEO_TRANSITION_GROUP_LABELS[group]}>
              {styles.map((style) => <option key={style} value={style}>{MUSIC_VIDEO_TRANSITION_LABELS[style]}</option>)}
            </optgroup>
          ))}
        </select>
        <span className="flex min-w-[8rem] flex-1 items-center gap-1">
          <label htmlFor={id('at')} className="shrink-0 tabular-nums text-port-text-muted">at {atSec.toFixed(2)}s</label>
          <input id={id('at')} type="range" min="0" max={spanSec} step={STEP_SEC} value={Math.min(atSec, spanSec)} disabled={disabled}
            onChange={(e) => { at.onChange(e); onPreview?.({ atSec: round3(Number(e.target.value)) }); }}
            onPointerUp={at.onBlur} onKeyUp={at.onBlur} onBlur={at.onBlur}
            className="min-w-0 flex-1 accent-port-accent min-h-[44px] pointer-fine:sm:min-h-0" />
        </span>
        <label htmlFor={id('length')} className="sr-only">Effect {index + 1} length</label>
        <select id={id('length')} value={glitch.lengthSec ?? ''} disabled={disabled} title="How long the effect lasts"
          onChange={(e) => onCommit({ lengthSec: e.target.value === '' ? null : Number(e.target.value) })}
          className={selectCls}>
          <option value="">Short</option>
          {MUSIC_VIDEO_GLITCH_LENGTHS.map((sec) => <option key={sec} value={sec}>{LENGTH_LABELS[sec] || `${sec} s`}</option>)}
        </select>
        <button type="button" onClick={onRemove} disabled={disabled} aria-label={`Remove effect ${index + 1}`}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-text-muted hover:text-port-error pointer-fine:sm:min-h-[28px] pointer-fine:sm:min-w-[28px] disabled:opacity-50">
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-2">
        <span className="flex min-w-[8rem] flex-1 items-center gap-1">
          <label htmlFor={id('strength')} className="shrink-0 tabular-nums text-port-text-muted">
            <span className="sr-only">Effect {index + 1} </span>strength {Math.round(strength * 100)}%
          </label>
          <input id={id('strength')} type="range" min="0" max="1" step="0.05" value={strength} disabled={disabled}
            title="0 switches the effect off and keeps its settings"
            onChange={(e) => { strengthDraft.onChange(e); const next = Number(e.target.value); onPreview?.({ strength: next === 1 ? undefined : next }); }}
            onPointerUp={strengthDraft.onBlur} onKeyUp={strengthDraft.onBlur} onBlur={strengthDraft.onBlur}
            className="min-w-0 flex-1 accent-port-accent min-h-[44px] pointer-fine:sm:min-h-0" />
        </span>
        <label htmlFor={id('count')} className="sr-only">Effect {index + 1} repeats</label>
        <select id={id('count')} value={repeats ? glitch.count : ''} disabled={disabled} title="Play it again on a steady interval, never past the shot"
          onChange={(e) => onCommit(e.target.value === ''
            ? { count: undefined, everySec: undefined }
            : { count: Number(e.target.value), everySec: glitch.everySec ?? 1 })}
          className={selectCls}>
          <option value="">Once</option>
          {REPEAT_COUNTS.map((n) => <option key={n} value={n}>{n} times</option>)}
        </select>
        {repeats && (
          <>
            <label htmlFor={id('every')} className="sr-only">Effect {index + 1} repeats every</label>
            <select id={id('every')} value={glitch.everySec ?? 1} disabled={disabled}
              onChange={(e) => onCommit({ everySec: Number(e.target.value) })}
              className={selectCls}>
              {REPEAT_EVERY_SEC.map((sec) => <option key={sec} value={sec}>every {sec} s</option>)}
            </select>
          </>
        )}
        {tinted && (
          <>
            <label htmlFor={id('color')} className="sr-only">Effect {index + 1} leak color</label>
            <input id={id('color')} type="color" value={color.value} disabled={disabled}
              onChange={(e) => { color.onChange(e); onPreview?.({ color: e.target.value }); }} onBlur={color.onBlur}
              className="h-8 w-10 shrink-0 rounded border border-port-border bg-port-bg disabled:opacity-50" />
            <label htmlFor={id('edge')} className="sr-only">Effect {index + 1} leak edge</label>
            <select id={id('edge')} value={glitch.edge ?? ''} disabled={disabled} title="Where the stray light washes in from"
              onChange={(e) => onCommit({ edge: e.target.value || undefined })}
              className={selectCls}>
              <option value="">Top-left corner</option>
              {MUSIC_VIDEO_GLITCH_EDGES.map((edge) => <option key={edge} value={edge}>{EDGE_LABELS[edge]}</option>)}
            </select>
          </>
        )}
      </div>
      {glitch.style === 'vhs-rewind' && (
        <label htmlFor={id('rewind')} className={`flex min-h-[44px] items-center gap-2 pl-2 pointer-fine:sm:min-h-0 ${canRewind ? 'text-port-text' : 'text-port-text-muted'}`}>
          <input id={id('rewind')} type="checkbox" checked={canRewind && glitch.rewindFootage === true} disabled={disabled || !canRewind}
            onChange={e => onCommit({ rewindFootage: e.target.checked || undefined })} />
          <span>
            Rewind footage and catch up{' '}
            <span className="text-port-text-muted">· {canRewind ? '4 frames minimum · audio stays in sync' : rewindReason}</span>
          </span>
        </label>
      )}
    </li>
  );
}

// A patch's `undefined` values remove their keys, so a default is stored as an absent field.
const withPatch = (glitch, patch) => Object.fromEntries(Object.entries({ ...glitch, ...patch }).filter(([, value]) => value !== undefined));

/**
 * A restrained home-movie starting point: a half-strength gate jump every few
 * seconds through the whole shot and one soft warm leak. No shutter, no flashing.
 */
function homeMovieGlitches(spanSec) {
  const at = round3(Math.min(0.5, spanSec / 4));
  const everySec = 3;
  const count = Math.min(MUSIC_VIDEO_GLITCH_REPEAT_LIMIT, Math.max(1, Math.floor((spanSec - at) / everySec) + 1));
  return [
    { atSec: at, style: 'gate-jump', strength: 0.5, ...(count > 1 ? { count, everySec } : {}) },
    { atSec: round3(Math.round((spanSec * 0.6) / STEP_SEC) * STEP_SEC), style: 'light-leak', strength: 0.6, color: '#ffb36b', edge: 'right' },
  ];
}

/**
 * Timed film events and glitches at moments inside a shot, none by default.
 * Each rides over the picture in the animatic and the final render alike, adds
 * no time and never changes a lock. Continuous weave and flicker live in the
 * film look; these are the moments on top of it.
 */
export default function SceneGlitches({ fieldId, scene, onChange, onPreview = null, disabled = false, renderMode = null }) {
  const glitches = Array.isArray(scene.glitches) ? scene.glitches : [];
  useEffect(() => () => onPreview?.(null), [onPreview]);
  // A shot before the song spans its own length, not its old place on the song.
  const coldOpen = normalizePreMusic(scene.preMusic);
  const spanSec = coldOpen ? coldOpen.durationSec : Number.isFinite(scene.startSec) && Number.isFinite(scene.endSec) && scene.endSec > scene.startSec
    ? round3(scene.endSec - scene.startSec) : 10;
  const save = (next) => {
    onPreview?.(null);
    onChange({ glitches: next.length ? next : null });
  };
  const previewRow = (index, patch) => onPreview?.(glitches.map((g, i) => (i === index ? withPatch(g, patch) : g)));
  // A new glitch lands halfway through the shot, where it is easy to find and move.
  const add = () => save([...glitches, { atSec: round3(Math.round(spanSec / 2 / STEP_SEC) * STEP_SEC), style: NEW_GLITCH_STYLE }]);
  const recipe = homeMovieGlitches(spanSec);
  const btnCls = 'inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 text-port-text-muted hover:text-port-text pointer-fine:sm:min-h-[28px] disabled:opacity-50';
  return (
    <div className="space-y-1 text-xs" data-testid="scene-glitches">
      <div className="flex flex-wrap items-center gap-2">
        <span className={glitches.length ? 'text-port-accent' : 'text-port-text-muted'} title="Timed film events; continuous weave and flicker are in the film look">Effects</span>
        {glitches.length < MUSIC_VIDEO_SHOT_GLITCH_LIMIT && (
          <button type="button" onClick={add} disabled={disabled} className={btnCls}>
            <Plus size={12} aria-hidden="true" /> Add effect
          </button>
        )}
        {glitches.length + recipe.length <= MUSIC_VIDEO_SHOT_GLITCH_LIMIT && (
          <button type="button" onClick={() => save([...glitches, ...recipe])} disabled={disabled} className={btnCls}
            title="A gentle gate jump every few seconds and one soft warm leak">
            <Plus size={12} aria-hidden="true" /> Home-movie events
          </button>
        )}
      </div>
      {glitches.length > 0 && (
        <ul className="space-y-2">
          {glitches.map((glitch, index) => (
            <GlitchRow key={index} fieldId={fieldId} index={index} glitch={glitch} spanSec={spanSec} disabled={disabled}
              canRewind={canRewindFootage(scene, renderMode)}
              rewindReason={rewindFootageUnavailableReason(scene, renderMode)}
              onCommit={(patch) => save(glitches.map((g, i) => (i === index ? withPatch(g, patch) : g)))}
              onPreview={onPreview ? (patch) => previewRow(index, patch) : null}
              onRemove={() => save(glitches.filter((_, i) => i !== index))} />
          ))}
        </ul>
      )}
    </div>
  );
}
