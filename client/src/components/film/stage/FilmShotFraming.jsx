// Override the project's framing for one shot: place and enlarge the crop, and move it during the shot.
import { useId, useRef } from 'react';
import { ArrowLeftRight, Pause, Play } from '../../icons';
import { FRAMING_ZOOM, frameRatio, frameSize } from '../../../../../server/lib/film/filmFrame.js';

const center = { fit: 'crop', x: 50, y: 50 };
const AXES = ['x', 'y'];
const isCentered = (point) => AXES.every((axis) => point[axis] === 50);
const samePoint = (a, b) => a.zoom === b.zoom && AXES.every((axis) => a[axis] === b[axis]);

function FramingSlider({ label, percent, onPercent, ...input }) {
  const id = useId();
  const shown = `${Math.round(percent)}%`;
  return (
    <div className="min-w-0">
      <div className="flex justify-between gap-2">
        <label htmlFor={id}>{label}</label>
        <span className="font-mono tabular-nums">{shown}</span>
      </div>
      <input type="range" id={id} className="block w-full touch-none pointer-coarse:h-11" min={0} max={100} step={1} value={percent}
        aria-valuetext={shown} onChange={(event) => onPercent(event.target.valueAsNumber)} {...input} />
    </div>
  );
}

/**
 * `source` is the take's own `{ width, height, aspect }`, null until it has loaded. `player` is the picture over the
 * controls: `cueEdge('start' | 'end')` rests it on that end of the shot, and `playStill` plays a still's move.
 */
