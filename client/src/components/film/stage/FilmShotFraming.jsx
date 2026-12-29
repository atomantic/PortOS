// Override the project's framing for one shot, moving only along the axis that extends beyond the output.
import { useId } from 'react';
import { frameRatio } from '../../../../../server/lib/film/filmFrame.js';

const center = { fit: 'crop', x: 50, y: 50 };

export default function FilmShotFraming({ shot, projectFit, frameAspect, sourceAspect, onPatch, onPreview, onSettle, disabled }) {
  const id = useId();
  const { crop, sceneId } = shot;
  const axis = sourceAspect > frameRatio(frameAspect) ? 'x' : 'y';
  const patch = framing => onPatch(sceneId, { framing });
  const move = event => {
    const framing = { fit: 'crop', ...crop, [axis]: event.target.valueAsNumber };
    if (onPreview && onSettle) onPreview(sceneId, { framing });
    else patch(framing);
  };

  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-port-text-muted">
      <label htmlFor={id} className="flex flex-wrap items-center gap-1.5">
        Shot framing
        <select id={id} value={shot.framing?.fit ?? 'project'}
          className="min-h-7 rounded border border-port-border bg-port-bg px-1.5 text-port-text pointer-coarse:min-h-11"
          onChange={event => patch(event.target.value === 'project' ? null : event.target.value === 'fit' ? { fit: 'fit' } : center)}>
          <option value="project">Project · {projectFit === 'crop' ? 'Crop' : 'Fit'}</option>
          <option value="fit">Fit</option>
          <option value="crop">Crop</option>
        </select>
      </label>
      {crop && sourceAspect && (sourceAspect === frameRatio(frameAspect)
        ? <span>Take matches the frame</span>
        : <div className="flex min-w-0 flex-1 basis-52 flex-wrap items-center gap-1.5">
            <label htmlFor={id + '-anchor'}>{axis === 'x' ? 'Horizontal' : 'Vertical'}</label>
            <input type="range" id={id + '-anchor'} className="min-w-12 flex-1 touch-none pointer-coarse:h-11"
              min={0} max={100} step={1} value={crop[axis]} aria-valuetext={crop[axis] + '%'}
              onChange={move} onPointerUp={onSettle} onPointerCancel={onSettle} onKeyUp={onSettle} onBlur={onSettle} />
            <span className="w-9 text-right font-mono tabular-nums">{crop[axis]}%</span>
            <button type="button" className="port-studio-btn pointer-coarse:min-h-11" disabled={crop[axis] === 50} onClick={() => patch(center)}>Center</button>
          </div>)}
    </fieldset>
  );
}
