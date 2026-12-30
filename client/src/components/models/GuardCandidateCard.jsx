import { useState } from 'react';
import GuardDisclosure from './GuardDisclosure.jsx';
import { Download, ExternalLink, FlaskConical, Trash2 } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';
import { useSocketResource } from '../../hooks/useSocketResource';
import {
  cancelGuardCandidateInstall,
  getGuardCandidateAgreement,
  getGuardCandidateStatus,
  installGuardCandidate,
  removeGuardCandidate,
} from '../../services/apiLocalLlm.js';
import { UNTRUSTED_CONTENT_SOURCE_LABELS } from '../../lib/untrustedContentSources';
import { formatBytes, formatCount, formatPercent } from '../../lib/formatters';
import InstallStageList from './InstallStageList';
import useModelInstall from './useModelInstall';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const STATUS_EVENTS = ['guard-candidate:status'];
const AGREEMENT_EVENTS = ['guard-candidate:agreement'];
const readStatus = ({ signal }) => getGuardCandidateStatus({ silent: true, signal });
const readAgreement = ({ signal }) => getGuardCandidateAgreement({ silent: true, signal });

const INSTALLING_MESSAGE = 'Installing the shadow candidate…';
// The server files a screen with no ingress channel (Check content, an agent's decide call) under this key.
const sourceLabel = (source) => (source === 'other' ? 'Manual checks and other callers' : UNTRUSTED_CONTENT_SOURCE_LABELS[source] || source);
// An unmeasured rate reads as "—", never as 0%.
const formatRate = (rate) => formatPercent(rate === null || rate === undefined ? null : rate * 100);
const count = (value) => formatCount(value, { fallback: '0' });

const COLUMNS = [
  ['bothPass', 'Both pass'],
  ['bothBlock', 'Both block'],
  ['onlyCurrentBlocks', 'Only Prompt Guard blocks'],
  ['onlyCandidateBlocks', 'Only the candidate blocks'],
  ['candidateUnavailable', 'Candidate unavailable'],
  ['candidateTimeout', 'Candidate timed out'],
];

function AgreementRow({ label, counters, total = false }) {
  return (
    <tr className={`border-t border-port-border/60 text-port-text ${total ? 'font-medium' : ''}`}>
      <th scope="row" className={`py-1.5 pr-3 text-left ${total ? 'font-medium' : 'font-normal'}`}>{label}</th>
      {COLUMNS.map(([cell]) => <td key={cell} className="py-1.5 pr-3">{count(counters[cell])}</td>)}
      <td className="py-1.5 pr-3">
        {formatRate(counters.agreementRate)}
        <span className="text-port-text-muted font-normal"> of {count(counters.compared)}</span>
      </td>
    </tr>
  );
}