export default function FilmShotFraming({ shot, projectFit, frameAspect, frameHeight, source, player, onPatch, onPreview, onSettle, disabled }) {
  const id = useId();
  const { crop, sceneId } = shot;
  const ratio = frameRatio(frameAspect);
  const start = { x: crop?.x ?? 50, y: crop?.y ?? 50, zoom: crop?.zoom ?? 1 };
  const end = crop?.to ?? null;
  // The ends as they were when the drag of a slider began. A zoom that passes 100% gives up the end's position, and back above
  // it the end has it again.
  const drag = useRef(null);
  const patch = framing => {
    drag.current = null;
    onPatch(sceneId, { framing });
  };
  // Whether a window can travel along an axis: the picture extends beyond it there.
  const hasSpare = (axis, zoom) => zoom > 1 || (axis === 'x' ? source?.aspect > ratio : source?.aspect < ratio);

  // A split half's `part` says at which of its ends the move goes on in the other half. An end that changes no longer meets
  // the other half, so the move starts or stops softly there.
  const partOf = (from, to) => {
    const part = { from: samePoint(from, start) ? crop.part.from : 0, to: samePoint(to, end) ? crop.part.to : 1 };
    return part.from > 0 || part.to < 1 ? part : null;
  };
  const framingOf = (from, to, part = to && crop?.part ? partOf(from, to) : null) => {
    const [first, last] = [{ ...from }, to && { ...to }];
    // An end without spare picture, at 100%, looks the same at every position. It takes the other end's, so that the
    // frame goes straight there.
    if (last) for (const axis of AXES) {
      if (!hasSpare(axis, last.zoom)) last[axis] = first[axis];
      else if (!hasSpare(axis, first.zoom)) first[axis] = last[axis];
    }
    const { zoom, ...place } = first;
    return { fit: 'crop', ...place, ...(zoom > 1 ? { zoom } : {}), ...(last ? { to: last } : {}), ...(last && part ? { part } : {}) };
  };
  const edit = (edge, key, value) => {
    const slider = `${sceneId} ${edge} ${key}`;
    if (drag.current?.slider !== slider) drag.current = { slider, start, end };
    const before = drag.current;
    const framing = edge === 'start' ? framingOf({ ...before.start, [key]: value }, before.end) : framingOf(before.start, { ...before.end, [key]: value });
    if (end) player?.cueEdge(edge);
    if (onPreview && onSettle) onPreview(sceneId, { framing });
    else onPatch(sceneId, { framing });
  };
  const settleDrag = () => {
    drag.current = null;
    onSettle?.();
  };
  const swap = () => patch(framingOf(end, start, crop.part && { from: 1 - crop.part.to, to: 1 - crop.part.from }));

  const zoomed = Math.max(start.zoom, end?.zoom ?? 1);
  const enlarged = Boolean(source) && zoomed > 1
    && Math.min(source.width, source.height * ratio) / zoomed < frameSize({ aspect: frameAspect, height: frameHeight }).width - 1;
  const sliders = (edge, point) => {
    const suffix = edge === 'end' ? ' at the end' : '';
    const column = edge === 'end' ? 'col-start-2' : 'col-start-1';
    const settle = { onPointerUp: settleDrag, onPointerCancel: settleDrag, onKeyUp: settleDrag, onBlur: settleDrag };
    return [
      { key: 'zoom', label: 'Zoom', row: 'row-start-2', percent: point.zoom * 100, min: FRAMING_ZOOM.min * 100, max: FRAMING_ZOOM.max * 100, 'aria-describedby': `${id}-enlarged` },
      { key: 'x', label: 'Horizontal', row: 'row-start-3', percent: point.x },
      { key: 'y', label: 'Vertical', row: 'row-start-4', percent: point.y },
    ].map(({ key, label, row, ...range }) => (
      <div key={edge + key} className={`min-w-0 ${column} ${row}`}>
        <FramingSlider {...settle} {...range} label={label + suffix} disabled={!source || (key !== 'zoom' && (!crop || !hasSpare(key, point.zoom)))}
          onPercent={percent => edit(edge, key, key === 'zoom' ? percent / 100 : percent)} />
      </div>
    ));
  };

  return (
    // Every row is always there, also for a shot that plays whole, so the end's sliders appear without moving anything.
    <fieldset disabled={disabled} className="grid w-full min-w-0 grid-cols-2 items-center gap-x-4 gap-y-1 text-xs text-port-text-muted">
      <label htmlFor={id} className="flex min-w-0 flex-wrap items-center gap-1.5">
        Shot framing
        <select id={id} value={shot.framing?.fit ?? 'project'}
          className="min-h-7 min-w-0 rounded border border-port-border bg-port-bg px-1.5 text-port-text pointer-coarse:min-h-11"
          onChange={event => patch(event.target.value === 'project' ? null : event.target.value === 'fit' ? { fit: 'fit' } : center)}>
          <option value="project">Project · {projectFit === 'crop' ? 'Crop' : 'Fit'}</option>
          <option value="fit">Fit</option>
          <option value="crop">Crop</option>
        </select>
      </label>
      <label htmlFor={`${id}-move`} className="inline-flex min-h-7 items-center gap-1.5 pointer-coarse:min-h-11">
        <input id={`${id}-move`} type="checkbox" checked={Boolean(end)} disabled={!source}
          onChange={event => patch(framingOf(start, event.target.checked ? start : null))} />
        Move during the shot
      </label>
      {sliders('start', start)}
      {end && sliders('end', end)}
      <div className="col-start-1 row-start-5 flex items-center gap-1.5">
        <button type="button" className="port-studio-btn pointer-coarse:min-h-11" disabled={isCentered(start) && (!end || isCentered(end))}
          onClick={() => patch(framingOf({ ...start, x: 50, y: 50 }, end && { ...end, x: 50, y: 50 }))}>Center</button>
        {end && player?.playStill && (
          <button type="button" className="port-studio-btn pointer-coarse:min-h-11" aria-label={player.playing ? 'Pause move' : 'Play move'} onClick={player.playStill}>
            {player.playing ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
            {player.playing ? 'Pause' : 'Play'}
          </button>
        )}
      </div>
      {end && (
        <button type="button" className="port-studio-btn col-start-2 row-start-5 max-w-full justify-self-start whitespace-normal text-left pointer-coarse:min-h-11" disabled={!source} onClick={swap}>
          <ArrowLeftRight size={12} aria-hidden="true" /> Swap start and end
        </button>
      )}
      <p id={`${id}-enlarged`} className="col-span-2 min-h-4 text-port-warning">{enlarged && 'The picture is enlarged beyond its own size'}</p>
    </fieldset>
  );
}
