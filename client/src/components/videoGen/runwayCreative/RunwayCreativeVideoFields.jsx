import FormAlert from '../../ui/FormAlert';
import { RUNWAY_CREATIVE_FIELD as field } from './runwayCreativeConstants.js';

function FramePicker({ label, frame, disabled, onChoose, onClear }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-24 text-sm">{label}</span>
      {frame?.thumbnailUrl && <img src={frame.thumbnailUrl} alt="" className="h-10 w-10 rounded object-cover" />}
      {frame ? <span className="min-w-0 flex-1 truncate text-sm">{frame.filename}</span> : <span className="flex-1 text-sm text-port-text-muted">None (optional)</span>}
      <button type="button" className="port-btn port-btn-secondary" disabled={disabled} onClick={onChoose}>{frame ? `Change ${label.toLowerCase()}` : `Choose ${label.toLowerCase()}`}</button>
      {frame && <button type="button" className="port-btn port-btn-secondary" onClick={onClear}>Remove {label.toLowerCase()}</button>}
    </div>
  );
}

export default function RunwayCreativeVideoFields({
  choice, stillError, frameLimits, sentStart, sentEnd, openPicker, clearStartFrame, setEndFrame,
  clipRatios, sentVideoRatio, defaultRatio, setVideoRatio, clipResolutions, sentResolution,
  defaultResolution, setResolution, clipDurations, sentDuration, defaultDuration, setDuration, sentAudio, setAudio,
}) {
  return (
    <fieldset className="space-y-2" aria-describedby={stillError ? 'runway-video-still-error' : undefined}>
      <legend>Shot settings</legend>
      {frameLimits ? (
        <>
          <FramePicker label="Start frame" frame={sentStart} onChoose={() => openPicker('start')} onClear={clearStartFrame} />
          {frameLimits.end
            ? <FramePicker label="End frame" frame={sentEnd} disabled={!sentStart} onChoose={() => openPicker('end')} onClear={() => setEndFrame(null)} />
            : <p className="text-sm text-port-text-muted">{choice.label} uses a start frame only.</p>}
        </>
      ) : <p className="text-sm text-port-text-muted">{choice.label} generates from the prompt only.</p>}
      <FormAlert as="p" id="runway-video-still-error" className="text-sm text-port-error">{stillError}</FormAlert>
      {clipRatios.length > 0 && (
        <label className="space-y-1" htmlFor="runway-creative-video-ratio">Aspect ratio
          <select id="runway-creative-video-ratio" className={field} value={sentVideoRatio} onChange={event => setVideoRatio(event.target.value)}>
            {!sentStart && <option value="">{defaultRatio ? `Default (${defaultRatio})` : 'Model default'}</option>}
            {clipRatios.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      )}
      {clipResolutions.length > 0 && (
        <label className="space-y-1" htmlFor="runway-creative-resolution">Resolution
          <select id="runway-creative-resolution" className={field} value={sentResolution} onChange={event => setResolution(event.target.value)}>
            <option value="">{defaultResolution ? `Default (${defaultResolution})` : 'Model default'}</option>
            {clipResolutions.map(({ value }) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      )}
      {clipDurations.length > 0 && (
        <label className="space-y-1" htmlFor="runway-creative-duration">Duration
          <select id="runway-creative-duration" className={field} value={sentDuration ?? ''} onChange={event => setDuration(event.target.value)}>
            <option value="">{defaultDuration ? `${defaultDuration} seconds (default)` : 'Model default'}</option>
            {clipDurations.map(value => <option key={value} value={value}>{value} seconds</option>)}
          </select>
        </label>
      )}
      {choice.audio && (
        <label className="flex items-center gap-2" htmlFor="runway-creative-audio">
          <input id="runway-creative-audio" type="checkbox" checked={sentAudio} onChange={event => setAudio(event.target.checked)} />
          Generate audio
        </label>
      )}
    </fieldset>
  );
}
