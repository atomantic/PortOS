/**
 * DawClipTrack — one lane's clips on the timeline.
 *
 * Drag a clip to move it, its edges to trim it, and the small top-corner
 * handles to shape its fades. Positions snap to the session grid (fades do
 * not). A gesture previews locally and commits a single edit on release; a
 * press that does not move selects the clip. A press on an empty spot seeks there.
 */

import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { DAW_MAX_CLIPS_PER_LANE } from '../../../../../server/lib/daw/dawLimits.js';
import toast from '../../ui/Toast';
import { CLIP_LABEL } from '../designerStyles';
import useSwapFocus from '../../../hooks/useSwapFocus';
import { fitCanvas } from '../studio/studioCanvas';
import {
  barNumberAt, clipPassSeconds, clipPlaySeconds, mapClip, mapLane, moveClip, setClipFades, snapSeconds, splitClip, trimClipEnd, trimClipStart,
} from './dawArrangement.js';
import { synthBufferKey, synthClip } from './dawAudioEngine.js';

const DRAG_SLOP_PX = 3;
const EDGE = 'absolute inset-y-0 z-10 w-2 cursor-ew-resize touch-none bg-transparent hover:bg-port-text/30 pointer-coarse:w-4';
const FADE = 'absolute top-0 z-10 h-3 w-3 cursor-ew-resize touch-none rounded-sm border border-port-text/70 bg-port-bg pointer-coarse:h-5 pointer-coarse:w-5';

const MAX_WAVE_PX = 8192;

/**
 * Backing width cap for a clip's waveform: one column per peak bucket, at most MAX_WAVE_PX.
 * Peaks hold a fixed bucket count, so backing columns past it add no detail; CSS stretches the rest.
 * Capping by the clip's own span instead would blur a short clip cut from a long source at normal zoom.
 */
function waveWidthCap(source) {
  if (!source?.peaks) return MAX_WAVE_PX;
  return Math.min(MAX_WAVE_PX, Math.max(1, source.peaks.length / 2));
}

/** Min/max waveform of the part of the source a clip plays, repeated across a looped clip. */
const ClipWave = memo(function ClipWave({ inSec, outSec, durationSec, playbackRate, loop, source, pxPerSec, color }) {
  const ref = useRef(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas && fitCanvas(canvas, { maxWidth: waveWidthCap(source) });
    if (!ctx || !source?.peaks || !(source.seconds > 0)) return;
    const { width, height } = canvas;
    const scale = width / (canvas.clientWidth || width);
    const buckets = source.peaks.length / 2;
    const playEnd = clipPlaySeconds({ inSec, outSec, durationSec, playbackRate, loop });
    const pass = outSec - inSec;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = color;
    for (let x = 0; x < width; x += 1) {
      const time = x / scale / pxPerSec;
      if (time >= playEnd) break;
      const played = time * playbackRate;
      const at = inSec + (loop ? played % pass : played);
      const bucket = Math.min(buckets - 1, Math.floor((at / source.seconds) * buckets)) * 2;
      const low = source.peaks[bucket];
      const high = source.peaks[bucket + 1];
      const top = ((1 - high) / 2) * height;
      ctx.fillRect(x, top, 1, Math.max(1, ((high - low) / 2) * height));
    }
  }, [inSec, outSec, durationSec, playbackRate, loop, source, pxPerSec, color]);
  return <canvas ref={ref} role="presentation" className="pointer-events-none absolute inset-0 h-full w-full opacity-80" />;
});

function FadeShape({ clip, pxPerSec }) {
  const width = clip.durationSec * pxPerSec;
  const fadeIn = clip.fadeInSec * pxPerSec;
  const fadeOutStart = (clipPlaySeconds(clip) - clip.fadeOutSec) * pxPerSec;
  const end = clipPlaySeconds(clip) * pxPerSec;
  if (!fadeIn && !clip.fadeOutSec) return null;
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full" viewBox={`0 0 ${Math.max(1, width)} 100`} preserveAspectRatio="none">
      {fadeIn > 0 && <polygon points={`0,0 ${fadeIn},0 0,100`} className="fill-black/40" />}
      {clip.fadeOutSec > 0 && <polygon points={`${fadeOutStart},0 ${end},0 ${end},100`} className="fill-black/40" />}
    </svg>
  );
}

