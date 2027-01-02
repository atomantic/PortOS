// The Effects section of the Video Timeline inspector: a clip's transitions, in-shot effects, look and text, in the controls that Film and Music Video use.

import { useCallback, useContext, useEffect, useId, useRef } from 'react';
import { useLocalStorageBool } from '../../hooks/useLocalStorageBool.js';
import { blockedEffectNotes, effectCueSec, segmentEffectLabels, segmentEffectPatch } from '../../lib/timelineClipEffects.js';
import { assetUrl, segmentDuration, segmentStarts, timelineFps } from '../../lib/videoTimelineModel';
import { isWholeShotSignal } from '../../../../server/lib/musicVideo/signalTuning.js';
import { ChevronDown, Zap } from '../icons';
import ShotFilmLook from '../musicVideo/shot/ShotFilmLook.jsx';
import { ShotEffectFields } from '../musicVideo/shot/ShotTimelineEffects.jsx';
import { glitchPreviewTime, SetGlitchDraft } from '../videoEditor/GlitchPreview.jsx';
import VideoTimelineClipText from './VideoTimelineClipText.jsx';

// What the shared controls say about a timeline's render.
const OPTIONS = Object.freeze({
  // A timeline has no beat grid.
  previewOnlyCuts: Object.freeze(['beat-toggle']),
  previewOnlyLabel: 'plays as a cut',
  dissolveTitle: 'The two clips blend, half the length on each side of the cut. In the render each keeps moving where its file has footage past the cut.',
});

/**
 * `segment` is the clip or still at `index` as saved, `segments` the video lane as it plays, and `storedFps` the rate
 * stored with the cut. A change shows in the player while it is dragged or typed (`SetGlitchDraft`) and is saved as one
 * edit. The paused playhead goes to an effect that the player does not show yet, through `playersRef.current.showAt`.
 */
export default function VideoTimelineClipEffects({ segment, index, segments, storedFps, source, finishing, metaFor, playheadRef, playersRef, patchLane }) {
  const [open, , toggle] = useLocalStorageBool('portos-timeline-clip-effects', true);
  const setDraft = useContext(SetGlitchDraft);
  const id = useId();
  const startSec = segmentStarts(segments)[index];
  const endSec = startSec + segmentDuration(segments[index]);
  const clip = { startSec, endSec, isLast: index === segments.length - 1, fps: timelineFps(segments, metaFor, storedFps) };
  const showAt = (sec) => { if (sec !== null) playersRef.current.showAt?.(Math.round(sec * 1000) / 1000); };
  const showGlitch = (glitch) => showAt(glitchPreviewTime(glitch, playheadRef.current, startSec, endSec, clip.fps));

  // The draft belongs to the clip by its place in the lane, as the player's plan names it.
  const preview = (patch) => {
    setDraft(patch && { sceneId: String(index), ...patch });
    if (patch) showAt(effectCueSec(patch, clip, playheadRef.current));
  };
  const previewText = (textEffect) => preview(textEffect && { textEffect });
  // SceneGlitches drops its preview when this callback changes, and a drag can move the playhead.
  const live = useRef(null);
  live.current = (glitches, at) => {
    // At the very end of the clip there is no frame left for an effect.
    setDraft({ sceneId: String(index), glitches: glitches.filter((glitch) => isWholeShotSignal(glitch) || glitch.atSec < endSec - startSec) });
    showGlitch(glitches[at]);
  };
  const previewGlitches = useCallback((glitches, at) => (glitches ? live.current(glitches, at) : setDraft(null)), [setDraft]);
  // A draft ends with the clip it was made on: Undo can change the clip, or its place, while a field keeps the focus.
  useEffect(() => () => setDraft(null), [setDraft, segment, index]);

  const save = (patch, what = 'effect change') => {
    const saved = segmentEffectPatch(patch);
    setDraft(null);
    patchLane('segment', segment._key, () => saved, what);
    const before = segment.glitches ?? [];
    if (saved.glitches?.length >= before.length) showGlitch(saved.glitches.find((glitch, i) => glitch !== before[i]));
    showAt(effectCueSec(saved, clip, playheadRef.current));
  };

  const effects = segmentEffectLabels(segment);
  const sample = segment.type === 'still' ? assetUrl(segment.assetKind, segment.assetFile) : assetUrl('video-thumbnails', metaFor(segment.clipId)?.thumbnail);
  return (
    <div role="group" aria-label="Clip effects" data-clip-effects className="min-w-0 space-y-3 rounded-lg border border-port-border p-2 text-port-text [&_select]:max-w-full">
      <button type="button" aria-expanded={open} onClick={toggle} title={effects.join(' · ') || undefined}
        className="flex w-full items-center gap-2 text-left text-xs font-medium pointer-coarse:min-h-11">
        <Zap size={14} aria-hidden="true" className="shrink-0 text-port-accent" />
        Effects
        {effects.length > 0 && <span className="rounded bg-port-accent/10 px-1.5 text-port-accent">{effects.length}</span>}
        <ChevronDown size={14} aria-hidden="true" className={`ml-auto shrink-0 ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <>
          <ShotEffectFields
            scene={{ ...segment, sceneId: segment._key, startSec, endSec }} isLast={clip.isLast} onChange={save}
            options={{ ...OPTIONS, noWipe: [index === 0 && 'in', clip.isLast && 'out'].filter(Boolean) }}
            onPreviewGlitches={previewGlitches} onPreviewCut={preview}
          />
          {blockedEffectNotes(segments, index).map((note) => <p key={note} role="status" className="text-xs text-port-warning">{note}</p>)}
          <ShotFilmLook
            project={{ filmLook: finishing?.filmLook }} scene={{ sceneId: segment._key, filmLook: segment.filmLook }} fieldId={(field) => `${id}-${field}`}
            scopeLabel={finishing?.filmLook ? 'Film' : 'Timeline'} sampleSrc={sample} onChange={(patch) => save(patch, 'look change')} onPreview={preview}
          />
          <VideoTimelineClipText effect={segment.textEffect ?? null} lengthSec={endSec - startSec} inFilm={source?.kind === 'film'} onPreview={previewText}
            onSave={(textEffect) => save({ textEffect }, 'text change')} />
        </>
      )}
    </div>
  );
}
