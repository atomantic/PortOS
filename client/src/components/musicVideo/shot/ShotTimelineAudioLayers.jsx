import { Fragment, useEffect, useRef, useState } from 'react';
import useFieldDraft from '../../../hooks/useFieldDraft.js';
import { AudioLines, Copy, Crosshair, Mic, Scissors, Trash2, Undo2, Volume2, VolumeX, X } from '../../icons';
import { formatTimecode } from '../../../lib/formatters.js';
import { clipSoundSummary, songClipSound } from '../../../../../server/lib/musicVideo/musicVideoClipSound.js';
import { preMusicClipSound, preMusicSoundSummary } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { clipOffsetSec, clipReversed, clipSpeedRate } from '../../../lib/musicVideoLayers.js';
import SourceWaveform from '../../media/waveform/SourceWaveform.jsx';
import { clipTimeAt } from '../animaticTiming.js';
import { AUDIO_LAYER_MIN_SPAN_SEC, audioLayerTrim } from '../../../../../server/lib/musicVideo/musicVideoAudioLayerTrim.js';
import { MUSIC_VIDEO_AUDIO_LAYER_MAX_VOLUME } from '../../../../../server/lib/musicVideo/musicVideoLimits.js';
import { voiceoverDbToGain } from '../../../../../server/lib/musicVideo/musicVideoVoiceover.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { commitOnEnterToGroup } from '../../../lib/a11yKeyboard.js';

// A dragged layer is pulled onto a beat, lyric line or the song's start within this many pixels.
const SNAP_PX = 6;
// A press on a layer becomes a drag after moving this far; short of it, it is a tap.
const DRAG_PX = 3;
// The narrowest a layer draws, so a short one can still be seen and grabbed.
const LAYER_MIN_PX = 10;
// A layer at least this wide shows its name.
const LABEL_MIN_PX = 40;
const GAIN_OFF_DB = -41;
const layerGainDb = (gain) => gain > 0 ? Math.max(-40, 20 * Math.log10(gain)) : GAIN_OFF_DB;
const formatGainDb = (db) => db === GAIN_OFF_DB ? '−∞ dB' : `${db > 0 ? '+' : ''}${Math.round(db * 10) / 10} dB`;
export const AUDIO_LAYER_ROW_H = 'h-8 pointer-coarse:h-12';
// Formats the upload route takes (isSupportedMusicUpload on the server).
export const AUDIO_LAYER_ACCEPT = 'audio/*,.mp3,.wav,.m4a,.ogg,.flac';

const roundMs = (t) => Math.round(t * 1000) / 1000;

/** `t` pulled onto the nearest snap point within `tolerance` seconds, or left as is. */
function snapLayerStart(t, snapPoints, tolerance) {
  let best = null;
  for (const point of [0, ...(snapPoints || [])]) {
    const gap = Math.abs(point - t);
    if (gap <= tolerance && (best == null || gap < Math.abs(best - t))) best = point;
  }
  return best == null ? { t: roundMs(Math.max(0, t)), snapped: false } : { t: roundMs(best), snapped: true };
}

/**
 * One audio layer's row: its file as a block on the song's clock, dragged
 * along the row to move it (pulled onto a nearby beat or lyric line), nudged a
 * frame with the arrow keys (Shift: a second), and tapped to open its controls
 * (`onSelect(id, toggle)`: a tap toggles them, a drag keeps them open).
 * `onMove(id, startSec)` saves a move; without it the block only selects.
 *
 * With `onTrim(id, { startSec, inSec, outSec })` each end of the block is a
 * handle: dragging the start trims (or restores) the file's opening and keeps
 * the rest where it sounds, dragging the end trims (or restores) its tail, as
 * far as the file goes. While a layer is selected or trimmed live, a dashed
 * outline shows the whole file, so how far an edge can come back out is visible.
 */
