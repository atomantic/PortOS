import { FileDown } from '../icons';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { downloadMusicVideoDevArtifactPdf } from '../../services/apiMusicVideo.js';

/**
 * Save an HTML development artifact (the Cast & Sets sheet, a catalog guide)
 * as a PDF to share. The server prints it in a sandboxed browser, which takes
 * a few seconds, so the button says so while it runs.
 */
export default function DevArtifactPdfButton({ projectId, artifact, label = 'Export PDF', className = '' }) {
  const [exportPdf, running] = useAsyncAction(async () => {
    const { blob, filename } = await downloadMusicVideoDevArtifactPdf(projectId, artifact.id, artifact.version, { silent: true });
    downloadBlob(blob, filename);
  }, { errorMessage: 'PDF export failed' });
  return (
    <button type="button" onClick={() => exportPdf()} disabled={running} aria-busy={running}
      aria-label={`${label}: ${artifact.title} v${artifact.version}`}
      className={`inline-flex items-center gap-1 rounded border border-port-border px-2 text-xs text-port-accent min-h-[44px] pointer-fine:sm:min-h-0 sm:py-1 hover:bg-port-bg/60 disabled:opacity-50 ${className}`}>
      <FileDown size={13} aria-hidden="true" /> {running ? 'Preparing PDF…' : label}
    </button>
  );
}
