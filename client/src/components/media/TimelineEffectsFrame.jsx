// The Video Timeline's picture with its effects, in the order the export puts them on: the picture, the cut effects and
// glitches, the timeline's own picture overlays, the film look, then the shot text. Film's Stage draws with the same parts.
import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { effectsSecAt, finishingLook, finishingWindowAt } from '../../lib/timelineEffectsPlan.js';
import CutEffectOverlay from '../film/CutEffectOverlay.jsx';
import FilmShotTextOverlay from '../film/stage/FilmShotTextOverlay.jsx';
import { useSongFrames } from '../musicVideo/animaticTiming.js';
import TransitionGlitch from '../musicVideo/TransitionGlitch.jsx';
import FilmLookFrame from './FilmLookFrame.jsx';

/**
 * `picture` is the cut's picture, and `children` its picture overlays. `plan` is a `timelineEffectsPlan`, or null to show
 * them alone. They stay mounted either way, so switching the effects loads no clip again. Playback paints from
 * `playheadRef`; React renders only where the look or the text changes.
 */
export default function TimelineEffectsFrame({ plan, playheadRef, t, playing, aspect, picture, children }) {
  const figureRef = useRef(null);
  const read = useCallback(() => ({ t: plan ? effectsSecAt(plan, playheadRef.current) : 0 }), [plan, playheadRef]);
  const clock = useMemo(() => ({ read, playing }), [read, playing]);
  const fps = plan?.fps ?? 1;
  const frameAt = useCallback(() => Math.floor(read().t * fps + 1e-6), [read, fps]);
  const time = plan ? effectsSecAt(plan, t) : 0;
  const finishing = plan && finishingWindowAt(plan, playing ? read().t : time);

  // A cut prepared before looks were kept on its clips has windows of their own, which can start inside a clip.
  const shownRef = useRef(null);
  useLayoutEffect(() => { shownRef.current = finishing; });
  const [, render] = useReducer((count) => count + 1, 0);
  const follow = useCallback((at) => {
    if (finishingWindowAt(plan, at) !== shownRef.current) render();
  }, [plan]);
  useSongFrames(null, follow, playing && plan?.looks?.scenes?.length > 0, clock);

  const endSec = plan ? plan.bounds.at(-1) / fps : 0;
  return (
    <>
      <div className="absolute inset-0">
        <FilmLookFrame look={plan && finishingLook(plan, finishing)} frame={Math.floor(time * fps + 1e-6)} frameAt={frameAt} playing={playing} className="h-full w-full">
          <div ref={figureRef} className="absolute inset-0">{picture}</div>
          {plan?.scenes.length > 0 && (
            <>
              <TransitionGlitch scenes={plan.scenes} dissolves={plan.dissolves} figureRef={figureRef} clock={clock} posters={plan.posters}
                time={time} endSec={endSec} fps={fps} />
              <CutEffectOverlay scenes={plan.fades} clock={clock} time={time} endSec={endSec} fps={fps} />
            </>
          )}
          {/* An overlay is placed and dragged against its parent's box. */}
          <div className="absolute inset-0">{children}</div>
        </FilmLookFrame>
      </div>
      {finishing?.textEffect && (
        <FilmShotTextOverlay effect={finishing.textEffect} startSec={finishing.startSec} endSec={finishing.endSec}
          clock={clock} time={playing ? null : time} aspect={aspect} />
      )}
    </>
  );
}
