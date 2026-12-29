import { useCallback, useMemo, useRef } from 'react';
import { pictureCropStyle } from '../../lib/videoFrame.js';
import { sceneCutEffects } from '../../../../server/lib/musicVideo/musicVideoCutEffects.js';
import { useImagePreload, useSettledPaint, useSongFrames } from '../musicVideo/animaticTiming.js';

/**
 * Renders cut handover effects (`fade-black`, `dissolve`, `beat-toggle`) over a
 * stage driven by `clock` (`{ read, playing }`), reusing `sceneCutEffects` so
 * Film previews match Music Video's exact handover timings.
 */
export default function CutEffectOverlay({ scenes, posters = null, clock, time, endSec = null, fps = 24 }) {
  const blackRef = useRef(null);
  const incomingRef = useRef(null);
  const effects = useMemo(() => sceneCutEffects(scenes, { fps, endSec }), [scenes, fps, endSec]);
  useImagePreload(effects.filter(({ style }) => style === 'dissolve' || style === 'beat-toggle')
    .map(({ toSceneId }) => posters?.get(toSceneId)).filter(Boolean));

  const paint = useCallback((t) => {
    const black = blackRef.current;
    const incoming = incomingRef.current;
    if (!black || !incoming) return;
    let blackOpacity = 0;
    let incomingOpacity = 0;
    let incomingId;
    for (const fx of effects) {
      if (fx.style === 'fade-black') {
        if (t >= fx.outStartSec && t < fx.cutSec && fx.cutSec > fx.outStartSec) {
          blackOpacity = Math.max(blackOpacity, Math.min(1, (t - fx.outStartSec) / (fx.cutSec - fx.outStartSec)));
        } else if (t >= fx.cutSec && t < fx.inEndSec && fx.inEndSec > fx.cutSec) {
          blackOpacity = Math.max(blackOpacity, Math.min(1, 1 - (t - fx.cutSec) / (fx.inEndSec - fx.cutSec)));
        }
      } else if (fx.style === 'dissolve' && t >= fx.windowStartSec && t < fx.cutSec && fx.cutSec > fx.windowStartSec) {
        incomingId = fx.toSceneId;
        incomingOpacity = Math.min(1, (t - fx.windowStartSec) / (fx.cutSec - fx.windowStartSec));
      } else if (fx.style === 'beat-toggle' && fx.incoming?.some(([a, b]) => t >= a && t < b)) {
        incomingId = fx.toSceneId;
        incomingOpacity = 1;
      }
    }
    black.style.opacity = String(blackOpacity);
    black.style.visibility = blackOpacity > 0.001 ? 'visible' : 'hidden';
    const incomingSrc = incomingOpacity > 0.001 && posters?.get?.(incomingId);
    if (incomingSrc) {
      const next = scenes.find(scene => scene.sceneId === incomingId);
      const crop = pictureCropStyle(next?.crop, next?.mirror);
      incoming.style.objectFit = crop?.objectFit ?? '';
      incoming.style.objectPosition = crop?.objectPosition ?? '';
      incoming.style.transform = next?.mirror ? 'scaleX(-1)' : '';
      if (incoming.getAttribute('src') !== incomingSrc) incoming.setAttribute('src', incomingSrc);
    }
    const visible = incomingSrc && incoming.complete && incoming.naturalWidth > 0;
    incoming.style.opacity = visible ? String(incomingOpacity) : '0';
    incoming.style.visibility = visible ? 'visible' : 'hidden';
  }, [effects, posters, scenes]);

  useSettledPaint(null, time, paint, clock);
  useSongFrames(null, paint, effects.length > 0, clock);

  if (!effects.length) return null;
  return (
    <>
      <img
        ref={incomingRef}
        onLoad={() => paint(clock?.read().t ?? time)}
        alt=""
        aria-hidden="true"
        data-testid="film-cut-incoming"
        style={{ visibility: 'hidden', opacity: 0 }}
        className="pointer-events-none absolute inset-0 h-full w-full object-contain"
      />
      <div
        ref={blackRef}
        aria-hidden="true"
        data-testid="film-cut-fade"
        style={{ visibility: 'hidden', opacity: 0 }}
        className="pointer-events-none absolute inset-0 bg-black"
      />
    </>
  );
}
