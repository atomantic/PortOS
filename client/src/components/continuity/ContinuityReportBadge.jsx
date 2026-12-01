import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import useListResource from '../../hooks/useListResource.js';
import useAsyncAction from '../../hooks/useAsyncAction.js';
import socket from '../../services/socket.js';
import { annotateContinuityFrame, getContinuityReport } from '../../services/apiContinuity.js';
import { continuityButton } from './ContinuityEntityEditor.jsx';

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
  const load = useCallback(async () => [(await getContinuityReport(assetId, silent)).report], [assetId]);
  const { items, setItems, state, retry } = useListResource(load, { enabled: opened, retainOnRetry: true });
  useEffect(() => {
    const onReport = (report) => {
      if (report?.assetId === assetId) setItems([report]);
    };
    socket.on('continuity:report', onReport);
    if (opened) socket.on('connect', retry);
    return () => { socket.off('continuity:report', onReport); socket.off('connect', retry); };
  }, [assetId, setItems, retry, opened]);
  const report = items[0];
  if (report) return <ReportDetails report={report} />;
  if (!opened) return <button type="button" className={continuityButton} onClick={() => setOpened(true)}>Continuity report</button>;
  if (state === 'error') return <button type="button" className={continuityButton} onClick={retry}>Retry continuity report</button>;
  return <p className="text-sm text-port-text-muted" role="status">
    {state === 'loading' ? 'Checking for a continuity report…' : 'No continuity report for this clip.'}
  </p>;
}

function ReportDetails({ report }) {
  const navigate = useNavigate();
  const [annotate, annotating] = useAsyncAction(async (filename) => {
    const result = await annotateContinuityFrame(report.jobId, filename, silent);
    navigate(`/media/annotate/${encodeURIComponent(`image:${result.filename}`)}`, { state: { continuityNote: result.note } });
  });
  return <details className="space-y-2 text-sm">
    <summary className={`inline-block cursor-pointer rounded border px-2 py-1 ${colors[report.status]}`}>Continuity {report.status}</summary>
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
