import { FileDown, Loader2 } from '../icons';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { downloadBlob } from '../../lib/downloadBlob';
import { warnPdfTextSubstitutions } from '../../lib/pdfDownload';

export default function PdfDownloadButton({ fetchPdf, ready, title, className, iconSize, children }) {
  const [download, downloading] = useAsyncAction(async () => {
    const { blob, filename, textSubstitutions } = await fetchPdf();
    downloadBlob(blob, filename);
    warnPdfTextSubstitutions(textSubstitutions);
  }, { errorMessage: 'Failed to export PDF' });

  return (
    <button
      type="button"
      onClick={download}
      disabled={!ready || downloading}
      aria-busy={downloading}
      title={title}
      className={`inline-flex items-center rounded-lg border border-port-border bg-port-card text-white hover:border-port-accent/50 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
    >
      {downloading ? <Loader2 size={iconSize} className="animate-spin" /> : <FileDown size={iconSize} />}
      {children}
    </button>
  );
}
