/**
 * Inspector fields for the layered video timeline editor.
 *
 * Every numeric field declares its bounds ONCE: `NumberField` puts them on the
 * `<input>` and clamps the committed value with the same pair, so an input
 * whose `max` and clamp disagree isn't expressible.
 */

import ContinuityReportBadge from '../continuity/ContinuityReportBadge.jsx';
import { memo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, Music, Trash2 } from '../icons';
import useFieldDraft, { REFUSED } from '../../hooks/useFieldDraft';
import { clamp } from '../../lib/formatters';
import { FILM_LOOK_PRESETS } from '../../lib/filmLook';
import { MAX_AUDIO_TRACK_SEC, MAX_STILL_SEC, MAX_VOLUME } from '../../../../server/lib/video/videoTimelineConstraints.js';
import { MIN_MEDIA_SEC } from '../../../../server/lib/video/videoTimelineSourceSpans.js';
import { assetUrl, clampTrim, fitFadePatch, historySourceDuration, imageLabel, MAX_FADE_SEC, OVERLAY_PLACE, segmentDuration, trimRefusal } from '../../lib/videoTimelineModel';
import { CLIP_TIMING_FPS, clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { commitOnEnterToGroup } from '../../lib/a11yKeyboard';
import VideoTimelineCutTools from './VideoTimelineCutTools';

/**
 * Numeric input that commits on blur and on Enter. The draft buffer is what lets the user type
 * "0." — committing per keystroke would round-trip each stroke through the
 * clamp and make that impossible.
 *
 * `validate(n)` returns a reason the typed value cannot be applied, or null. A
 * refused value stays in the field with the reason beside it, and nothing is
 * committed until the user corrects it. It gets the value after the min/max
 * clamp, which is the one that would be committed. The reason first appears on
 * commit, not while a longer number is still being typed. `resetKey` changes
 * when the edited record does, so a refused draft never outlives it.
 *
 * `frameSec` makes the up and down arrows move the saved value (or a typed one)
 * by that much. The browser's own step would start from the rounded text.
 */
export const NumberField = memo(function NumberField({ id, label, value, step = 0.05, decimals = 2, frameSec, min = 0, max, hint, validate, resetKey, onCommit }) {
  const [error, setError] = useState(null);
  const lastResetKey = useRef(resetKey);
  const refusalFor = (text) => {
    if (!validate || String(text).trim() === '') return null;
    const n = Number(text);
    return Number.isFinite(n) ? validate(clamp(n, min, max ?? Infinity)) : null;
  };
  const draft = useFieldDraft(Number.isFinite(value) ? Number(value).toFixed(decimals) : '', (next) => {
    // An emptied or non-numeric field is a discard, not a commit of zero:
    // useFieldDraft clears its buffer either way, so the input snaps back to
    // the persisted value instead of silently writing the clamped minimum.
    if (String(next).trim() === '') { setError(null); return undefined; }
    const n = Number(next);
    if (!Number.isFinite(n)) return undefined;
    const refusal = refusalFor(next);
    setError(refusal);
    if (refusal) return REFUSED;
    const committed = clamp(n, min, max ?? Infinity);
    if (committed !== value) onCommit(committed);
    return undefined;
  });
  // Render-phase reset: the record changed under this field, so drop its draft
  // and any refusal rather than letting them apply to the new record.
  if (lastResetKey.current !== resetKey) {
    lastResetKey.current = resetKey;
    if (error) setError(null);
    draft.reset();
  }
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  const onChange = (e) => {
    draft.onChange(e);
    if (error) setError(refusalFor(e.target.value));
  };
  const stepFrame = (direction, held) => {
    const typed = draft.isDirty && String(draft.value).trim() !== '' ? Number(draft.value) : NaN;
    const next = clamp((Number.isFinite(typed) ? typed : value) + direction * frameSec, min, max ?? Infinity);
    const refusal = refusalFor(next);
    setError(refusal);
    if (refusal) return;
    draft.reset();
    if (next !== value) onCommit(next, { held });
  };
  const onKeyDown = (e) => {
    const arrow = { ArrowUp: 1, ArrowDown: -1 }[e.key];
    if (frameSec && arrow && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      stepFrame(arrow, e.repeat);
    } else if (e.key === 'Enter') {
      // A refused value keeps focus on the field, so the user can correct it
      // without the input snapping back to the saved value.
      const refusal = refusalFor(e.currentTarget.value);
      if (refusal) { e.preventDefault(); setError(refusal); return; }
      commitOnEnterToGroup(e);
    } else if (e.key === 'Escape' && error) {
      // Discard the refused draft and keep focus here. Blurring would commit
      // the stale draft from this render.
      e.stopPropagation();
      setError(null);
      draft.reset();
    }
  };
  return (
    <div role="group" aria-label={label} className="block text-xs text-gray-400">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="number"
        step={step}
        min={min}
        max={max}
        value={draft.value}
        onChange={onChange}
        onBlur={draft.onBlur}
        onKeyDown={onKeyDown}
        aria-invalid={error ? true : undefined}
        // The hint is described-by rather than nested in the label, or it
        // would be read as part of the field's name on every focus.
        aria-describedby={describedBy}
        className="w-full mt-1 px-2 py-1.5 bg-port-bg border border-port-border rounded text-white text-sm focus:outline-hidden focus:border-port-accent"
      />
      {hint && <span id={hintId} className="block mt-0.5 text-[10px] text-gray-500">{hint}</span>}
      {error && <span id={errorId} aria-live="polite" className="block mt-0.5 text-[10px] text-port-error">{error}</span>}
    </div>
  );
});

/**
 * The fade pair every lane entry carries, bounded by its own duration AND by
 * the server's absolute fade cap — an entry longer than 30s would otherwise
 * let the user type a fade the save rejects with a 400, leaving the editor
 * unsavable until they guessed the real limit.
 */
export const FadeFields = memo(function FadeFields({ idPrefix, entry, duration, onCommit }) {
  const max = Math.min(Math.max(0, duration), MAX_FADE_SEC);
  return (
    <div className="grid grid-cols-2 gap-2">
      <NumberField
        id={`${idPrefix}-fade-in`} label="Fade in (s)" value={entry.fadeInSec ?? 0} max={max}
        onCommit={(n) => onCommit({ fadeInSec: n })}
      />
      <NumberField
        id={`${idPrefix}-fade-out`} label="Fade out (s)" value={entry.fadeOutSec ?? 0} max={max}
        onCommit={(n) => onCommit({ fadeOutSec: n })}
      />
    </div>
  );
});

/**
 * A segment's own Film Look from Film, read-only: editing looks stays in Film.
 * Clear drops it so the render grades that segment with the film-wide look only.
 */
export const SegmentLookChip = memo(function SegmentLookChip({ look, onClear }) {
  if (!look) return null;
  const name = FILM_LOOK_PRESETS.find((preset) => preset.id === look.preset)?.label || 'Custom';
  return (
    <div className="flex items-center justify-between gap-2 rounded border border-port-border px-2 py-1 text-xs text-gray-300">
      <span>Look: {name}</span>
      <button type="button" onClick={onClear} aria-label="Clear this clip's look" className="px-1 text-gray-400 hover:text-white">Clear</button>
    </div>
  );
});

export const RemoveButton = memo(function RemoveButton({ label, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full px-2 py-1.5 bg-port-error/20 hover:bg-port-error/40 text-port-error text-xs rounded flex items-center justify-center gap-1 pointer-coarse:min-h-11"
    >
      <Trash2 className="w-3 h-3" /> {label}
    </button>
  );
});

// Stays focusable at the ends of the lane (`aria-disabled`), so stepping or moving never drops the focus. A held Enter
// presses it again and again; `onClick` learns that, because the whole run is one edit.
function LaneButton({ end, onClick, className = '', ...rest }) {
  const held = useRef(false);
  const onKey = (event) => { held.current = event.type === 'keydown' && event.repeat; };
  return (
    <button
      type="button"
      aria-disabled={end || undefined}
      onKeyDown={onKey}
      onKeyUp={onKey}
      onClick={() => { if (!end) onClick(held.current); }}
      className={`inline-flex items-center justify-center gap-1 rounded border border-port-border px-2 py-1.5 text-xs text-gray-300 hover:text-white hover:bg-port-border/50 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed pointer-coarse:min-h-11 ${className}`}
      {...rest}
    />
  );
}

/**
 * Which clip is selected, and the way to its neighbours: at a low zoom a clip can be a few pixels wide, too
 * narrow to hit with a finger.
 */
function ClipStepper({ position, onStep }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <LaneButton end={position.index === 0} onClick={() => onStep(-1)} aria-label="Previous clip" title="Previous clip" className="pointer-coarse:min-w-11">
        <ChevronLeft className="w-4 h-4" aria-hidden="true" />
      </LaneButton>
      <span role="status" className="text-xs text-gray-300 tabular-nums">Clip {position.index + 1} of {position.count}</span>
      <LaneButton end={position.index === position.count - 1} onClick={() => onStep(1)} aria-label="Next clip" title="Next clip" className="pointer-coarse:min-w-11">
        <ChevronRight className="w-4 h-4" aria-hidden="true" />
      </LaneButton>
    </div>
  );
}