const DawClipTrack = memo(function DawClipTrack({ lane, color, session, sources, width, pxPerSec, snap, selectedClipId, onSelect, onEdit, onSeek }) {
  const statusId = useId();
  // An undo can remove the clip that has the keyboard: its lane takes over.
  const laneRef = useSwapFocus(lane.clips.length);
  const [drag, setDrag] = useState(null); // { clipId, mode, x, origin, preview, moved }
  const synthPreview = !lane.clips.length && lane.kind === 'synth' ? sources[synthBufferKey(lane.id)] : null;
  const synthStatus = synthPreview?.status;
  const synthSeconds = synthPreview?.seconds;
  const clips = useMemo(
    () => (lane.clips.length ? lane.clips : lane.kind === 'synth' && synthStatus === 'ready' ? [synthClip({ id: lane.id, name: lane.name }, synthSeconds)] : []),
    [lane.clips, lane.kind, lane.id, lane.name, synthStatus, synthSeconds],
  );

  const begin = (clip, mode) => (event) => {
    if (event.button > 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ clipId: clip.id, mode, x: event.clientX, origin: clip, preview: clip, moved: false });
  };
  const move = (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < DRAG_SLOP_PX) return;
    const delta = dx / pxPerSec;
    const { origin } = drag;
    const effectiveSnap = event.altKey ? 'off' : snap;
    const at = (seconds) => snapSeconds(seconds, session, effectiveSnap);
    const sourceSeconds = sources[origin.audioFilename]?.seconds ?? null;
    const preview = {
      move: () => moveClip(origin, at(origin.startSec + delta)),
      start: () => trimClipStart(origin, at(origin.startSec + delta)),
      end: () => trimClipEnd(origin, at(origin.startSec + origin.durationSec + delta), sourceSeconds),
      fadeIn: () => setClipFades(origin, { fadeInSec: origin.fadeInSec + delta }),
      fadeOut: () => setClipFades(origin, { fadeOutSec: origin.fadeOutSec - delta }),
    }[drag.mode]();
    setDrag({ ...drag, preview, moved: true });
  };
  const end = (event) => {
    if (!drag) {
      // A press on empty track space (not a clip) seeks there.
      if (event.target === event.currentTarget) {
        const rect = event.currentTarget.getBoundingClientRect();
        onSeek((event.clientX - rect.left) / pxPerSec);
        onSelect(null);
      }
      return;
    }
    setDrag(null);
    if (!drag.moved) {
      onSelect(drag.clipId);
      return;
    }
    onEdit((current) => mapClip(current, lane.id, drag.clipId, () => drag.preview));
    onSelect(drag.clipId);
  };

  return (
    // The clip buttons and the ruler are the keyboard path; a press on empty track space is a pointer shortcut for seeking.
    <div
      ref={(node) => { laneRef.current = node?.closest('[data-daw-lane]') ?? null; }}
      data-daw-range-track=""
      className="relative h-20 shrink-0 bg-port-bg/60"
      style={{ width }}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={() => setDrag(null)}
    >
      {clips.map((stored) => {
        const clip = drag?.clipId === stored.id ? drag.preview : stored;
        const source = sources[clip.audioFilename];
        const derived = !lane.clips.length;
        const selected = selectedClipId === clip.id;
        const looped = clip.loop && clip.durationSec > clipPassSeconds(clip);
        return (
          <div
            key={clip.id}
            data-clip-id={clip.id}
            // Isolated: the trim and fade handles of a clip scrolled under the lane header must not cover its buttons.
            className={`isolate absolute inset-y-1 overflow-hidden rounded border ${selected ? 'border-port-text' : 'border-port-border'} ${derived ? 'opacity-80' : ''}`}
            style={{ left: clip.startSec * pxPerSec, width: Math.max(2, clip.durationSec * pxPerSec), backgroundColor: `color-mix(in srgb, ${color} 25%, transparent)` }}
          >
            <ClipWave
              inSec={clip.inSec}
              outSec={clip.outSec}
              durationSec={clip.durationSec}
              playbackRate={clip.playbackRate}
              loop={clip.loop}
              source={source}
              pxPerSec={pxPerSec}
              color={color}
            />
            <FadeShape clip={clip} pxPerSec={pxPerSec} />
            {looped && Array.from({ length: Math.ceil(clip.durationSec / clipPassSeconds(clip)) - 1 }, (_, index) => (
              <span key={index} aria-hidden="true" className="pointer-events-none absolute inset-y-0 border-l border-dashed border-port-text/40"
                style={{ left: (index + 1) * clipPassSeconds(clip) * pxPerSec }} />
            ))}
            {derived ? (
              <span className={`${CLIP_LABEL} absolute left-1 top-1`}>{clip.label}</span>
            ) : (
              <>
                <button
                  type="button"
                  aria-label={`Clip ${clip.label}, bar ${barNumberAt(clip.startSec, session)}`}
                  aria-pressed={selected}
                  aria-describedby={source?.status === 'loading' || source?.status === 'error' ? `${statusId}-${clip.id}` : undefined}
                  className="absolute inset-0 cursor-grab touch-pan-y text-left active:cursor-grabbing"
                  onPointerDown={begin(stored, 'move')}
                  onDoubleClick={(event) => {
                    if (stored.loop) return;
                    if (lane.clips.length >= DAW_MAX_CLIPS_PER_LANE) {
                      toast.error('Splitting would exceed the clip limit on this lane.');
                      return;
                    }
                    const rect = event.currentTarget.getBoundingClientRect();
                    const rawAt = stored.startSec + (event.clientX - rect.left) / pxPerSec;
                    const atSec = snapSeconds(rawAt, session, event.altKey ? 'off' : snap);
                    const parts = splitClip(stored, atSec);
                    if (!parts) return;
                    onEdit((current) => mapLane(current, lane.id, (l) => ({
                      clips: l.clips.flatMap((c) => (c.id === stored.id ? parts : [c])),
                    })));
                  }}
                  // Enter, Space and assistive technology send detail 0; a pointer press is already handled above.
                  onClick={(event) => { if (event.detail === 0) onSelect(clip.id); }}
                />
                {/* Beside the button, not in it: a button's contents are never announced. */}
                <div className="pointer-events-none absolute inset-0 flex flex-col items-start justify-center px-1">
                  <span aria-hidden="true" className={`${CLIP_LABEL} font-medium`}>{clip.label}</span>
                  {source?.status === 'loading' && <span id={`${statusId}-${clip.id}`} className="block px-1 text-[10px] text-port-text">Loading audio…</span>}
                  {source?.status === 'error' && <span id={`${statusId}-${clip.id}`} role="status" className="block px-1 text-[10px] text-port-error">{source.error}</span>}
                </div>
                <span aria-hidden="true" className={`${EDGE} left-0`} onPointerDown={begin(stored, 'start')} />
                <span aria-hidden="true" className={`${EDGE} right-0`} onPointerDown={begin(stored, 'end')} />
                <span aria-hidden="true" title="Fade in" className={FADE} style={{ left: Math.max(0, clip.fadeInSec * pxPerSec - 6) }} onPointerDown={begin(stored, 'fadeIn')} />
                <span aria-hidden="true" title="Fade out" className={FADE}
                  style={{ left: Math.max(0, (clipPlaySeconds(clip) - clip.fadeOutSec) * pxPerSec - 6) }} onPointerDown={begin(stored, 'fadeOut')} />
              </>
            )}
          </div>
        );
      })}
    </div>
  );
});

export default DawClipTrack;