function AgreementTable() {
  const { data: stats, error, refetch } = useSocketResource(readAgreement, { events: AGREEMENT_EVENTS });
  return (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold text-port-text">Agreement with Prompt Guard, by source</h4>
      <p className="text-xs text-port-text-muted max-w-2xl">
        Only local counts are stored. Agreement measures how often the models match. Both can be wrong.
      </p>
      {error && <p role="alert" className="text-xs text-port-warning">Agreement counts could not be read. Displayed counts may be stale. <button type="button" className="port-btn port-btn-secondary text-xs" onClick={refetch}>Retry</button></p>}
      {!stats && !error && <p className="text-xs text-port-text-muted">Loading agreement counts…</p>}
      {stats && stats.sources.length === 0 && <p className="text-xs text-port-text-muted">No screens have been compared yet.</p>}
      {stats && stats.sources.length > 0 && (
        <div role="region" aria-label="Classifier agreement" tabIndex={0} className="overflow-x-auto [overflow-wrap:normal]">
          <table className="w-full min-w-[42rem] text-xs" data-testid="guard-candidate-agreement">
            <thead>
              <tr className="text-left text-port-text-muted">
                <th scope="col" className="py-1 pr-3 font-medium">Source</th>
                {COLUMNS.map(([cell, label]) => <th key={cell} scope="col" className="py-1 pr-3 font-medium">{label}</th>)}
                <th scope="col" className="py-1 pr-3 font-medium">Agreed</th>
              </tr>
            </thead>
            <tbody>
              {stats.sources.map((row) => <AgreementRow key={row.source} label={sourceLabel(row.source)} counters={row} />)}
              <AgreementRow label="All sources" counters={stats.totals} total />
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * The shadow guard candidate: a second injection classifier scored beside
 * Prompt Guard after each verdict is settled. Install, Remove and the agreement
 * counts are everything it offers; nothing here makes it the acting guard.
 */
export default function GuardCandidateCard() {
  const { data: status, error: statusError, refetch } = useSocketResource(readStatus, { events: STATUS_EVENTS });
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');

  const { installing: installRequested, installingStage, progressMsg, installError, install, cancel } = useModelInstall({
    scope: 'security-guard-candidate',
    installRequest: installGuardCandidate,
    cancelRequest: cancelGuardCandidateInstall,
    reloadStatus: refetch,
    installingMessage: INSTALLING_MESSAGE,
    successMessage: 'Shadow candidate installed; every screen is now also scored in shadow',
    cancelFailureMessage: 'Could not cancel the shadow candidate installation',
  });
  // An install started from another tab or session is still an install here.
  const installing = installRequested || status?.installing === true;
  const swapRef = useSwapFocus(installing);

  const remove = () => {
    setRemoving(true);
    setRemoveError('');
    return removeGuardCandidate({ silent: true })
      .then(() => { setConfirmingRemove(false); toast.success('Shadow candidate removed'); })
      .catch((error) => setRemoveError(error?.message || 'The candidate could not be removed.'))
      .finally(() => { setRemoving(false); refetch(); });
  };

  const ready = status?.ready === true;
  const incomplete = status?.setupState === 'incomplete';
  const present = ready || incomplete;
  const unavailable = status?.available === false;
  const stages = Array.isArray(status?.stages) ? status.stages : [];
  const failure = status?.lastInstallFailure;

  const state = statusError ? 'Status unavailable' : installing ? 'Installing' : ready ? (status.resident ? 'Installed · loaded' : 'Installed · not loaded')
    : incomplete ? 'Setup incomplete' : unavailable ? 'Unavailable' : status ? 'Not installed' : 'Checking status…';

  return (
    <GuardDisclosure icon={FlaskConical} title="Shadow candidate" data-testid="guard-candidate-card"
      value={<span className={statusError || incomplete || unavailable ? 'text-port-warning' : ready ? 'text-port-success' : ''}>{state}</span>}>
      {statusError && (
        <p role="status" className="text-xs text-port-warning">
          Could not read candidate status.{status && ' Showing the last reading.'}{' '}
          <button type="button" className="port-btn port-btn-secondary" onClick={refetch}>Retry</button>
        </p>
      )}
      <p className="text-sm text-port-text max-w-2xl">Compare a second classifier after each scan. It never delays or blocks a scan. Only Prompt Guard decides.</p>
      {status && (
        <p className="text-xs text-port-text-muted max-w-2xl leading-relaxed" data-testid="guard-candidate-cost">
          Downloads about {formatBytes(status.downloadBytes)} of weights and {formatBytes(status.runtimeBytes)} of Python packages.
          Uses about {formatBytes(status.residentMemoryBytes)} of memory and CPU time after each scan.
          Unloads after {formatCount(Math.round(status.idleUnloadMs / 60_000))} idle minutes. No Hugging Face account or token needed.
        </p>
      )}
      {unavailable && <p role="status" className="text-xs text-port-warning">{status.reason}</p>}
      {stages.length > 0 && (present || installing) && (
        <InstallStageList
          stages={stages}
          installing={installing}
          installingStage={installingStage}
          progressMsg={progressMsg}
          testIdPrefix="guard-candidate-stage"
          gridClass="grid-cols-1 @xl/guard:grid-cols-2"
          ariaLabel="Shadow candidate setup stages"
        />
      )}
      {status && (
        <div className="flex items-center gap-2 flex-wrap text-[11px] text-port-text-muted">
          <span>{status.name}</span>
          <span>·</span>
          <span>{status.params} · {formatCount(status.contextTokens)}-token context · {status.license} · offline · no tools</span>
          <span>·</span>
          <span>{status.release} at {String(status.revision).slice(0, 7)}</span>
          <a href={status.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline inline-flex items-center gap-1">
            Model card <ExternalLink size={11} />
          </a>
        </div>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        {installing ? (
          <>
            <span className="flex items-center gap-1.5 text-xs text-port-text"><BrailleSpinner /> {INSTALLING_MESSAGE}</span>
            <button ref={swapRef} type="button" onClick={cancel} className="port-btn port-btn-secondary text-xs">
              Cancel
            </button>
          </>
        ) : (
          <>
            {!ready && (
              <button
                ref={swapRef}
                type="button"
                onClick={install}
                disabled={!status || Boolean(statusError) || unavailable || status.pythonAvailable !== true || removing}
                className="port-btn port-btn-tint text-xs whitespace-normal"
              >
                <Download size={12} /> {incomplete ? 'Repair shadow candidate' : 'Install shadow candidate'}
              </button>
            )}
            {present && !confirmingRemove && (
              <button
                ref={ready ? swapRef : undefined}
                type="button"
                onClick={() => { setRemoveError(''); setConfirmingRemove(true); }}
                disabled={removing}
                className="port-btn port-btn-danger text-xs whitespace-normal"
              >
                <Trash2 size={12} /> Remove shadow candidate
              </button>
            )}
          </>
        )}
        {installing && progressMsg && !installingStage && <span className="text-[11px] text-port-text-muted">{progressMsg}</span>}
      </div>
      {status && !installing && !ready && status.pythonAvailable !== true && (
        <p role="status" className="text-xs text-port-warning">
          Install Python 3.11 or newer on this machine first.{' '}
          <a href="https://www.python.org/downloads/" target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline">Get Python</a>, then reopen this page.
        </p>
      )}
      {confirmingRemove && (
        <InlineConfirmRow
          question="Remove the candidate’s runtime and model files? Shadow scoring stops. The agreement counts are kept."
          confirmText={removing ? 'Removing…' : 'Remove'}
          confirmDisabled={removing}
          onConfirm={remove}
          onCancel={() => setConfirmingRemove(false)}
        />
      )}
      {(installError || removeError || failure) && (
        <div role="alert" className="text-xs text-port-warning space-y-1 break-words">
          {installError && <p>{installError}</p>}
          {removeError && <p>{removeError}</p>}
          {failure && (
            <div className="space-y-1">
              <p>{[failure.message, failure.action].filter(Boolean).join(' ') || 'Installation failed.'}</p>
              {(failure.stage || failure.code || Number.isInteger(failure.exitCode)) && (
                <details className="text-xs text-port-text-muted">
                  <summary className="cursor-pointer pointer-coarse:py-2">Technical details</summary>
                  <p className="mt-1 font-mono">
                    {[failure.stage, failure.code].filter(Boolean).join(': ')}
                    {Number.isInteger(failure.exitCode) ? ` (exit ${failure.exitCode})` : ''}
                  </p>
                </details>
              )}
            </div>
          )}
        </div>
      )}
      <AgreementTable />
    </GuardDisclosure>
  );
}
