import { useState } from 'react';
import { Bot, Copy } from '../../icons';
import { applyAppPullRequestRepair, proposeAppPullRequestRepair } from '../../../services/apiApps.js';
import { copyToClipboard } from '../../../lib/clipboard.js';
import RunActionButton from './RunActionButton';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import toast from '../../ui/Toast';

export default function PullRequestRepairProposal({ appId, pullRequest, providerSettings, onApplied }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState(null);
  const [armed, setArmed] = useState(false);
  const [applying, setApplying] = useState(false);
  const [consumed, setConsumed] = useState(false);
  const propose = async () => {
    setBusy(true);
    setError('');
    setReport(null);
    setArmed(false);
    setConsumed(false);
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
  const apply = async () => {
    const proposal = report?.applyProposal;
    if (!proposal || consumed || applying) return;
    setApplying(true);
    setConsumed(true);
    setError('');
    const result = await applyAppPullRequestRepair(appId, pullRequest.number, {
      proposalId: proposal.id, digest: proposal.digest, expectedHeadSha: proposal.headSha,
    }).catch(err => {
      setError(err?.message || 'Could not verify publication. Refresh the request before trying again.');
      return null;
    });
    setApplying(false);
    setArmed(false);
    if (result?.applied) {
      toast.success(`Published patch commit ${result.commit.slice(0, 12)}. ${result.pullRequestCurrent ? 'Re-run review and wait for checks.' : 'The request changed; refresh before reviewing.'}`);
      onApplied?.();
    }
  };
  return (
    <div className="max-w-md min-w-0 space-y-2">
      <RunActionButton
        onClick={propose}
        busy={busy}
        busyLabel="Preparing repair proposal…"
        disabled={busy || applying}
        icon={Bot}
        title="Diagnose blockers and propose exact edits without executing contributor code or merging"
        className="port-btn port-btn-secondary text-xs"
      >
        Resolve with agent
      </RunActionButton>
      <p className="text-xs text-port-text-muted">Screened repair proposal. Apply a verified patch only after confirmation; no contributor code execution or merge.</p>
      {error && <p role="alert" className="text-xs text-port-error break-words">{error}</p>}
      {report && report.headSha === pullRequest.headSha && (
        <details open className="rounded border border-port-border p-2 space-y-2 text-xs text-port-text">
          <summary className="font-semibold">Repair proposal · {report.headSha.slice(0, 12)}</summary>
          <p className="whitespace-pre-wrap break-words">{report.diagnosis}</p>
          {report.edits.length ? (
            <>
              <p>{report.edits.length} replacement{report.edits.length === 1 ? '' : 's'} matched existing text at this commit. These edits have not been applied or tested.</p>
              <button type="button" className="port-btn port-btn-secondary" onClick={() => copyToClipboard(JSON.stringify({ ...report, applyProposal: undefined }, null, 2), 'Repair proposal copied')}>
                <Copy size={14} /> Copy proposal
              </button>
              {report.patch && (
                <details>
                  <summary>View complete patch</summary>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all">{report.patch}</pre>
                  <button type="button" className="port-btn port-btn-secondary" onClick={() => copyToClipboard(report.patch, 'Patch copied')}>
                    <Copy size={14} /> Copy patch
                  </button>
                </details>
              )}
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
          {report.applyProposal && (!consumed || applying) && (
            armed ? (
              <div className="rounded border border-port-border p-2 space-y-2">
                <p>Commit the complete patch to {report.applyProposal.repository}/{report.applyProposal.branch} at <span className="font-mono break-all">{report.headSha}</span>?</p>
                <ul className="list-disc pl-4 break-all">{report.applyProposal.paths.map(path => <li key={path}>{path}</li>)}</ul>
                <p>Review the full patch before confirming. This updates the contributor branch and may trigger CI. It does not merge the request.</p>
                <ConfirmButtonPair prompt="" confirmText="Commit verified patch" busy={applying} busyText="Publishing…" onConfirm={apply} onCancel={() => setArmed(false)} />
              </div>
            ) : <button type="button" className="port-btn port-btn-primary" onClick={() => setArmed(true)}>Apply verified patch</button>
          )}
          {applying && consumed && <p role="status">Publishing the verified patch…</p>}
          {report.applyUnavailable && <p className="text-port-text-muted">{report.applyUnavailable}</p>}
          <p>{report.canEdit ? 'Review the proposed edits before applying to the contributor branch.' : 'Share the proposal with the contributor, who can apply it.'} Re-run review and CI before merging.</p>
        </details>
      )}
    </div>
  );
}
