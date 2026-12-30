import { formatBytes } from '../../../lib/formatters.js';
import { RUNWAY_CREATIVE_FIELD as field } from './runwayCreativeConstants.js';

export default function RunwayCreativeAudioFields({
  reference, videoFile, maxVideoBytes, invalidFile, invalidReferenceId,
  referenceTaskId, setReferenceTaskId, setReferenceFile, clearReferenceFile, videoInputRef,
}) {
  const uploadLimit = formatBytes(maxVideoBytes);
  return (
    <fieldset className="space-y-2">
      <legend>Video reference (optional)</legend>
      {reference.localUpload && (
        <div className="space-y-1">
          <label className="block space-y-1" htmlFor="runway-creative-video">Upload an MP4 to Runway
            <input
              ref={videoInputRef}
              type="file"
              id="runway-creative-video"
              accept="video/mp4,.mp4"
              className={field}
              onChange={event => setReferenceFile(event.target.files?.[0] ?? null)}
            />
          </label>
          {videoFile && (
            <button type="button" className="port-btn port-btn-secondary" onClick={clearReferenceFile}>Clear file</button>
          )}
        </div>
      )}
      {!reference.taskUnavailable && <label className="block space-y-1" htmlFor="runway-creative-reference">Runway video task ID {reference.localUpload ? '(instead of an upload)' : ''}
        <input
          id="runway-creative-reference"
          disabled={!!videoFile}
          aria-invalid={invalidReferenceId ? 'true' : undefined}
          aria-describedby={invalidReferenceId ? 'runway-creative-reference-error' : undefined}
          className={field}
          value={referenceTaskId}
          onChange={event => setReferenceTaskId(event.target.value)}
        />
      </label>}
      <p className="text-sm text-port-text-muted">Use a video between {reference.min} and {reference.max} seconds. Split longer cuts into scenes. {reference.localUpload && `MP4 uploads are limited to ${uploadLimit}. `}Leave blank for a voice take.</p>
      {invalidFile && <p role="alert" className="text-sm text-port-error">Choose a nonempty MP4 no larger than {uploadLimit}.</p>}
      {invalidReferenceId && <p id="runway-creative-reference-error" role="alert" className="text-sm text-port-error">Runway video task ID must be 8 to 120 letters, numbers, underscores, or hyphens.</p>}
    </fieldset>
  );
}