export function TimelineAudioLayerRow({ layer, pxPerSec, durationSec, songStartSec = 0, snapPoints, selected, onSelect, onMove, onTrim = null }) {
  const [drag, setDrag] = useState(null);
  const pointer = useRef(null);
  const fileSec = layer.durationSec > 0 ? layer.durationSec : null;
  const trim = audioLayerTrim(layer);
  const view = drag || { startSec: layer.startSec, inSec: trim.inSec, outSec: trim.outSec };
  const viewEnd = view.outSec ?? fileSec ?? view.inSec + 1;
  const spanSec = viewEnd - view.inSec;
  const width = Math.max(LAYER_MIN_PX, spanSec * pxPerSec);
  const maxStart = Math.max(0, durationSec - 0.05);
  // A saved move or trim arrives as the layer's new fields; the dragged view holds until then.
  useEffect(() => { setDrag((current) => (current?.saving ? null : current)); }, [layer.startSec, layer.inSec, layer.outSec]);

  // Where a drag of `d` seconds puts the layer: the whole block (`move`), its start edge (`in`) or its end edge (`out`).
  const dragTo = (mode, d) => {
    const tolerance = SNAP_PX / pxPerSec;
    if (mode === 'move') {
      const snap = snapLayerStart(Math.min(maxStart, layer.startSec + d), snapPoints, tolerance);
      return { startSec: snap.t, inSec: trim.inSec, outSec: trim.outSec, snapped: snap.snapped };
    }
    const end = trim.outSec ?? fileSec ?? trim.inSec + 1;
    if (mode === 'in') {
      // The opening can come back to the file's start, but not before the song's.
      const low = Math.max(0, trim.inSec - layer.startSec);
      const high = Math.max(low, end - AUDIO_LAYER_MIN_SPAN_SEC);
      const clampIn = (v) => Math.min(high, Math.max(low, v));
      const snap = snapLayerStart(layer.startSec + clampIn(trim.inSec + d) - trim.inSec, snapPoints, tolerance);
      const inSec = roundMs(clampIn(trim.inSec + snap.t - layer.startSec));
      return { startSec: roundMs(layer.startSec + inSec - trim.inSec), inSec, outSec: trim.outSec, snapped: snap.snapped };
    }
    const clampEnd = (v) => Math.min(fileSec ?? Infinity, Math.max(trim.inSec + AUDIO_LAYER_MIN_SPAN_SEC, v));
    const snap = snapLayerStart(layer.startSec + clampEnd(end + d) - trim.inSec, snapPoints, tolerance);
    const outSec = roundMs(clampEnd(trim.inSec + snap.t - layer.startSec));
    return { startSec: layer.startSec, inSec: trim.inSec, outSec: fileSec != null && outSec >= fileSec - 1e-3 ? null : outSec, snapped: snap.snapped };
  };
  const unchanged = (next) => Math.abs(next.startSec - layer.startSec) < 1e-4 && Math.abs(next.inSec - trim.inSec) < 1e-4 && next.outSec === trim.outSec;
  const save = (mode, next) => {
    if (mode === 'move') return onMove(layer.id, next.startSec);
    return onTrim(layer.id, { startSec: next.startSec, inSec: next.inSec || null, outSec: next.outSec });
  };

  const onPointerDown = (mode) => (event) => {
    if (event.button != null && event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointer.current = { mode, pointerId: event.pointerId, startX: event.clientX, moved: false };
  };
  const onPointerMove = (event) => {
    const p = pointer.current;
    if (!p || p.pointerId !== event.pointerId || !(p.mode === 'move' ? onMove : onTrim)) return;
    const dx = event.clientX - p.startX;
    if (!p.moved && Math.abs(dx) < DRAG_PX) return;
    p.moved = true;
    setDrag(dragTo(p.mode, dx / pxPerSec));
  };
  const onPointerUp = (event, cancelled = false) => {
    const p = pointer.current;
    if (!p || p.pointerId !== event.pointerId) return;
    pointer.current = null;
    if (!p.moved) { if (!cancelled) onSelect(layer.id); return; }
    if (cancelled || !drag || unchanged(drag)) { setDrag(null); return; }
    setDrag({ ...drag, saving: true });
    onSelect(layer.id, false);
    Promise.resolve(save(p.mode, drag)).catch(() => {}).finally(() => setDrag((current) => (current?.saving ? null : current)));
  };
  const pointerProps = (mode) => ({
    onPointerDown: onPointerDown(mode), onPointerMove, onPointerUp, onPointerCancel: (event) => onPointerUp(event, true),
  });
  const onKeyDown = (mode) => (event) => {
    const dir = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(layer.id); return; }
    if (!dir || !(mode === 'move' ? onMove : onTrim)) return;
    event.preventDefault();
    const step = dir * (event.shiftKey ? 1 : 1 / 24);
    if (mode === 'move') { onMove(layer.id, roundMs(Math.min(maxStart, Math.max(0, layer.startSec + step)))); return; }
    // A nudge moves the edge by the step exactly, not onto a snap point.
    const next = dragTo(mode, step);
    if (!unchanged(next)) save(mode, next);
  };

  const name = layer.label || 'Audio';
  const voiceOnly = Boolean(layer.originalFilename);
  // Positions and readouts share the picture clock. Drag math and writes stay on the song.
  const filmStart = view.startSec + songStartSec;
  const left = filmStart * pxPerSec;
  // The mix cuts a layer at the song's end, so the waveform stops there too.
  const soundSec = Math.min(spanSec, Math.max(0, durationSec - view.startSec));
  const trimming = drag && !drag.saving && (drag.inSec !== trim.inSec || drag.outSec !== trim.outSec);
  const handleCls = 'absolute inset-y-1 z-20 w-2 cursor-ew-resize touch-none rounded-sm bg-port-accent/70 opacity-70 hover:opacity-100 focus:outline-hidden focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-port-accent pointer-coarse:w-4';
  return (
    <>
      {fileSec != null && (selected || trimming) && (
        <div aria-hidden="true" data-testid={`audio-layer-file-${layer.id}`}
          className="pointer-events-none absolute inset-y-1 rounded-sm border border-dashed border-port-accent/50"
          style={{ left: (filmStart - view.inSec) * pxPerSec, width: fileSec * pxPerSec }} />
      )}
      {/* Under the block, whose tint and name are drawn over it. */}
      <SourceWaveform
        kind="music" asset={layer.filename} sourceStart={view.inSec} sourceEnd={viewEnd} blockSec={soundSec}
        widthPx={soundSec * pxPerSec} muted={layer.muted || layer.volume === 0}
        className="absolute inset-y-1" style={{ left, width: soundSec * pxPerSec }}
      />
      <div role="slider" tabIndex={0} aria-orientation="horizontal" data-layer-id={layer.id}
        aria-label={`Audio layer ${name}${voiceOnly ? ' (voice only)' : ''}${layer.muted ? ' (muted)' : ''}`}
        aria-valuemin={songStartSec} aria-valuemax={roundMs(songStartSec + maxStart)} aria-valuenow={roundMs(filmStart)} aria-valuetext={formatTimecode(filmStart)}
        title={`${name}${voiceOnly ? ' · voice only' : ''} · starts ${formatTimecode(filmStart)} · ${spanSec.toFixed(2)}s${onMove ? ' · drag to move' : ''}${onTrim ? ', drag an end to trim' : ''}`}
        {...pointerProps('move')} onKeyDown={onKeyDown('move')}
        className={`absolute inset-y-1 flex items-center gap-1 overflow-hidden rounded-sm border px-1 text-[10px] leading-4 touch-none select-none focus:outline-hidden focus-visible:ring-2 focus-visible:ring-port-accent ${onMove ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'} ${drag?.snapped ? 'border-port-success' : selected ? 'z-10 border-port-accent ring-2 ring-port-accent' : 'border-port-accent/60'} ${layer.muted ? 'bg-port-border/40 text-port-text-muted opacity-60' : 'bg-port-accent/20 text-port-text'}`}
        style={{ left, width }}>
        {width >= LABEL_MIN_PX && (
          <>
            {layer.muted ? <VolumeX size={11} className="shrink-0" aria-hidden="true" /> : <AudioLines size={11} className="shrink-0" aria-hidden="true" />}
            <span className="truncate">{name}</span>
            {voiceOnly && width >= LABEL_MIN_PX * 2 && <span className="shrink-0 text-port-accent">voice only</span>}
          </>
        )}
      </div>
      {onTrim && (
        <>
          <div role="slider" tabIndex={0} aria-orientation="horizontal" aria-label={`Trim the start of ${name}`}
            aria-valuemin={0} aria-valuemax={roundMs(viewEnd - AUDIO_LAYER_MIN_SPAN_SEC)} aria-valuenow={roundMs(view.inSec)}
            aria-valuetext={`${view.inSec.toFixed(2)}s into the file`} title="Drag to trim the start"
            {...pointerProps('in')} onKeyDown={onKeyDown('in')} className={handleCls} style={{ left }} />
          <div role="slider" tabIndex={0} aria-orientation="horizontal" aria-label={`Trim the end of ${name}`}
            aria-valuemin={roundMs(view.inSec + AUDIO_LAYER_MIN_SPAN_SEC)} aria-valuemax={fileSec != null ? roundMs(fileSec) : undefined} aria-valuenow={roundMs(viewEnd)}
            aria-valuetext={view.outSec == null ? 'the end of the file' : `${viewEnd.toFixed(2)}s into the file`} title="Drag to trim the end"
            {...pointerProps('out')} onKeyDown={onKeyDown('out')} className={`${handleCls} -translate-x-full`} style={{ left: left + width }} />
        </>
      )}
    </>
  );
}

