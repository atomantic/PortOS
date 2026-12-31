import { useState } from 'react';
import { Bot, Copy } from '../../icons';
import { proposeAppPullRequestRepair } from '../../../services/apiApps.js';
import { copyToClipboard } from '../../../lib/clipboard.js';
import RunActionButton from './RunActionButton';

export default function PullRequestRepairProposal({ appId, pullRequest, providerSettings }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState(null);
  const propose = async () => {
    setBusy(true);
    setError('');
    setReport(null);
    const result = await proposeAppPullRequestRepair(appId, pullRequest.number, {
      ...providerSettings,
      expectedHeadSha: pullRequest.headSha,
    }).catch(err => {
      setError(err?.message || 'Could not prepare a repair proposal.');
      return null;
    });
    setBusy(false);
    if (result) setReport(result);
  };
  return (
    <div className="max-w-md min-w-0 space-y-2">
      <RunActionButton
        onClick={propose}
        busy={busy}
        busyLabel="Preparing repair proposal…"
        disabled={busy}
        icon={Bot}
        title="Diagnose blockers and propose exact edits without executing contributor code or merging"
        className="port-btn port-btn-secondary text-xs"
      >
        Resolve with agent
      </RunActionButton>
      <p className="text-xs text-port-text-muted">Screened repair proposal only. No code execution, push or merge.</p>
      {error && <p role="alert" className="text-xs text-port-error break-words">{error}</p>}
      {report && report.headSha === pullRequest.headSha && (
        <details open className="rounded border border-port-border p-2 space-y-2 text-xs text-port-text">
          <summary className="font-semibold">Repair proposal · {report.headSha.slice(0, 12)}</summary>
          <p className="whitespace-pre-wrap break-words">{report.diagnosis}</p>
          {report.edits.length ? (
            <>
              <p>{report.edits.length} replacement{report.edits.length === 1 ? '' : 's'} matched existing text at this commit. These edits have not been applied or tested.</p>
              <button type="button" className="port-btn port-btn-secondary" onClick={() => copyToClipboard(JSON.stringify(report, null, 2), 'Repair proposal copied')}>
                <Copy size={14} /> Copy proposal
              </button>
              {report.patch && <button type="button" className="port-btn port-btn-secondary" onClick={() => copyToClipboard(report.patch, 'Patch copied')}>
                <Copy size={14} /> Copy patch
              </button>}
              {report.edits.map(edit => (
                <details key={edit.path}>
                  <summary className="break-all">{edit.path}</summary>
                  <p className="font-semibold">Replace</p>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{edit.before}</pre>
                  <p className="font-semibold">With</p>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{edit.after}</pre>
                </details>
              ))}
            </>
          ) : <p>No exact text edits could be verified.</p>}
          {report.rejected.length > 0 && <p className="text-port-warning">Some proposed edits could not be verified. The proposal is incomplete; no complete patch was produced.</p>}
          <p className="whitespace-pre-wrap break-words">{report.verification}</p>
          <p>{report.canEdit ? 'Review and apply the proposed edits to the contributor branch if you have write access.' : 'Share the proposal with the contributor, who can apply it.'} Re-run review and CI before merging.</p>
        </details>
      )}
    </div>
  );
}
