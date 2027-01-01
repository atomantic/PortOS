import { useState } from 'react';
import { Bot, Copy } from '../../icons';
import { applyAppPullRequestRepair, proposeAppPullRequestRepair, startAppPullRequestResolution, getAppPullRequestResolution } from '../../../services/apiApps.js';
import { useAutoRefetch } from '../../../hooks/useAutoRefetch.js';
import { copyToClipboard } from '../../../lib/clipboard.js';
import ForgeScopeFix, { forgeScopeFailureFrom } from '../ForgeScopeFix';
import RunActionButton from './RunActionButton';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import toast from '../../ui/Toast';

function fenceFor(content, lang = '') {
  const text = String(content ?? '');
  const matches = text.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map(match => match.length)) : 0;
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const suffix = text.endsWith('\n') ? '' : '\n';
  return `${fence}${lang}\n${text}${suffix}${fence}`;
}

function formatRepairProposalMarkdown(report) {
  const sections = [
    `### Repair proposal (\`${report.headSha.slice(0, 12)}\`)`,
    `Commit: \`${report.headSha}\``,
  ];
  if (report.diagnosis) {
    sections.push(`#### Diagnosis\n\n${report.diagnosis.trim()}`);
  }
  if (report.patch) {
    sections.push(`#### Patch\n\n${fenceFor(report.patch, 'diff')}`);
  } else if (report.edits?.length) {
    const editBlocks = report.edits.map(edit => [
      `##### \`${edit.path}\``,
      'Replace:',
      fenceFor(edit.before),
      'With:',
      fenceFor(edit.after),
    ].join('\n\n'));
    sections.push(`#### Proposed edits\n\n${editBlocks.join('\n\n')}`);
  }
  if (report.verification) {
    sections.push(`#### Verification\n\n${report.verification.trim()}`);
  }
  return sections.join('\n\n');
}

