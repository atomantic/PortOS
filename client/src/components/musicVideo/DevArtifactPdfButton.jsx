import { useEffect, useId, useState } from 'react';
import { FileDown } from '../icons';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { downloadMusicVideoDevArtifactPdf, getMusicVideoPdfExportAvailability } from '../../services/apiMusicVideo.js';

// The host's print capability does not change while the page is open, so every
// button shares one read. A failed read is not "unavailable": it is retried by
// the next button that mounts, and the button stays usable meanwhile.
let availabilityRead = null;
const readAvailability = () => {
  availabilityRead ??= getMusicVideoPdfExportAvailability({ silent: true }).catch((error) => {
    availabilityRead = null;
    throw error;
  });
  return availabilityRead;
};
/** Test hook: forget the shared read. */
export const _resetPdfExportAvailability = () => { availabilityRead = null; };

/**
 * Save an HTML development artifact (the Cast & Sets sheet, a catalog guide)
 * as a PDF to share. The server prints it in its sandboxed preview browser,
 * which takes a few seconds, so the button says so while it runs. A host
 * without that sandbox (Windows) shows the button disabled with the reason.
 */
export default function DevArtifactPdfButton({ projectId, artifact, label = 'Export PDF', className = '' }) {
  const [unavailable, setUnavailable] = useState(null);
  const reasonId = useId();
  useEffect(() => {
    let live = true;
    readAvailability().then((result) => {
      if (live && result?.available === false) setUnavailable(result.reason || 'PDF export is unavailable on this PortOS host.');
    }, () => {});
    return () => { live = false; };
  }, []);
  const [exportPdf, running] = useAsyncAction(async () => {
    const { blob, filename } = await downloadMusicVideoDevArtifactPdf(projectId, artifact.id, artifact.version, { silent: true });
    downloadBlob(blob, filename);
  }, { errorMessage: 'PDF export failed' });
  return (
    <span className={`inline-flex min-w-0 max-w-full flex-col items-start gap-0.5 ${className}`}>
      <button type="button" onClick={() => exportPdf()} disabled={running || !!unavailable} aria-busy={running}
        aria-label={`${label}: ${artifact.title} v${artifact.version}`} aria-describedby={unavailable ? reasonId : undefined}
        className="inline-flex items-center gap-1 rounded border border-port-border px-2 text-xs text-port-accent min-h-[44px] pointer-fine:sm:min-h-0 sm:py-1 hover:bg-port-bg/60 disabled:opacity-50">
        <FileDown size={13} aria-hidden="true" /> {running ? 'Preparing PDF…' : label}
      </button>
      {unavailable && <span id={reasonId} className="text-[11px] text-port-text-muted break-words">{unavailable}</span>}
    </span>
  );
}
