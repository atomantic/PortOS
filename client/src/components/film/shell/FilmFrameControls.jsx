// The Project menu and Film Look edit the same versioned frame on the finishing slot.
import { useId } from 'react';
import { changeFrameAspect, FRAME_ASPECTS, FRAME_HEIGHTS, frameSize, generationFrame, PORTRAIT_HEIGHTS } from '../../../../../server/lib/film/filmFrame.js';
import FilmSaveError from '../FilmSaveError.jsx';

const field = 'min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11';

export default function FilmFrameControls({ finishing, projectAspectRef, disabled = false }) {
  const id = useId();
  const { frame, available, saveFrame } = finishing;
  const size = frameSize(frame);
  const source = frameSize(generationFrame(frame));
  const heights = frame.aspect === '9:16' ? PORTRAIT_HEIGHTS : FRAME_HEIGHTS;
  return (
    <fieldset className="flex min-w-0 flex-wrap items-end gap-2 rounded border border-port-border bg-port-bg/40 p-2 text-[11px] text-port-text-muted"
      disabled={disabled || !available}>
      <legend className="px-1 font-medium text-port-text">{projectAspectRef ? 'Project frame' : 'Frame format'}</legend>
      <label htmlFor={`${id}-aspect`} className="flex flex-col gap-1">
        {projectAspectRef ? 'Aspect ratio' : 'Aspect'}
        <select id={`${id}-aspect`} ref={projectAspectRef} className={field} value={frame.aspect} onChange={event => saveFrame(changeFrameAspect(frame, event.target.value))}>
          {FRAME_ASPECTS.map(aspect => <option key={aspect} value={aspect}>{aspect}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-height`} className="flex flex-col gap-1">
        {projectAspectRef ? 'Frame height' : 'Height'}
        <select id={`${id}-height`} className={field} value={frame.height} onChange={event => saveFrame({ ...frame, height: Number(event.target.value) })}>
          {!heights.includes(frame.height) && <option value={frame.height}>{frame.height}p</option>}
          {heights.map(height => <option key={height} value={height}>{height}p</option>)}
        </select>
      </label>
      <span className="py-1 font-mono text-port-text">{size.width}×{size.height}</span>
      <div className="flex w-full flex-wrap gap-2">
        <label htmlFor={`${id}-source`} className="flex flex-col gap-1">
          New footage
          <select id={`${id}-source`} className={field} value={frame.sourceAspect ?? ''}
            onChange={event => saveFrame({ ...frame, sourceAspect: event.target.value })}>
            <option value="">Match output</option>
            <option value="16:9">Always 16:9</option>
          </select>
        </label>
        <label htmlFor={`${id}-fit`} className="flex flex-col gap-1">
          Framing
          <select id={`${id}-fit`} className={field} value={frame.fit ?? ''}
            onChange={event => saveFrame({ ...frame, fit: event.target.value })}>
            <option value="">Fit whole take</option>
            <option value="crop">Crop to fill</option>
          </select>
        </label>
      </div>
      {frame.sourceAspect && <p>Request {source.width}×{source.height} stills and clips. Image-to-video may follow the starting image.</p>}
      {frame.fit === 'crop' && <p>Check the edges on Stage. Use Shot framing to shift the crop or keep a whole take.</p>}
      {projectAspectRef && (
        <>
          <p>{available
            ? 'Prepare or update a cut to apply the frame. Original files stay intact.'
            : 'Save the script before setting the frame.'}</p>
          <FilmSaveError label="Finishing" error={finishing.error} onRetry={finishing.retry} />
        </>
      )}
    </fieldset>
  );
}
