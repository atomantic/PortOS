// Put a treatment such as a date stamp on one still of a Film shot. Music Video's settings and picture processor; the result is another take.

import { useState } from 'react';
import { imageTreatmentDefaults, isImageTreatmentDate } from '../../../../server/lib/musicVideo/musicVideoImageTreatments.js';
import { useAsyncAction } from '../../hooks/useAsyncAction.js';
import { createFilmStillTreatment, filmStillTreatmentUrl } from '../../services/apiFilm';
import ImageTreatmentForm from '../shotStudio/ImageTreatmentForm.jsx';
import toast from '../ui/Toast';

/** `take` is the saved still; `render` is the editor's `{ revision, blocked, onSaved }`. */
export default function FilmStillTreatment({ workId, shot, take, render, onClose }) {
  const { revision, blocked, onSaved } = render;
  const [treatment, setTreatment] = useState(() => imageTreatmentDefaults('quartz', take.filename));
  const ready = !blocked && Boolean(revision?.id && revision.contentHash) && isImageTreatmentDate(treatment.date);
  const [save, saving] = useAsyncAction(async () => {
    const base = { id: revision.id, contentHash: revision.contentHash };
    const done = await createFilmStillTreatment(workId, shot.sceneId, {
      draftVersionId: base.id, expectedContentHash: base.contentHash, treatment,
    }, { silent: true });
    onSaved?.(done.work, base);
    toast.success(`Added the dated still to shot ${shot.sceneId}`);
    onClose();
  }, { errorMessage: 'Could not make the dated still' });

  return (
    <section aria-label={`Date stamp for ${take.name}`} className="min-w-0 basis-full space-y-2 rounded border border-port-border p-2 text-xs">
      <fieldset className="min-w-0 space-y-2" disabled={saving}>
        <ImageTreatmentForm required value={treatment} imageId={take.filename} onChange={setTreatment}
          previewUrl={(value) => (value ? filmStillTreatmentUrl(workId, shot.sceneId, value) : take.src)} />
      </fieldset>
      <p className="text-port-text-muted">Made on this machine at no charge. The result is a new take and this still stays as it is.</p>
      {blocked && <p className="text-port-text-muted">{blocked}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!ready || saving} onClick={save}>
          {saving ? 'Adding…' : 'Add as new take'}
        </button>
        <button type="button" className="port-studio-btn" disabled={saving} onClick={onClose}>Cancel</button>
      </div>
    </section>
  );
}
