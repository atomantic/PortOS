import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { timelineShotAt } from '../../../lib/musicVideoTimeline.js';
import { effectNaturalSec, effectTimeAt } from '../../../lib/musicVideoTimelineEffects.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { isWholeShotSignal, signalStylePatch } from '../../../../../server/lib/musicVideo/signalTuning.js';
import { glitchPreviewTime, SetGlitchDraft } from '../../videoEditor/GlitchPreview.jsx';
import { NEW_GLITCH_STYLE } from '../scene/SceneGlitches.jsx';
import { timelineEffectLanes } from './ShotTimelineEffects.jsx';

// The selected effect plays from this long before it to this long after it.
const LOOP_LEAD_SEC = 0.75;
const roundMs = (t) => Math.round(t * 1000) / 1000;

export default function useTimelineEffectSelection({
  savedShots, shots, onScreenId, onPreview, playing, onEditShot, timeRef, effectOptions,
  durationSec, loopRef, libraryEl, onOpenEffects = null,
}) {
  // The shot whose effects are being configured under the timeline, and the in-shot effect selected in it.
  const [effectsOfId, setEffectsOfId] = useState(null);
  const [selectedFx, setSelectedFx] = useState(null);
  const [loopOn, setLoopOn] = useState(true);
  const effectsShot = effectOptions ? savedShots.find((shot) => shot.sceneId === effectsOfId) || null : null;
  const playheadShot = savedShots.find((shot) => shot.sceneId === onScreenId) || null;
  const playheadGlitches = Array.isArray(playheadShot?.scene.glitches) ? playheadShot.scene.glitches : [];
  // Move the player to `t` without changing whether it plays.
  const cue = (t) => onPreview?.(roundMs(Math.max(0, t)), playing);
  const setDraft = useContext(SetGlitchDraft);
  // SceneGlitches clears the draft when its preview callback changes. Keep that
  // callback stable even when a seek updates the workspace during a drag.
  const live = useRef(null);
  live.current = { effectsShot, playing, onPreview };
  const previewGlitches = useCallback((glitches, index) => {
    const { effectsShot: shot, playing: moving, onPreview: seek } = live.current;
    setDraft?.(glitches && shot ? { sceneId: shot.sceneId, glitches } : null);
    if (!glitches || !shot || moving) return;
    const t = glitchPreviewTime(glitches[index], timeRef.current, shot.startSec, shot.endSec);
    if (t != null) seek?.(roundMs(t), false);
  }, [setDraft, timeRef]);
  // Playing, run up to the effect. Paused, rest on a frame that shows it, so the next effect is added in the same place.
  const cueEffect = (shot, glitch) => {
    if (!Number.isFinite(glitch?.atSec)) return;
    const t = playing && glitch.style !== 'signal-tune' ? shot.startSec + glitch.atSec - LOOP_LEAD_SEC
      : glitchPreviewTime(glitch, timeRef.current, shot.startSec, shot.endSec);
    if (t != null) cue(t);
  };
  // A new in-shot effect at the playhead, selected and cued.
  const addEffect = (style = NEW_GLITCH_STYLE) => {
    const t = timeRef.current;
    const shot = timelineShotAt(savedShots, t);
    if (!shot || t >= shot.endSec || !onEditShot) return;
    const glitches = Array.isArray(shot.scene.glitches) ? shot.scene.glitches : [];
    if (glitches.length >= MUSIC_VIDEO_SHOT_GLITCH_LIMIT) return;
    // The frame on screen, not the nearest one: the playhead can rest late in its frame.
    const { atSec } = effectTimeAt(shot, Math.floor(t * 24 + 1e-6) / 24);
    const glitch = style === 'signal-tune' ? { atSec, ...signalStylePatch(style) } : { atSec, style };
    onEditShot(shot.sceneId, { glitches: [...glitches, glitch] });
    setEffectsOfId(shot.sceneId);
    setSelectedFx({ sceneId: shot.sceneId, index: glitches.length });
    onOpenEffects?.();
    cueEffect(shot, glitch);
  };
  const effectLanes = useMemo(() => (effectOptions ? timelineEffectLanes(shots, effectOptions) : null), [shots, effectOptions]);
  const selectEffects = (sceneId, toggle) => {
    setSelectedFx(null);
    setEffectsOfId((current) => {
      const next = toggle && current === sceneId ? null : sceneId;
      if (next) onOpenEffects?.();
      return next;
    });
  };
  // The selected effect's stretch of the song with a little either side, the loop the preview plays.
  const fxShot = selectedFx ? savedShots.find((shot) => shot.sceneId === selectedFx.sceneId) : null;
  const fxGlitch = fxShot?.scene.glitches?.[selectedFx.index] || null;
  const loopRange = fxGlitch && Number.isFinite(fxGlitch.atSec) ? (() => {
    if (isWholeShotSignal(fxGlitch)) return { start: fxShot.startSec, end: Math.min(durationSec, fxShot.endSec) };
    const start = fxShot.startSec + fxGlitch.atSec;
    const last = start + (fxGlitch.count > 1 && fxGlitch.everySec ? (fxGlitch.count - 1) * fxGlitch.everySec : 0);
    const end = Math.min(fxShot.endSec, last + (fxGlitch.lengthSec || effectNaturalSec(fxGlitch.style)));
    return { start: Math.max(0, start - LOOP_LEAD_SEC), end: Math.min(durationSec, end + LOOP_LEAD_SEC) };
  })() : null;
  loopRef.current = loopOn && loopRange && onPreview ? { ...loopRange, jump: (t) => onPreview(roundMs(t), true) } : null;
  const preview = (glitch) => cueEffect(fxShot, glitch);
  const selectEffect = (sceneId, index) => {
    setEffectsOfId(sceneId);
    setSelectedFx({ sceneId, index });
    onOpenEffects?.();
    const shot = savedShots.find((entry) => entry.sceneId === sceneId);
    cueEffect(shot, shot?.scene.glitches?.[index]);
  };
  // The side panel starts at its top whenever it changes between the library and a shot's settings.
  const panelKey = effectsShot ? `${effectsShot.sceneId}:${selectedFx?.index ?? ''}` : '';
  useEffect(() => { if (libraryEl) libraryEl.scrollTop = 0; }, [libraryEl, panelKey]);
  return { effectsShot, selectedFx, fxGlitch, playheadShot, playheadGlitches, addEffect, loopOn,
    setLoopOn, loopRange, preview, previewGlitches, selectEffects, selectEffect, setEffectsOfId, setSelectedFx,
    effectLanes };
}
