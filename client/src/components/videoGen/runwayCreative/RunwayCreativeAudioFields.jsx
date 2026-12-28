import { formatBytes } from '../../../lib/formatters.js';
import { RUNWAY_CREATIVE_FIELD as field } from './runwayCreativeConstants.js';

export default function RunwayCreativeAudioFields({
  reference, videoFile, maxVideoBytes, invalidFile, referenceTaskId, setReferenceTaskId, setReferenceFile,
}) {
  const uploadLimit = formatBytes(maxVideoBytes);
  return (
    <fieldset className="space-y-2">
      <legend>Video reference (optional)</legend>
      {reference.localUpload && <label className="block space-y-1" htmlFor="runway-creative-video">Upload an MP4 to Runway
        <input type="file" id="runway-creative-video" accept="video/mp4,.mp4" className={field} onChange={event => setReferenceFile(event.target.files?.[0] ?? null)} />
      </label>}
      {!reference.taskUnavailable && <label className="block space-y-1" htmlFor="runway-creative-reference">Runway video task ID {reference.localUpload ? '(instead of an upload)' : ''}
        <input id="runway-creative-reference" disabled={!!videoFile} className={field} value={referenceTaskId} onChange={event => setReferenceTaskId(event.target.value)} />
      </label>}
      <p className="text-sm text-port-text-muted">Use a video between {reference.min} and {reference.max} seconds. Split longer cuts into scenes. {reference.localUpload && `MP4 uploads are limited to ${uploadLimit}. `}Leave blank for a voice take.</p>
      {invalidFile && <p role="alert" className="text-sm text-port-error">Choose a nonempty MP4 no larger than {uploadLimit}.</p>}
    </fieldset>
  );
}
