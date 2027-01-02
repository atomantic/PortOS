import { selectXsShrinkClass as FIELD } from '../controlClasses.js';
import EffectPlacement from './EffectPlacement.jsx';
import { useState } from 'react';
import useFieldDraft from '../../../hooks/useFieldDraft.js';
import { onColorPicked } from '../../../lib/colorPicked.js';
import { SIGNAL_EFFECT_HINTS } from '../../../lib/musicVideoShotEffects.js';
import {
  MUSIC_VIDEO_TRANSITIONS, MUSIC_VIDEO_TRANSITION_GROUPS, MUSIC_VIDEO_TRANSITION_GROUP_LABELS, MUSIC_VIDEO_TRANSITION_LABELS,
} from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';
import {
  MUSIC_VIDEO_EDGED_WIPES, MUSIC_VIDEO_WIPE_GROUP_LABELS, MUSIC_VIDEO_WIPE_GROUPS, MUSIC_VIDEO_WIPE_LABELS, MUSIC_VIDEO_WIPE_LENGTHS,
  MUSIC_VIDEO_WIPE_SEC, MUSIC_VIDEO_WIPES, SLIT_DEFAULT,
} from '../../../../../server/lib/musicVideo/musicVideoWipes.js';

const SIDES = Object.freeze([
  ['in', 'transitionIn', 'wipeIn', 'Effect in', 'An effect over the cut into this shot: a glitch over the cut, or a wipe from the shot before. It adds no time: the cut stays where it is.'],
  ['out', 'transitionOut', 'wipeOut', 'Effect out', 'An effect over the cut to the next shot: a glitch over the cut, or a wipe into the next shot. It adds no time: the cut stays where it is.'],
]);

// The same sides where the cut starts or ends: a glitch plays there, and a wipe has no second picture.
const END_SIDES = Object.freeze({
  in: ['Glitch at the start', 'A glitch over the first frames of the video.'],
  out: ['Glitch at the end', 'A glitch over the last frames of the video.'],
});

// How many shots "Vary wipes" covers, counting this one.
const VARY_COUNTS = Object.freeze([4, 8, 16, 32]);
// Hundredths of a second and the frames they cover at 24 fps.
const lengthLabel = (sec) => `${sec.toFixed(2)} s · ${Math.max(1, Math.round(sec * 24))} f`;

// The color saves as it changes. With `onPreview` it shows as it changes and saves when its picker closes or the field is left.
function EdgeColor({ id, color, disabled, onSave, onPreview }) {
  const draft = useFieldDraft(color, onSave);
  const commit = onPreview ? () => { onPreview(null); draft.onBlur(); } : undefined;
  return (
    <>
      <label htmlFor={id} className="text-port-text-muted">Edge</label>
      <input id={id} type="color" value={draft.value || '#ffffff'} disabled={disabled}
        title="A band of this color around the growing shape"
        onChange={(e) => {
          if (!onPreview) { onSave(e.target.value); return; }
          draft.onChange(e);
          onPreview(e.target.value);
        }}
        onBlur={commit} ref={commit && onColorPicked(commit)}
        className={`h-8 w-8 pointer-coarse:size-11 rounded border border-port-border bg-port-bg ${draft.value ? '' : 'opacity-40'}`} />
    </>
  );
}

/**
 * The effect over the cut into and out of a shot, Off by default: a glitch (a VHS,
 * film or camera look over the cut) or a wipe (the incoming picture taking over
 * the outgoing one), with a wipe's length and a shape wipe's edge color. It rides
 * on the cut in the animatic and the final render alike, and never moves a cut
 * or changes a lock. `onVaryWipes(count)` gives this shot and the next ones a
 * non-repeating run of wipes out. `noWipe` lists the sides (`'in'`, `'out'`) with no
 * shot across them, where only glitches are offered. `onPreview(patch)` shows an edge
 * color or a glitch's place while it is dragged, and `onPreview(null)` ends that.
 */
