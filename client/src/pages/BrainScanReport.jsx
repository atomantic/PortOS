import { useCallback } from 'react';
import { Link, useParams } from '../lib/router/index.js';
import { ArrowLeft, FileText, RefreshCw, ShieldAlert, ShieldCheck, Skull } from '../components/icons';
import { getBrainLink, getBrainScanReport } from '../services/apiBrain.js';
import MarkdownOutput from '../components/cos/MarkdownOutput';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import PageHeader from '../components/PageHeader';
import { useSocketResource } from '../hooks/useSocketResource';

const REPORT_EVENTS = ['brain:links:changed'];

const VERDICT_STYLES = {
  CLEAN: { Icon: ShieldCheck, className: 'bg-port-success/15 text-port-success border-port-success/30' },
  CAUTION: { Icon: ShieldAlert, className: 'bg-port-warning/15 text-port-warning border-port-warning/30' },
  DANGEROUS: { Icon: Skull, className: 'bg-port-error/15 text-port-error border-port-error/30' }
};

// `/brain*` is a full-width Layout route (bare `overflow-hidden` <main>), so this
// page must own its own vertical scroll or long reports get clipped below the fold.
function Shell({ children }) {
  return (
    <div className="h-full overflow-y-auto p-4 md:p-6">
      <div className="mx-auto max-w-4xl space-y-4">{children}</div>
    </div>
  );
}

export default function BrainScanReport() {
  const { id } = useParams();
  return <ScanReportForLink key={id} id={id} />;
}

function ScanReportForLink({ id }) {
  const fetchReport = useCallback(async () => {
    const [link, report] = await Promise.all([
      getBrainLink(id, { silent: true }),
      getBrainScanReport(id, { silent: true })
    ]);
    return { id, link, report };
  }, [id]);
  const { data, loading, error, refetch } = useSocketResource(fetchReport, {
    events: REPORT_EVENTS,
    matchesEvent: payload => payload?.id === id
  });
  if (loading || (data && data.id !== id)) {
    return (
      <Shell>
        <PageSkeleton
          label="Loading scan report"
          headerRowClass="flex flex-wrap items-start justify-between gap-3"
          titleWidthClass="w-64"
          cards={1}
          sidebar={false}
        />
      </Shell>
    );
  }

  if (!data && error) {
    return (
      <Shell>
        <div className="py-12">
          <ListLoadError what="the scan report" error={error} onRetry={refetch} />
          <Link to="/brain/links" className="mt-3 inline-block text-sm text-port-accent hover:underline">Back to links</Link>
        </div>
      </Shell>
    );
  }

  if (!data || !data.report) {
    return (
      <Shell>
        <div className="py-12 text-center">
          <p className="text-sm text-gray-400">This scan report is unavailable.</p>
          <Link to="/brain/links" className="mt-3 inline-block text-sm text-port-accent hover:underline">Back to links</Link>
        </div>
      </Shell>
    );
  }

  const verdict = data.link.malwareScan?.verdict;
  const verdictStyle = VERDICT_STYLES[verdict];
  const VerdictIcon = verdictStyle?.Icon;

  return (
    <Shell>
      <PageHeader
        leading={
          <Link to="/brain/links" className="inline-flex items-center gap-1 text-xs text-port-text-muted hover:text-port-text shrink-0" aria-label="Back to Brain Links">
            <ArrowLeft size={14} /> Brain Links
          </Link>
        }
        icon={FileText}
        title={data.link.title}
        subtitle={data.link.url}
        actions={
          <>
            {verdictStyle && (
              <span className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-semibold ${verdictStyle.className}`}>
                <VerdictIcon size={14} /> {verdict}
              </span>
            )}
            <button
              type="button"
              onClick={refetch}
              className="port-btn port-btn-secondary min-h-0 px-2 py-1 text-xs"
              title="Refresh scan report"
            >
              <RefreshCw size={13} /> Refresh
            </button>
          </>
        }
      />

      <article className="rounded-lg border border-port-border bg-port-card p-4 sm:p-6">
        <MarkdownOutput content={data.report} />
      </article>
    </Shell>
  );
}
