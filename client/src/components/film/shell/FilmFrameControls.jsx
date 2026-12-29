// The Project menu and Film Look edit the same versioned frame on the finishing slot.
import { useId } from 'react';
import { FRAME_ASPECTS, FRAME_HEIGHTS, frameSize } from '../../../../../server/lib/film/filmFrame.js';
import FilmSaveError from '../FilmSaveError.jsx';

const field = 'min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11';

export default function FilmFrameControls({ finishing, projectAspectRef, disabled = false }) {
  const id = useId();
  const { frame, available, saveFrame } = finishing;
  const size = frameSize(frame);
  return (
    <fieldset className="flex min-w-0 flex-wrap items-end gap-2 rounded border border-port-border bg-port-bg/40 p-2 text-[11px] text-port-text-muted"
      disabled={disabled || !available}>
      <legend className="px-1 font-medium text-port-text">{projectAspectRef ? 'Project frame' : 'Frame format'}</legend>
      <label htmlFor={`${id}-aspect`} className="flex flex-col gap-1">
        {projectAspectRef ? 'Aspect ratio' : 'Aspect'}
        <select id={`${id}-aspect`} ref={projectAspectRef} className={field} value={frame.aspect} onChange={event => saveFrame({ ...frame, aspect: event.target.value })}>
          {FRAME_ASPECTS.map(aspect => <option key={aspect} value={aspect}>{aspect}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-height`} className="flex flex-col gap-1">
        {projectAspectRef ? 'Frame height' : 'Height'}
        <select id={`${id}-height`} className={field} value={frame.height} onChange={event => saveFrame({ ...frame, height: Number(event.target.value) })}>
          {FRAME_HEIGHTS.map(height => <option key={height} value={height}>{height}p</option>)}
        </select>
      </label>
      <span className="py-1 font-mono text-port-text">{size.width}×{size.height}</span>
      {projectAspectRef && (
        <>
          <p>{available
            ? 'Prepare or update a cut to use this version’s frame. PortOS fits the full take inside it, including any existing borders.'
            : 'Save the script before setting the frame.'}</p>
          <FilmSaveError label="Finishing" error={finishing.error} onRetry={finishing.retry} />
        </>
      )}
    </fieldset>
  );
}
