import { useState } from 'react';
import { previewTimelineFilmAdoption, adoptTimelineAsFilm } from '../../services/apiImageVideo.js';

export default function TimelineFilmAdoption({ projectId, disabled, onAdopted }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  async function review() {
    setBusy(true);
    try { setPreview(await previewTimelineFilmAdoption(projectId)); }
    catch { /* request shows the error */ }
    finally { setBusy(false); }
  }
  async function adopt() {
    setBusy(true);
    try {
      const result = await adoptTimelineAsFilm(projectId, preview.revision);
      onAdopted(result.filmId);
    } catch { setPreview(null); }
    finally { setBusy(false); }
  }
  return (
    <div className="min-w-0 space-y-2 text-sm">
      {!preview ? <button type="button" disabled={disabled || busy} className="port-btn port-btn-secondary" onClick={review}>Move to Film</button> : (
        <section aria-label="Film migration preview" className="space-y-2 rounded border border-port-border p-3">
          <p className="font-medium">Adopt this cut as a Film project?</p>
          <p className="text-port-text-muted">{preview.segments} clips/stills · {preview.overlays} overlays · {preview.audioTracks} audio tracks · {preview.renders} existing renders</p>
          <p>This keeps the exact edit, original files and publishing history. No screenplay or render is generated. The editable cut stays local to this instance.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={disabled || busy || preview.rendering} className="port-btn port-btn-primary" onClick={adopt}>{busy ? 'Saving…' : 'Adopt in Film'}</button>
            <button type="button" disabled={busy} className="port-btn port-btn-secondary" onClick={() => setPreview(null)}>Cancel</button>
          </div>
        </section>
      )}
    </div>
  );
}