const fieldCls = 'min-h-[44px] rounded border border-port-border bg-port-bg px-1.5 text-xs text-port-text disabled:opacity-50 pointer-fine:sm:min-h-[28px]';
const buttonCls = 'flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 text-xs text-port-text hover:border-port-accent disabled:opacity-40 pointer-fine:sm:min-h-[28px]';

/**
 * The selected audio layer's controls: its name, where it starts, its level
 * (dB relative to file level), mute, move it to the playhead, undo a trim (Full
 * length), and remove it. Each
 * change saves through `onChange(patch)`; a slider saves once let go.
 *
 * With `tools` (the editor's layer edits) it also splits the layer at the playhead, duplicates it there,
 * and isolates the voice in its file ("Use original" switches back; `tools.isolation` is the job slot).
 * A layer playing its isolated stem is marked "voice only".
 */
export function TimelineAudioLayerPanel({ layer, playheadSec, beforeSong = false, songStartSec = 0, onChange, onRemove, onClose, tools = null, maxVolume = MUSIC_VIDEO_AUDIO_LAYER_MAX_VOLUME, showVoiceEnhance = false, voice = null }) {
  const controls = useRef(null);
  useEffect(() => { controls.current?.scrollIntoView?.({ block: 'nearest' }); }, []);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const removeRef = useSwapFocus(confirmRemove);
  const id = `mv-audio-layer-${layer.id}`;
  const trim = audioLayerTrim(layer);
  const trimmed = trim.inSec > 0 || trim.outSec != null;
  const voiceOnly = Boolean(layer.originalFilename);
  const isolation = tools?.isolation || null;
  const isolating = Boolean(isolation?.active && isolation.context?.layerId === layer.id);
  const otherJobRunning = Boolean(isolation?.active && !isolating);
  const volumeDraft = useFieldDraft(layer.volume, (text) => { if (Number(text) !== layer.volume) onChange({ volume: Number(text) }); });
  const gainDb = layerGainDb(Number(volumeDraft.value));
  const gainText = formatGainDb(gainDb);
  const label = useFieldDraft(layer.label, (text) => {
    const next = text.trim();
    if (next && next !== layer.label) onChange({ label: next });
  });
  const start = useFieldDraft(roundMs(songStartSec + layer.startSec), (text) => {
    const next = Number(text) - songStartSec;
    if (Number.isFinite(next) && next >= 0 && Math.abs(next - layer.startSec) > 1e-4) onChange({ startSec: roundMs(next) });
  });
  return (
    <section ref={controls} aria-label={`Audio layer ${layer.label}`} className="flex min-w-0 flex-wrap items-end gap-2 border-t border-port-border px-2 py-2 text-xs">
      <div role="group" aria-label="Audio layer" className="min-w-0">
        <label htmlFor={`${id}-label`} className="block text-[10px] text-port-text-muted">Audio layer</label>
        <input id={`${id}-label`} value={label.value} maxLength={120} onChange={label.onChange} onBlur={label.onBlur}
          onKeyDown={commitOnEnterToGroup} className={`${fieldCls} w-44 max-w-full`} />
      </div>
      <div role="group" aria-label="Starts at (seconds)">
        <label htmlFor={`${id}-start`} className="block text-[10px] text-port-text-muted">Starts at (seconds)</label>
        <input id={`${id}-start`} type="number" min={songStartSec} step={0.01} inputMode="decimal" value={start.value}
          onChange={start.onChange} onBlur={start.onBlur}
          onKeyDown={commitOnEnterToGroup} className={`${fieldCls} w-24 tabular-nums`} />
      </div>
      <div>
        <label htmlFor={`${id}-volume`} className="block text-[10px] text-port-text-muted">Gain ({gainText})</label>
        <input id={`${id}-volume`} type="range" min={GAIN_OFF_DB} max={Math.floor(layerGainDb(maxVolume))} step={1}
          value={Math.round(gainDb)} aria-valuetext={gainText}
          onChange={(e) => {
            const db = Number(e.target.value);
            volumeDraft.onChange(String(db === GAIN_OFF_DB ? 0 : roundMs(voiceoverDbToGain(db))));
          }} onPointerUp={volumeDraft.onBlur} onKeyUp={volumeDraft.onBlur} onBlur={volumeDraft.onBlur}
          className="w-32" />
      </div>
      {voice?.touchUp && (
        <button type="button" className={buttonCls} disabled={voice.phase !== 'idle' || !!voice.take || !!voice.targetBlocked}
          title={voice.targetBlocked || 'Clean up, level or normalize a copy of this voiceover'}
          onClick={() => voice.touchUp(layer)}>
          <AudioLines size={13} aria-hidden="true" /> Touch up
        </button>
      )}
      {showVoiceEnhance && (
        <label className={buttonCls} title="Reduce low rumble and lift quiet speech without changing the source recording or music">
          <input type="checkbox" checked={layer.voiceEnhance === true}
            onChange={(event) => onChange({ voiceEnhance: event.target.checked })}
            className="accent-port-accent" />
          Enhance voice
        </label>
      )}
      <button type="button" className={buttonCls} aria-pressed={layer.muted} onClick={() => onChange({ muted: !layer.muted })}>
        {layer.muted ? <VolumeX size={13} aria-hidden="true" /> : <Volume2 size={13} aria-hidden="true" />}
        {layer.muted ? 'Unmute' : 'Mute'}
      </button>
      <button type="button" className={buttonCls} disabled={beforeSong} onClick={() => onChange({ startSec: roundMs(playheadSec()) })}
        title="Start this layer where the playhead is">
        <Crosshair size={13} aria-hidden="true" /> Move to playhead
      </button>
      {tools && (
        <>
          <button type="button" className={buttonCls} disabled={beforeSong} onClick={() => tools.onSplit(layer.id, roundMs(playheadSec()))}
            title="Cut this layer in two at the playhead (inside the layer, at least 0.1s from either end)">
            <Scissors size={13} aria-hidden="true" /> Split at playhead
          </button>
          <button type="button" className={buttonCls} disabled={beforeSong} onClick={() => tools.onDuplicate(layer.id, roundMs(playheadSec()))}
            title="Add a copy of this layer that starts at the playhead">
            <Copy size={13} aria-hidden="true" /> Duplicate
          </button>
          {voiceOnly ? (
            <button type="button" className={buttonCls} onClick={() => tools.onUseOriginal(layer.id)} title="Play the original recording again">
              <Undo2 size={13} aria-hidden="true" /> Use original
            </button>
          ) : (
            <button type="button" className={buttonCls} disabled={isolating || otherJobRunning} onClick={() => tools.onIsolate(layer.id)}
              title="Separate the voice from the music and noise under it with demucs. The first run installs it (a few minutes).">
              <Mic size={13} aria-hidden="true" />
              {isolating ? `${isolation.stageLabel || 'Isolating the voice…'}${isolation.stage === 'separating' && isolation.percent ? ` ${isolation.percent}%` : ''}` : 'Isolate voice'}
            </button>
          )}
          <span role="status" className="sr-only">{isolating ? isolation.stageLabel || 'Isolating the voice…' : ''}</span>
          {isolating && isolation.jobId && (
            <button type="button" className={buttonCls} onClick={isolation.cancel}>Cancel</button>
          )}
          {voiceOnly && <span className="rounded bg-port-accent/20 px-1.5 py-0.5 text-[10px] text-port-accent">voice only</span>}
        </>
      )}
      {trimmed && (
        // The opening comes back before the start, so what was heard stays where it was.
        <button type="button" className={buttonCls} title="Play the whole file again"
          onClick={() => onChange({ inSec: null, outSec: null, startSec: roundMs(Math.max(0, layer.startSec - trim.inSec)) })}>
          <AudioLines size={13} aria-hidden="true" /> Full length
        </button>
      )}
      {confirmRemove ? (
        <span className="flex items-center gap-1">
          <button type="button" className={`${buttonCls} border-port-error text-port-error`} onClick={onRemove}>
            <Trash2 size={13} aria-hidden="true" /> Remove layer
          </button>
          <button ref={removeRef} type="button" className={buttonCls} onClick={() => setConfirmRemove(false)}>Keep</button>
        </span>
      ) : (
        <button ref={removeRef} type="button" className={buttonCls} onClick={() => setConfirmRemove(true)}>
          <Trash2 size={13} aria-hidden="true" /> Remove
        </button>
      )}
      <button type="button" onClick={onClose} aria-label="Close audio layer controls" title="Close"
        className="ml-auto flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-port-text hover:border-port-accent pointer-fine:sm:min-h-[28px] pointer-fine:sm:min-w-[28px]">
        <X size={14} aria-hidden="true" />
      </button>
    </section>
  );
}