export default function PullRequestRepairProposal({ appId, pullRequest, providerSettings, repositoryScope, onApplied }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState(null);
  const [armed, setArmed] = useState(false);
  // Explicit outcome for the current one-shot applyProposal:
  // 'idle' | 'applying' | 'applied' | 'failed'. The server deletes proposalId
  // before awaiting forge writes, so a consumed proposal is never replayed.
  const [applyOutcome, setApplyOutcome] = useState('idle');
  const [scopeFailure, setScopeFailure] = useState(null);
  const [localResolution, setLocalResolution] = useState(null);
  const [starting, setStarting] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const resolution = localResolution ?? pullRequest.repairResolution;
  const applying = applyOutcome === 'applying';
  // External forge work has no callback. Poll only the locally persisted
  // workflow receipt (not the forge or a model), and pause hidden tabs.
  // Keep error state enabled (no pollOnly) so failed polls surface inline.
  const { error: pollError, refetch: refetchResolution } = useAutoRefetch(async () => {
    const result = await getAppPullRequestResolution(appId, pullRequest.number);
    if (!result) return null;
    setLocalResolution(result);
    if (result.status === 'merged' || result.status === 'closed') onApplied?.();
    return result;
  }, 5000, { enabled: Boolean(resolution?.active), immediate: false });
  const checkStatus = async () => {
    setCheckingStatus(true);
    try {
      await refetchResolution();
    } finally {
      setCheckingStatus(false);
    }
  };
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
    if (!pullRequest.repairProposalEligible) return;
    setBusy(true);
    setError('');
    setReport(null);
    setArmed(false);
    setApplyOutcome('idle');
    setScopeFailure(null);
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
    if (!proposal || applyOutcome !== 'idle') return;
    setApplyOutcome('applying');
    setError('');
    setScopeFailure(null);
    let caughtError = null;
    const result = await applyAppPullRequestRepair(appId, pullRequest.number, {
      proposalId: proposal.id, digest: proposal.digest, expectedHeadSha: proposal.headSha,
      ...(repositoryScope === 'origin' ? { expectedPullRequestUrl: pullRequest.url } : {}),
    }).catch(err => {
      caughtError = err;
      return null;
    });
    setArmed(false);
    if (caughtError) {
      setApplyOutcome('failed');
      const scopeProblem = forgeScopeFailureFrom(caughtError);
      if (scopeProblem) setScopeFailure(scopeProblem);
      else setError(caughtError?.message || 'Could not verify publication. Refresh the request before trying again.');
      return;
    }
    if (result?.applied) {
      setApplyOutcome('applied');
      toast.success(`Published patch commit ${result.commit.slice(0, 12)}. ${result.pullRequestCurrent ? 'Re-run review and wait for checks.' : 'The request changed; refresh before reviewing.'}`);
      onApplied?.();
      return;
    }
    setApplyOutcome('failed');
    setError(result?.message || result?.error || 'Patch was not applied. The one-time proposal was consumed; refresh the request or preview a fresh proposal.');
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
      {pollError && (
        <div role="alert" className="text-xs text-port-error space-y-1">
          <p className="break-words">Could not check resolution status: {pollError.message || 'Request failed.'}</p>
          <button
            type="button"
            className="port-btn port-btn-secondary text-xs"
            disabled={checkingStatus}
            onClick={checkStatus}
          >
            {checkingStatus ? 'Checking status…' : 'Check status'}
          </button>
        </div>
      )}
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
      {error && <p role="alert" className="text-xs text-port-error break-words">{error}</p>}
      {scopeFailure && (
        <ForgeScopeFix
          appId={appId}
          failure={scopeFailure}
          onDismiss={() => setScopeFailure(null)}
          onRefreshed={() => {
            setScopeFailure(null);
            toast('Token updated — preview a fresh proposal to apply the patch.');
            onApplied?.();
          }}
        />
      )}
      {report && report.headSha === pullRequest.headSha && (
        <details open className="rounded border border-port-border p-2 space-y-2 text-xs text-port-text">
          <summary className="font-semibold">Repair proposal · {report.headSha.slice(0, 12)}</summary>
          <p className="whitespace-pre-wrap break-words">{report.diagnosis}</p>
          {report.edits.length ? (
            <>
              <p>{report.edits.length} replacement{report.edits.length === 1 ? '' : 's'} matched existing text at this commit. These edits have not been applied or tested.</p>
              <button type="button" className="port-btn port-btn-secondary" onClick={() => copyToClipboard(formatRepairProposalMarkdown(report), 'Repair proposal copied')}>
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
          {report.applyProposal && (applyOutcome === 'idle' || applying) && (
            armed ? (
              <div className="rounded border border-port-border p-2 space-y-2">
                <p>Commit the complete patch to {report.applyProposal.repository}/{report.applyProposal.branch} at <span className="font-mono break-all">{report.headSha}</span>?</p>
                <ul className="list-disc pl-4 break-all">{report.applyProposal.paths.map(path => <li key={path}>{path}</li>)}</ul>
                <p>Review the full patch before confirming. This updates the contributor branch and may trigger CI. It does not merge the request.</p>
                <ConfirmButtonPair prompt="" confirmText="Commit verified patch" busy={applying} busyText="Publishing…" onConfirm={apply} onCancel={() => setArmed(false)} />
              </div>
            ) : <button type="button" className="port-btn port-btn-primary" onClick={() => setArmed(true)}>Apply verified patch</button>
          )}
          {applying && <p role="status">Publishing the verified patch…</p>}
          {applyOutcome === 'failed' && (
            <div className="rounded border border-port-border p-2 space-y-2">
              <p className="text-port-text-muted">
                {pullRequest.repairProposalEligible
                  ? 'This one-time proposal was consumed and cannot be replayed. Refresh the request to check whether the patch landed, or preview a fresh proposal.'
                  : 'This one-time proposal was consumed and cannot be replayed. Refresh the request to check whether the patch landed.'}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || starting} onClick={() => onApplied?.()}>
                  Refresh request
                </button>
                {pullRequest.repairProposalEligible && (
                  <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || starting || resolution?.active} onClick={propose}>
                    Preview fresh proposal
                  </button>
                )}
              </div>
            </div>
          )}
          {report.applyUnavailable && <p className="text-port-text-muted">{report.applyUnavailable}</p>}
          <p>{report.canEdit ? 'Review the proposed edits before applying to the contributor branch.' : 'Share the proposal with the contributor, who can apply it.'} Re-run review and CI before merging.</p>
        </details>
      )}
    </div>
  );
}
