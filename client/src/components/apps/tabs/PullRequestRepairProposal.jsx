import { useState } from 'react';
import { Bot, Copy } from '../../icons';
import { applyAppPullRequestRepair, proposeAppPullRequestRepair, startAppPullRequestResolution, getAppPullRequestResolution } from '../../../services/apiApps.js';
import { useAutoRefetch } from '../../../hooks/useAutoRefetch.js';
import { copyToClipboard } from '../../../lib/clipboard.js';
import RunActionButton from './RunActionButton';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import toast from '../../ui/Toast';

export default function PullRequestRepairProposal({ appId, pullRequest, providerSettings, repositoryScope, onApplied }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState(null);
  const [armed, setArmed] = useState(false);
  const [applying, setApplying] = useState(false);
  const [consumed, setConsumed] = useState(false);
  const [localResolution, setLocalResolution] = useState(null);
  const [starting, setStarting] = useState(false);
  const resolution = localResolution ?? pullRequest.repairResolution;
  // External forge work has no callback. Poll only the locally persisted
  // workflow receipt (not the forge or a model), and pause hidden tabs.
  useAutoRefetch(async () => {
    const result = await getAppPullRequestResolution(appId, pullRequest.number);
    if (!result) return;
    setLocalResolution(result);
    if (result.status === 'merged' || result.status === 'closed') onApplied?.();
  }, 5000, { enabled: Boolean(resolution?.active), immediate: false, pollOnly: true });
  const resolve = async () => {
    setStarting(true);
    setError('');
    const result = await startAppPullRequestResolution(appId, pullRequest.number, {
      ...providerSettings, expectedHeadSha: pullRequest.headSha,
      ...(repositoryScope === 'origin' ? { expectedPullRequestUrl: pullRequest.url } : {}),
    }).catch(err => { setError(err?.message || 'Could not queue screened resolution.'); return null; });
    setStarting(false);
    if (result) setLocalResolution(result);
  };

  const propose = async () => {
    setBusy(true);
    setError('');
    setReport(null);
    setArmed(false);
    setConsumed(false);
    const result = await proposeAppPullRequestRepair(appId, pullRequest.number, {
      ...providerSettings,
      expectedHeadSha: pullRequest.headSha,
      ...(repositoryScope === 'origin' ? { expectedPullRequestUrl: pullRequest.url } : {}),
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
      ...(repositoryScope === 'origin' ? { expectedPullRequestUrl: pullRequest.url } : {}),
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
      {pullRequest.repairProposalEligible && <RunActionButton
        onClick={resolve}
        busy={starting || resolution?.active}
        busyLabel={starting ? 'Queueing screened resolve…' : 'Resolving…'}
        disabled={starting || resolution?.active || busy || applying}
        icon={Bot}
        title="Authorize scoped screened repair, fresh untrusted review and required hosted CI before merge"
        className="port-btn port-btn-primary text-xs"
      >Resolve with agent</RunActionButton>}
      {resolution && <p role="status" className="text-xs text-port-text-muted break-words">{resolution.message} {resolution.attempts > 0 && `(Attempt ${resolution.attempts})`}</p>}
      {resolution?.disposition === 'possible-supersession' && resolution.evidence && <details className="text-xs text-port-text-muted break-all">
        <summary>Possible supersession evidence (manual review required)</summary>
        <p>Base: {resolution.evidence.baseSha}</p><p>Head: {resolution.evidence.headSha}</p>
        <ul className="list-disc pl-4">{resolution.evidence.paths.map(path => <li key={path}>{path}</li>)}</ul>
      </details>}
      {pullRequest.repairProposalEligible && <RunActionButton
        onClick={propose}
        busy={busy}
        busyLabel="Preparing repair proposal…"
        disabled={busy || applying || starting || resolution?.active}
        icon={Bot}
        title="Diagnose blockers and propose exact edits without executing contributor code or merging"
        className="port-btn port-btn-secondary text-xs"
      >
        Preview repair proposal
      </RunActionButton>}
      <p className="text-xs text-port-text-muted">Resolve authorizes scoped repairs on a verified branch and fresh screened review with required hosted CI. Preview is read-only until separately confirmed. No contributor code runs on this machine.</p>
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
          ) : <p>No complete patch was verified.</p>}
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