// A media element plays at most 100%; the render applies the full volume.
const louderThanPreview = (volume) => (volume > 1 ? 'The preview plays at most 100%. The render is louder.' : undefined);

function PictureName({ image, file }) {
  const name = imageLabel(image, file);
  return <div className="text-[11px] text-gray-300 truncate" title={name === file ? file : `${name} · ${file}`}>{name}</div>;
}

// Where an overlay or audio track starts: typed, or taken from the clock over the lanes.
function StartField({ id, value, playheadRef, onCommit }) {
  return (
    <div className="flex items-end gap-2">
      <div className="min-w-0 flex-1"><NumberField id={id} label="Start (s)" value={value} onCommit={onCommit} /></div>
      <button
        type="button"
        onClick={() => onCommit(playheadRef.current)}
        className="shrink-0 rounded border border-port-border px-2 py-2 text-xs text-port-text hover:bg-port-border/50 pointer-coarse:min-h-11"
      >
        Start at playhead
      </button>
    </div>
  );
}

export function VideoTimelineInspector({ ref, selected, lane, position, onStep, onMove, clipVolume, metaFor, imageFor, bedName, isSegmentMissing, playheadRef, linkPanel, patchLane, removeFromLane, updateLanes, segments, storedFps, bedTools }) {
  const selectedSegment = lane === 'segment' ? selected : null;
  const selectedOverlay = lane === 'overlay' ? selected : null;
  const selectedBed = lane === 'audio' ? selected : null;
  const selectedMeta = selectedSegment?.type === 'clip' ? metaFor(selectedSegment.clipId) : null;
  const selectedSourceDur = historySourceDuration(selectedMeta);
  const sourceFrameSec = selectedMeta?.fps > 0 ? 1 / selectedMeta.fps : undefined;
  // Identifies the clip and its trim, so a refused In or Out clears when either changes.
  const trimResetKey = selectedSegment ? `${selectedSegment._key}|${selectedSegment.inSec}|${selectedSegment.outSec}` : null;

  // Committing a duration also has to refit the fades that were sized against
  // the old one, so the three lanes share one commit path.
  const commitDuration = (lane, key, seconds) => patchLane(lane, key, (e) => fitFadePatch(e, { durationSec: seconds }, seconds), 'length change');

  return (
    <section ref={ref} aria-labelledby="timeline-inspector-heading" className="min-w-0 bg-port-card/50 border border-port-border rounded-lg p-3 space-y-3">
      <h2 id="timeline-inspector-heading" className="text-xs uppercase text-gray-500 tracking-wide">Inspector</h2>

      {!selected && (
        <div className="text-xs text-gray-500">Select a clip, overlay or audio track on the timeline to edit it.</div>
      )}

      {selectedSegment && <ClipStepper position={position} onStep={onStep} />}

      {selectedSegment && isSegmentMissing(selectedSegment) && (
        <p role="alert" className="text-xs text-port-error">
          Source missing — it may have been deleted from the gallery. Remove this clip from the timeline.
        </p>
      )}

      {selectedSegment && !isSegmentMissing(selectedSegment) && selectedSegment.type === 'clip' && (
        <>
          {selectedMeta?.thumbnail && (
            <img src={assetUrl('video-thumbnails', selectedMeta.thumbnail)} alt="" className="w-full aspect-video object-cover rounded" />
          )}
          <div className="text-[11px] text-gray-300 line-clamp-3" title={selectedMeta?.prompt || selectedMeta?.title}>{selectedMeta?.prompt || selectedMeta?.title}</div>
          <div className="text-[10px] text-gray-500">
            source: {[
              selectedSourceDur != null ? `${selectedSourceDur.toFixed(2)}s` : null,
              selectedMeta?.width && selectedMeta?.height ? `${selectedMeta.width}×${selectedMeta.height}` : null,
              selectedMeta?.fps ? `${selectedMeta.fps}fps` : null,
            ].filter(Boolean).join(' · ') || 'unknown'}
          </div>
          <ContinuityReportBadge assetId={selectedSegment.clipId} />
          <NumberField
            id="segment-in" label="In (s)" value={selectedSegment.inSec} max={selectedSourceDur ?? undefined}
            decimals={3} frameSec={sourceFrameSec}
            resetKey={trimResetKey}
            validate={(n) => trimRefusal(selectedSegment, { inSec: n }, selectedMeta?.fps)}
            onCommit={(n, options) => patchLane('segment', selectedSegment._key, (s) => clampTrim(s, { inSec: n }, selectedSourceDur, selectedMeta?.fps), 'trim', options)}
          />
          <NumberField
            id="segment-out" label="Out (s)" value={selectedSegment.outSec} max={selectedSourceDur ?? undefined}
            decimals={3} frameSec={sourceFrameSec}
            resetKey={trimResetKey}
            validate={(n) => trimRefusal(selectedSegment, { outSec: n }, selectedMeta?.fps)}
            onCommit={(n, options) => patchLane('segment', selectedSegment._key, (s) => clampTrim(s, { outSec: n }, selectedSourceDur, selectedMeta?.fps), 'trim', options)}
          />
          <div className="text-[10px] text-gray-500">
            trimmed: {(segmentDuration(selectedSegment) - (selectedSegment.holdSec || 0)).toFixed(2)}s
            {selectedSegment.holdSec > 0 && ` + ${selectedSegment.holdSec.toFixed(2)}s held last frame`}
          </div>
          {(selectedSegment.speedFps || selectedSegment.reverse) && (
            <div className="text-[10px] text-gray-500" data-testid="segment-retime">
              {selectedSegment.speedFps ? `speed: ${CLIP_TIMING_FPS + selectedSegment.speedFps} fps (${Number(clipSpeedRate(selectedSegment).toFixed(2))}×)` : ''}
              {selectedSegment.speedFps && selectedSegment.reverse ? ' · ' : ''}
              {selectedSegment.reverse ? 'reversed, preview is silent' : ''}
              {' · set in Film'}
            </div>
          )}
          <FadeFields
            idPrefix="segment"
            entry={selectedSegment}
            duration={segmentDuration(selectedSegment)}
            onCommit={(patch) => patchLane('segment', selectedSegment._key, (s) => fitFadePatch(s, patch, segmentDuration(s)), 'fade change')}
          />
          <NumberField
            id="segment-volume" label="Volume (×)" value={selectedSegment.volume ?? 1} max={MAX_VOLUME}
            hint={louderThanPreview((selectedSegment.volume ?? 1) * (clipVolume ?? 1))}
            onCommit={(n) => patchLane('segment', selectedSegment._key, () => ({ volume: n }), 'volume change')}
          />
          <SegmentLookChip look={selectedSegment.filmLook} onClear={() => patchLane('segment', selectedSegment._key, () => ({ filmLook: undefined }), 'look change')} />
        </>
      )}

      {selectedSegment && !isSegmentMissing(selectedSegment) && selectedSegment.type === 'still' && (
        <>
          <img src={assetUrl(selectedSegment.assetKind, selectedSegment.assetFile)} alt="" className="w-full aspect-video object-cover rounded" />
          <PictureName image={imageFor(selectedSegment.assetFile)} file={selectedSegment.assetFile} />
          <NumberField
            id="still-duration" label="Hold (s)" value={selectedSegment.durationSec} min={MIN_MEDIA_SEC} max={MAX_STILL_SEC}
            onCommit={(n) => commitDuration('segment', selectedSegment._key, n)}
          />
          <FadeFields
            idPrefix="still"
            entry={selectedSegment}
            duration={segmentDuration(selectedSegment)}
            onCommit={(patch) => patchLane('segment', selectedSegment._key, (s) => fitFadePatch(s, patch, segmentDuration(s)), 'fade change')}
          />
          <SegmentLookChip look={selectedSegment.filmLook} onClear={() => patchLane('segment', selectedSegment._key, () => ({ filmLook: undefined }), 'look change')} />
        </>
      )}

      {selectedSegment && segments && (
        <VideoTimelineCutTools
          key={selectedSegment._key}
          segments={segments}
          storedFps={storedFps}
          segmentKey={selectedSegment._key}
          metaFor={metaFor}
          imageFor={imageFor}
          isSegmentMissing={isSegmentMissing}
          updateLanes={updateLanes}
        />
      )}

      {selectedSegment && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <LaneButton end={position.index === 0} onClick={(held) => onMove(-1, held)}>
              <ArrowLeft className="w-3 h-3" aria-hidden="true" /> Move earlier
            </LaneButton>
            <LaneButton end={position.index === position.count - 1} onClick={(held) => onMove(1, held)}>
              Move later <ArrowRight className="w-3 h-3" aria-hidden="true" />
            </LaneButton>
          </div>
          <RemoveButton label="Remove from timeline" onClick={() => removeFromLane('segment', selectedSegment._key)} />
        </>
      )}

      {selectedOverlay && (
        <>
          <img src={assetUrl(selectedOverlay.assetKind, selectedOverlay.assetFile)} alt="" className="w-full aspect-video object-contain rounded bg-port-bg" />
          <PictureName image={imageFor(selectedOverlay.assetFile)} file={selectedOverlay.assetFile} />
          <StartField id="overlay-start" value={selectedOverlay.startSec} playheadRef={playheadRef}
            onCommit={(n) => patchLane('overlay', selectedOverlay._key, () => ({ startSec: n }), 'start change')} />
          {linkPanel}
          <NumberField id="overlay-duration" label="Duration (s)" value={selectedOverlay.durationSec} min={MIN_MEDIA_SEC} max={MAX_STILL_SEC}
            onCommit={(n) => commitDuration('overlay', selectedOverlay._key, n)} />
          <div className="grid grid-cols-2 gap-2">
            <NumberField id="overlay-x" label="X (0–1)" value={selectedOverlay.x ?? 0} step={0.01} {...OVERLAY_PLACE}
              onCommit={(n) => patchLane('overlay', selectedOverlay._key, () => ({ x: n }), 'position change')} />
            <NumberField id="overlay-y" label="Y (0–1)" value={selectedOverlay.y ?? 0} step={0.01} {...OVERLAY_PLACE}
              onCommit={(n) => patchLane('overlay', selectedOverlay._key, () => ({ y: n }), 'position change')} />
          </div>
          <NumberField id="overlay-width" label="Width (× canvas)" value={selectedOverlay.width ?? 0.25} step={0.01} min={0.01} max={4}
            onCommit={(n) => patchLane('overlay', selectedOverlay._key, () => ({ width: n }), 'size change')} />
          <NumberField id="overlay-opacity" label="Opacity (0–1)" value={selectedOverlay.opacity ?? 1} max={1}
            onCommit={(n) => patchLane('overlay', selectedOverlay._key, () => ({ opacity: n }), 'opacity change')} />
          <FadeFields
            idPrefix="overlay"
            entry={selectedOverlay}
            duration={selectedOverlay.durationSec}
            onCommit={(patch) => patchLane('overlay', selectedOverlay._key, (o) => fitFadePatch(o, patch, o.durationSec), 'fade change')}
          />
          <RemoveButton label="Remove overlay" onClick={() => removeFromLane('overlay', selectedOverlay._key)} />
        </>
      )}

      {selectedBed && (
        <>
          <div className="flex items-center gap-2 text-[11px] text-gray-300">
            <Music className="w-3 h-3 shrink-0 text-gray-500" aria-hidden="true" />
            <span className="min-w-0 break-words" title={selectedBed.assetFile}>{bedName(selectedBed)}</span>
          </div>
          <StartField id="bed-start" value={selectedBed.startSec} playheadRef={playheadRef}
            onCommit={(n) => patchLane('audio', selectedBed._key, () => ({ startSec: n }), 'start change')} />
          {linkPanel}
          <NumberField id="bed-offset" label="Source offset (s)" value={selectedBed.offsetSec ?? 0}
            hint="Where playback starts inside the file"
            onCommit={(n) => patchLane('audio', selectedBed._key, () => ({ offsetSec: n }), 'source offset change')} />
          <NumberField id="bed-duration" label="Duration (s)" value={selectedBed.durationSec} min={MIN_MEDIA_SEC} max={MAX_AUDIO_TRACK_SEC}
            hint="Clamped to the file's real length at render"
            onCommit={(n) => commitDuration('audio', selectedBed._key, n)} />
          <NumberField id="bed-volume" label="Volume (×)" value={selectedBed.volume ?? 1} max={MAX_VOLUME}
            hint={selectedBed.volume > 1 ? 'Previewing a boost requires Web Audio.' : undefined}
            onCommit={(n) => patchLane('audio', selectedBed._key, () => ({ volume: n }), 'volume change')} />
          <FadeFields
            idPrefix="bed"
            entry={selectedBed}
            duration={selectedBed.durationSec}
            onCommit={(patch) => patchLane('audio', selectedBed._key, (tr) => fitFadePatch(tr, patch, tr.durationSec), 'fade change')}
          />
          {bedTools}
          <RemoveButton label="Remove audio track" onClick={() => removeFromLane('audio', selectedBed._key)} />
        </>
      )}

      <div className="pt-2 border-t border-port-border">
        <NumberField
          id="mix-clip-volume"
          label="Clip audio (×)"
          value={clipVolume ?? 1}
          max={MAX_VOLUME}
          hint={["Scales every clip's own audio.", louderThanPreview(clipVolume)].filter(Boolean).join(' ')}
          onCommit={(n) => updateLanes((prev) => ({ ...prev, audio: { ...prev.audio, clipVolume: n } }), 'clip audio change')}
        />
      </div>
    </section>
  );
}
