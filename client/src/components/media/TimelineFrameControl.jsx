/**
 * The picture size and frame rate a Video Timeline exports at: a header button that shows them, and the panel to change them.
 *
 * `onChange({ canvas, fps })` saves both and resolves once the answer is there. With `managedByFilm` the panel only says
 * where they come from.
 */
import { useId, useRef, useState } from 'react';
import { filmSourceAspect, FRAME_ASPECTS, FRAME_HEIGHTS, frameSize, PORTRAIT_HEIGHTS } from '../../../../server/lib/film/filmFrame.js';
import { validTimelineCanvas } from '../../../../server/lib/video/videoTimelineConstraints.js';

const RATES = [24, 25, 30, 50, 60];
const FIELD = 'min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs text-port-text pointer-coarse:min-h-11';

const heightsOf = ({ width, height }) => (width < height ? PORTRAIT_HEIGHTS : FRAME_HEIGHTS);
// What the cut has now stays a choice when it is none of the offered ones.
const withCurrent = (choices, current) => [...new Set([...choices, current])].sort((a, b) => a - b);

/** The same resolution in another shape: 1080p in 16:9 and 1920 high in 9:16 both have 1080 lines on their short side. */
function inAspect(canvas, aspect) {
  const short = Math.min(canvas.width, canvas.height);
  const tier = FRAME_HEIGHTS.reduce((best, height, index) => (
    Math.abs(height - short) < Math.abs(FRAME_HEIGHTS[best] - short) ? index : best
  ), 0);
  return frameSize({ aspect, height: (aspect === '9:16' ? PORTRAIT_HEIGHTS : FRAME_HEIGHTS)[tier] });
}

/** The same shape at another height. A shape that is none of the presets keeps its own. */
const atHeight = (canvas, aspect, height) => (aspect === 'other'
  ? { width: Math.round((height * canvas.width) / canvas.height / 2) * 2, height }
  : frameSize({ aspect, height }));

const rateLabel = (fps) => `${Number(fps.toFixed(3))} fps`;
const sizeLabel = ({ width, height }) => `${width}×${height}`;

export default function TimelineFrameControl({ canvas: savedCanvas, fps: savedFps, managedByFilm = false, onChange }) {
  const id = useId();
  const buttonRef = useRef(null);
  const [open, setOpen] = useState(false);
  // What was chosen, until its save is answered. A second choice made meanwhile starts from it.
  const [draft, setDraft] = useState(null);
  const { canvas, fps } = draft ?? { canvas: savedCanvas, fps: savedFps };
  const aspect = filmSourceAspect(canvas.width, canvas.height);
  const heights = withCurrent(heightsOf(canvas), canvas.height)
    .filter((height) => height === canvas.height || validTimelineCanvas(atHeight(canvas, aspect, height)));
  const summary = `${sizeLabel(canvas)} · ${rateLabel(fps)}`;

  const change = async (patch) => {
    const next = { canvas, fps, ...patch };
    setDraft(next);
    await onChange(next);
    setDraft((current) => (current === next ? null : current));
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? `${id}-panel` : undefined}
        aria-label={`Frame ${summary}`}
        title="Size and frame rate of the export"
        onClick={() => setOpen(!open)}
        className="shrink-0 whitespace-nowrap rounded-md border border-port-border px-2 py-1.5 text-xs tabular-nums text-port-text-muted hover:bg-port-border/50 hover:text-port-text pointer-coarse:min-h-11"
      >
        {summary}
      </button>
      {open && (
        <fieldset
          id={`${id}-panel`}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            setOpen(false);
            buttonRef.current?.focus();
          }}
          className="flex min-w-0 basis-full flex-wrap items-end gap-2 rounded border border-port-border bg-port-bg/40 p-2 text-[11px] text-port-text-muted"
        >
          <legend className="px-1 font-medium text-port-text">Frame</legend>
          {managedByFilm ? (
            <p>This cut still follows its film. The film&apos;s Project frame sets the size, and every film plays at {rateLabel(fps)}. Duplicate the cut to give the copy its own frame.</p>
          ) : (
            <>
              <label htmlFor={`${id}-aspect`} className="flex flex-col gap-1">
                Aspect
                <select id={`${id}-aspect`} className={FIELD} value={aspect} onChange={(event) => change({ canvas: inAspect(canvas, event.target.value) })}>
                  {aspect === 'other' && <option value="other" disabled>Other ({Number((canvas.width / canvas.height).toFixed(2))}:1)</option>}
                  {FRAME_ASPECTS.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
                </select>
              </label>
              <label htmlFor={`${id}-height`} className="flex flex-col gap-1">
                Height
                <select id={`${id}-height`} className={FIELD} value={canvas.height} onChange={(event) => change({ canvas: atHeight(canvas, aspect, Number(event.target.value)) })}>
                  {heights.map((height) => <option key={height} value={height}>{height}p</option>)}
                </select>
              </label>
              <label htmlFor={`${id}-rate`} className="flex flex-col gap-1">
                Frame rate
                <select id={`${id}-rate`} className={FIELD} value={fps} onChange={(event) => change({ fps: Number(event.target.value) })}>
                  {withCurrent(RATES, fps).map((rate) => <option key={rate} value={rate}>{rateLabel(rate)}</option>)}
                </select>
              </label>
              <p className="basis-full">The export has this size and rate, whichever clip comes first. A clip of another shape that is not cropped gets black bars. At a new rate each cut moves to the nearest frame.</p>
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
