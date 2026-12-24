import { useSocketEvent } from '../../hooks/useSocketEvent';
import { useCallback, useState } from 'react';
import { useLocation, useNavigate } from '../../lib/router/index.js';
import useListResource from '../../hooks/useListResource.js';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import { annotateContinuityFrame, getContinuityReport } from '../../services/apiContinuity.js';
import { continuityButton } from './ContinuityEntityEditor.jsx';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const silent = { silent: true };
const colors = {
  pass: 'border-port-success text-port-success',
  warn: 'border-port-warning text-port-warning',
  fail: 'border-port-error text-port-error',
};

export default function ContinuityReportBadge({ assetId }) {
  return assetId ? <ReportForAsset key={assetId} assetId={assetId} /> : null;
}

function ReportForAsset({ assetId }) {
  const [opened, setOpened] = useState(false);
  const load = useCallback(async () => {
    const { report, factsChanged = null } = await getContinuityReport(assetId, silent);
    return report ? [{ report, factsChanged }] : [];
  }, [assetId]);
  const { items, setItems, state, retry } = useListResource(load, { enabled: opened, retainOnRetry: true });
  // A report that just arrived checked the facts in effect for this render.
  useSocketEvent('continuity:report', report => {
    if (report?.assetId === assetId) setItems([{ report, factsChanged: false }]);
  }, { reconcile: opened ? retry : undefined });
  const current = items[0];
  const reportRef = useSwapFocus(current ? 'report' : opened ? state : 'closed');
  if (current) return <ReportDetails ref={reportRef} report={current.report} factsChanged={current.factsChanged} />;
  if (!opened) return <button ref={reportRef} type="button" className={continuityButton} onClick={() => setOpened(true)}>Continuity report</button>;
  if (state === 'error') return <button ref={reportRef} type="button" className={continuityButton} onClick={retry}>Retry continuity report</button>;
  return <p ref={reportRef} className="text-sm text-port-text-muted" role="status">
    {state === 'loading' ? 'Checking for a continuity report…' : 'No continuity report for this clip.'}
  </p>;
}

function ReportDetails({ report, factsChanged, ref }) {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [annotate, annotating] = useAsyncAction(async (filename) => {
    const result = await annotateContinuityFrame(report.jobId, filename, silent);
    navigate(`/media/annotate/${encodeURIComponent(`image:${result.filename}`)}?returnTo=${encodeURIComponent(`${pathname}${search}`)}`, { state: { continuityNote: result.note } });
  });
  return <details className="space-y-2 text-sm">
    <summary ref={ref} className={`inline-block cursor-pointer rounded border px-2 py-1 ${colors[report.status]}`}>Continuity {report.status}</summary>
    {factsChanged && <p role="status" className="text-port-warning">The shot's continuity facts changed after this audit, so its verdict no longer covers them. Render the shot again to audit the current facts.</p>}
    {report.error && <p role="status">{report.error}</p>}
    {report.frames.filter(frame => frame.findings.length).map(frame => <div key={frame.filename} className="space-y-1">
      <img src={`/api/continuity/reports/${report.jobId}/frames/${frame.filename}`} alt={`Flagged at ${frame.atSeconds.toFixed(2)} seconds`}
        className="max-h-32 rounded" />
      <p>{frame.atSeconds.toFixed(2)}s</p>
      <ul className="list-disc pl-5">
        {frame.findings.map(finding => <li key={`${finding.invariantId}:${finding.note}`} className="break-words">{finding.note}</li>)}
      </ul>
      <button type="button" className={continuityButton} disabled={annotating} onClick={() => annotate(frame.filename)}>Send failure frame to Annotate</button>
    </div>)}
  </details>;
}
