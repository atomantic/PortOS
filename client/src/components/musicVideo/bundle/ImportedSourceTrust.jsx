import { useState } from 'react';
import Banner from '../../ui/Banner.jsx';
import toast from '../../ui/Toast';
import { trustImportedMusicVideoSource } from '../../../services/apiMusicVideo.js';

/** Trust is local to this installation and does not itself start source execution. */
export default function ImportedSourceTrust({ project, onTrusted }) {
  const [sourceReviewId, setSourceReviewId] = useState(null);
  const [sourceTrusting, setSourceTrusting] = useState(false);
  if (!project?.importedCodeInert) return null;
  return <Banner tone="warning" size="md" title="Imported source is inert" className="mb-4">
    <p>Review the code or document source before trusting it. Trusting it allows the preview to run immediately and permits later renders to execute it on this installation.</p>
    <label><input type="checkbox" checked={sourceReviewId === project.id} onChange={event => setSourceReviewId(event.target.checked ? project.id : null)} /> I reviewed this source and trust it to run locally.</label>{' '}
    <button type="button" className="port-studio-btn" disabled={sourceTrusting || sourceReviewId !== project.id} onClick={async () => {
      setSourceTrusting(true);
      try { onTrusted(await trustImportedMusicVideoSource(project.id, { silent: true })); setSourceReviewId(null); }
      catch (error) { toast.error(error?.message || 'Could not trust imported source'); }
      finally { setSourceTrusting(false); }
    }}>Trust imported source</button>
  </Banner>;
}
