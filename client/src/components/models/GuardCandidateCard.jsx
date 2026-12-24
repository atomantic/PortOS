import { useState } from 'react';
import { Download, ExternalLink, Trash2 } from '../icons';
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
    <tr className={`border-t border-port-border/60 ${total ? 'text-white font-medium' : 'text-gray-300'}`}>
      <th scope="row" className={`py-1.5 pr-3 text-left ${total ? 'font-medium' : 'font-normal text-white'}`}>{label}</th>
      {COLUMNS.map(([cell]) => <td key={cell} className="py-1.5 pr-3">{count(counters[cell])}</td>)}
      <td className="py-1.5 pr-3">
        {formatRate(counters.agreementRate)}
        <span className="text-gray-500 font-normal"> of {count(counters.compared)}</span>
      </td>
    </tr>
  );
}

function AgreementTable() {
  const { data: stats, error } = useSocketResource(readAgreement, { events: AGREEMENT_EVENTS });
  return (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold text-white">Agreement with Prompt Guard, by source</h4>
      <p className="text-xs text-gray-400 max-w-2xl">
        One count per screen that Prompt Guard’s classifier decided. Counts only: no text, score or fingerprint is stored, and the counts never leave this machine.
        Agreement measures consistency with Prompt Guard, not correctness.
      </p>
      {error && <p role="alert" className="text-xs text-port-warning">Agreement counts could not be read; any displayed counts may be stale.</p>}
      {!stats && !error && <p className="text-xs text-gray-400">Loading agreement counts…</p>}
      {stats && stats.sources.length === 0 && <p className="text-xs text-gray-400">No screens have been compared yet.</p>}
      {stats && stats.sources.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs" data-testid="guard-candidate-agreement">
            <thead>
              <tr className="text-left text-gray-400">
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

  return (
    <section aria-labelledby="guard-candidate-heading" data-testid="guard-candidate-card" className="space-y-3 border border-port-border rounded-lg p-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 id="guard-candidate-heading" className="text-sm font-semibold text-white">Shadow candidate</h3>
          <p className="text-xs text-port-accent mt-0.5">Optional · measured, never acting</p>
        </div>
        {ready ? (
          <span className="text-xs px-2 py-1 rounded border border-port-success/40 text-port-success">{status.resident ? 'Installed · loaded' : 'Installed · not loaded'}</span>
        ) : status ? (
          <span className="text-xs px-2 py-1 rounded border border-port-border text-gray-300">{installing ? 'Installing' : incomplete ? 'Setup incomplete' : 'Not installed'}</span>
        ) : statusError ? (
          <span role="status" className="text-xs text-port-warning">Status unavailable</span>
        ) : (
          <span className="text-xs text-gray-500">Checking status…</span>
        )}
      </div>
      <p className="text-xs text-gray-300 max-w-2xl leading-relaxed">
        A second injection classifier that reads longer windows than Prompt Guard. When installed, it scores each screen again after Prompt Guard has
        decided, and PortOS counts where the two agree. Its result is never returned, never delays a screen and never blocks anything: Prompt Guard
        stays the acting guard, and no setting changes that.
      </p>
      {status && (
        <p className="text-xs text-gray-400 max-w-2xl leading-relaxed" data-testid="guard-candidate-cost">
          Installing downloads about {formatBytes(status.downloadBytes)} of model weights and about {formatBytes(status.runtimeBytes)} of Python
          packages into a runtime of its own. While loaded it holds about {formatBytes(status.residentMemoryBytes)} of memory and takes CPU time after
          each screen; it unloads after {formatCount(Math.round(status.idleUnloadMs / 60_000))} minutes without one. No Hugging Face account or token is needed.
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
          gridClass="grid-cols-1 sm:grid-cols-2"
          ariaLabel="Shadow candidate setup stages"
        />
      )}
      {status && (
        <div className="flex items-center gap-2 flex-wrap text-[11px] text-gray-500">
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
            <span className="flex items-center gap-1.5 text-xs text-gray-300"><BrailleSpinner /> {INSTALLING_MESSAGE}</span>
            <button ref={swapRef} type="button" onClick={cancel} className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs bg-port-border hover:bg-port-border/70 text-gray-300 rounded">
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
                disabled={!status || unavailable || status.pythonAvailable !== true || removing}
                className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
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
                className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs border border-port-border hover:border-port-error/60 text-gray-300 rounded disabled:opacity-50 flex items-center gap-1"
              >
                <Trash2 size={12} /> Remove shadow candidate
              </button>
            )}
          </>
        )}
        {installing && progressMsg && !installingStage && <span className="text-[11px] text-gray-500">{progressMsg}</span>}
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
          {failure && <p>{failure.stage}: {failure.code}{Number.isInteger(failure.exitCode) ? ` (exit ${failure.exitCode})` : ''}. {failure.message} {failure.action}</p>}
        </div>
      )}
      <AgreementTable />
    </section>
  );
}