/**
 * The shots whose own clip sound plays over the music (musicVideoClipSound.js)
 * and can be heard as the render hears it: a selected video clip, timed on
 * the song, at its normal speed and forwards. A reversed or re-timed clip
 * renders silent (clipSoundMix.js), so it previews and draws silent too.
 */
function playsOverSong(scene) {
  return scene?.videoHistoryId && songClipSound(scene) && !clipReversed(scene) && clipSpeedRate(scene) === 1;
}

export function clipSoundShots(scenes) {
  return (scenes || []).filter((scene) => playsOverSong(scene)
    && typeof scene.startSec === 'number' && typeof scene.endSec === 'number' && scene.endSec > scene.startSec);
}

// Opening clips are heard through their own mix. Never add them to the preview's song mix a second time.
export function timelineClipSoundShots(shots) {
  return shots.filter(({ scene }) => playsOverSong(scene) || (scene.videoHistoryId && preMusicClipSound(scene)));
}

/**
 * The shots whose clip sound plays over the music, on one row: each a block
 * over the shot's span, its level drawn as a ramp over its fades. A tap opens
 * the shot (`onOpen(scene)`), whose Sound settings hold the level and fades.
 */
export function TimelineClipSoundRow({ shots, pxPerSec, shotName, activeSceneId, onOpen }) {
  return shots.map(({ scene, startSec, endSec }) => {
    const sound = songClipSound(scene);
    const summary = clipSoundSummary(scene) ?? preMusicSoundSummary(scene.preMusic);
    const span = endSec - startSec;
    const fadeIn = Math.min(sound?.fadeInSec || 0, span / 2);
    const fadeOut = Math.min(sound?.fadeOutSec || 0, span / 2);
    const width = Math.max(LAYER_MIN_PX, span * pxPerSec);
    const name = shotName ? shotName(scene) : 'Shot';
    const active = scene.sceneId === activeSceneId;
    // As the preview plays it: a clip held on its first frame is silent until it moves.
    const leadSec = Math.max(0, -clipOffsetSec(scene));
    const sourceStart = clipTimeAt(scene, (scene.startSec || 0) + leadSec);
    return (
      <Fragment key={scene.sceneId}>
      <SourceWaveform
        kind="video" asset={scene.videoHistoryId} sourceStart={sourceStart} sourceEnd={sourceStart + span - leadSec}
        leadSec={leadSec} blockSec={span} widthPx={span * pxPerSec}
        // A cold-open shot that is reversed or re-timed renders silent.
        muted={clipReversed(scene) || clipSpeedRate(scene) !== 1}
        className="absolute inset-y-0.5" style={{ left: startSec * pxPerSec, width: span * pxPerSec }}
      />
      <button type="button" onClick={() => onOpen?.(scene)} aria-pressed={active}
        aria-label={`Open ${name}: ${summary}`} title={summary}
        className={`absolute inset-y-0.5 overflow-hidden rounded-sm border text-left focus-visible:outline-2 focus-visible:outline-port-accent ${active ? 'border-port-accent bg-port-accent/25' : 'border-port-success/50 bg-port-success/10 hover:border-port-success'}`}
        style={{ left: startSec * pxPerSec, width }}>
        <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full text-port-success/40" viewBox={`0 0 ${span} 1`} preserveAspectRatio="none">
          <polygon points={`0,1 ${fadeIn},0 ${span - fadeOut},0 ${span},1`} fill="currentColor" />
        </svg>
        {width >= LABEL_MIN_PX && (
          <span className="pointer-events-none relative flex items-center gap-1 truncate px-1 text-[10px] leading-7 text-port-text pointer-coarse:leading-[2.75rem]">
            <Volume2 size={11} aria-hidden="true" className="shrink-0" />{name}
          </span>
        )}
      </button>
      </Fragment>
    );
  });
}