export default function SceneTransitions({ fieldId, scene, onChange, onVaryWipes = null, isLast = false, disabled = false, defaults = null, noWipe = [], onPreview = null }) {
  const [varyCount, setVaryCount] = useState(VARY_COUNTS[1]);
  const [varying, setVarying] = useState(false);
  const vary = () => {
    setVarying(true);
    Promise.resolve(onVaryWipes(varyCount)).finally(() => setVarying(false));
  };
  return (
    <div className="space-y-1 text-xs" data-testid="scene-transitions">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {SIDES.map(([side, glitchKey, wipeKey, ...names]) => {
          const noCut = noWipe.includes(side);
          const [label, title] = noCut ? END_SIDES[side] : names;
          const placementKey = glitchKey + 'Placement';
          const wipe = MUSIC_VIDEO_WIPES.includes(scene[wipeKey]?.style) ? scene[wipeKey] : null;
          const explicit = MUSIC_VIDEO_TRANSITIONS.includes(scene[glitchKey]) ? scene[glitchKey] : null;
          // Absent inherits the camera. Null is Off and stays off.
          const inherited = scene[glitchKey] === undefined && !wipe && MUSIC_VIDEO_TRANSITIONS.includes(defaults?.[glitchKey]) ? defaults[glitchKey] : null;
          const value = wipe ? wipe.style : explicit || inherited || '';
          const hint = noCut && wipe ? 'This wipe does not play: there is no shot on the other side.' : value === 'signal-tune' ? 'A short vertical weave on the cut. Choose Signal tuning under In-shot effects to customize it.' : SIGNAL_EFFECT_HINTS[value];
          const pick = (style) => {
            // A cut has a glitch or a wipe: choosing one clears the other when it is set.
            if (MUSIC_VIDEO_WIPES.includes(style)) {
              onChange({ [wipeKey]: { style, ...(wipe?.lengthSec ? { lengthSec: wipe.lengthSec } : {}), ...(wipe?.color && MUSIC_VIDEO_EDGED_WIPES.includes(style) ? { color: wipe.color } : {}) },
                ...(scene[placementKey] ? { [placementKey]: null } : {}),
                ...(scene[glitchKey] ? { [glitchKey]: null } : {}) });
            } else {
              onChange({ [glitchKey]: style || null, ...(!style && scene[placementKey] ? { [placementKey]: null } : {}), ...(scene[wipeKey] ? { [wipeKey]: null } : {}) });
            }
          };
          const length = wipe?.lengthSec ?? MUSIC_VIDEO_WIPE_SEC.default;
          const lengths = MUSIC_VIDEO_WIPE_LENGTHS.includes(length) ? MUSIC_VIDEO_WIPE_LENGTHS : [...MUSIC_VIDEO_WIPE_LENGTHS, length].sort((a, b) => a - b);
          return (
            <span key={side} className="flex min-w-0 flex-wrap items-center gap-1">
              <label htmlFor={fieldId(`glitch-${side}`)} className={value ? 'text-port-accent' : 'text-port-text-muted'}>{label}</label>
              {inherited && <span className="text-port-text-muted">from camera</span>}
              <select id={fieldId(`glitch-${side}`)} value={value} disabled={disabled} title={title} onChange={(e) => pick(e.target.value)} className={FIELD}
                aria-describedby={hint ? fieldId(`glitch-${side}-hint`) : undefined}>
                <option value="">Off</option>
                {Object.entries(MUSIC_VIDEO_TRANSITION_GROUPS).map(([group, styles]) => (
                  <optgroup key={group} label={MUSIC_VIDEO_TRANSITION_GROUP_LABELS[group]}>
                    {styles.map((style) => <option key={style} value={style}>{MUSIC_VIDEO_TRANSITION_LABELS[style]}</option>)}
                  </optgroup>
                ))}
                {!noCut && Object.entries(MUSIC_VIDEO_WIPE_GROUPS).map(([group, styles]) => (
                  <optgroup key={group} label={MUSIC_VIDEO_WIPE_GROUP_LABELS[group]}>
                    {styles.map((style) => <option key={style} value={style}>{MUSIC_VIDEO_WIPE_LABELS[style]}</option>)}
                  </optgroup>
                ))}
                {noCut && wipe && <option value={wipe.style}>{MUSIC_VIDEO_WIPE_LABELS[wipe.style]} wipe</option>}
              </select>
              {!wipe && value && (
                <EffectPlacement placement={scene[placementKey]} label={label} disabled={disabled}
                  onCommit={placement => onChange({ [glitchKey]: value, [placementKey]: placement ?? null })}
                  // Null ends the preview. The whole picture is undefined.
                  onPreview={onPreview && (placement => onPreview(placement === null ? null : { [glitchKey]: value, [placementKey]: placement }))} />
              )}
              {wipe && !noCut && (
                <>
                  <label htmlFor={fieldId(`wipe-${side}-length`)} className="sr-only">{label} wipe length</label>
                  <select id={fieldId(`wipe-${side}-length`)} value={length} disabled={disabled} title="How long the wipe runs from the cut. It never runs past the incoming shot."
                    onChange={(e) => onChange({ [wipeKey]: { ...wipe, lengthSec: Number(e.target.value) } })} className={FIELD}>
                    {lengths.map((sec) => <option key={sec} value={sec}>{lengthLabel(sec)}</option>)}
                  </select>
                  {wipe.style === 'horizontal-slit' && (['height', 'opacity'].map(key => {
                    const slit = wipe.slit ?? SLIT_DEFAULT;
                    const values = [...new Set([...(key === 'height' ? [5, 10, 18, 25, 40, 60, 80] : [0, 25, 50, 75, 90, 100]), slit[key]])].sort((a, b) => a - b);
                    return (
                      <label key={key} className="inline-flex items-center gap-1">
                        <span className="sr-only">{label} </span>Slit {key}
                        <select className={FIELD} value={slit[key]} disabled={disabled}
                          onChange={e => onChange({ [wipeKey]: { ...wipe, slit: { ...slit, [key]: Number(e.target.value) } } })}>
                          {values.map(v => <option key={v} value={v}>{v}%</option>)}
                        </select>
                      </label>
                    );
                  }))}
                  {wipe.style === 'horizontal-slit' && (
                    <label className="inline-flex items-center gap-1">
                      <span className="sr-only">{label} </span>Slit vertical offset
                      <select className={FIELD} value={wipe.slit?.offsetY ?? 0} disabled={disabled}
                        onChange={e => onChange({ [wipeKey]: { ...wipe, slit: { ...(wipe.slit ?? SLIT_DEFAULT), offsetY: Number(e.target.value) } } })}>
                        {[...new Set([...Array.from({ length: 21 }, (_, i) => i * 5 - 50), wipe.slit?.offsetY ?? 0])].sort((a, b) => a - b)
                          .map(v => <option key={v} value={v}>{v === 0 ? 'Center' : `${Math.abs(v)}% ${v < 0 ? 'up' : 'down'}`}</option>)}
                      </select>
                    </label>
                  )}
                  {MUSIC_VIDEO_EDGED_WIPES.includes(wipe.style) && (
                    <span className="flex items-center gap-1">
                      <EdgeColor id={fieldId(`wipe-${side}-edge`)} color={wipe.color} disabled={disabled}
                        onSave={(color) => onChange({ [wipeKey]: { ...wipe, color } })}
                        onPreview={onPreview && ((color) => onPreview(color && { [wipeKey]: { ...wipe, color } }))} />
                      {wipe.color && (
                        <button type="button" disabled={disabled} onClick={() => onChange({ [wipeKey]: { ...wipe, color: null } })}
                          className="min-h-[44px] rounded border border-port-border px-1 text-port-text-muted pointer-fine:sm:min-h-0">No edge</button>
                      )}
                    </span>
                  )}
                </>
              )}
              {hint && <span id={fieldId(`glitch-${side}-hint`)} className="basis-full text-port-text-muted">{hint}</span>}
            </span>
          );
        })}
      </div>
      {onVaryWipes && !isLast && (
        <div className="flex flex-wrap items-center gap-1">
          <button type="button" onClick={vary} disabled={disabled || varying}
            title="Give this shot and the ones after it a wipe out each, never the same wipe twice in a row. Replaces their glitches out."
            className="min-h-[44px] rounded border border-port-border px-2 text-xs hover:bg-port-border/40 disabled:opacity-50 pointer-fine:sm:min-h-0 sm:py-1">
            {varying ? 'Varying…' : 'Vary wipes'}
          </button>
          <label htmlFor={fieldId('vary-wipes-count')} className="text-port-text-muted">over</label>
          <select id={fieldId('vary-wipes-count')} value={varyCount} disabled={disabled || varying} onChange={(e) => setVaryCount(Number(e.target.value))} className={FIELD}>
            {VARY_COUNTS.map((count) => <option key={count} value={count}>{count} shots</option>)}
            <option value={1000}>every shot to the end</option>
          </select>
        </div>
      )}
    </div>
  );
}
