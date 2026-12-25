import { Link } from '../../lib/router/index.js';
import { getNavPageForPath } from '../../../../server/lib/navManifest.js';
import { useCallback, useEffect, useState } from 'react';
import { Download, ExternalLink, RefreshCw, ShieldCheck } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import FormAlert from '../ui/FormAlert';
import { TabPanel } from '../ui/TabPills';
import PromptGuardHfAccessNotice from '../imageGen/PromptGuardHfAccessNotice.jsx';
import { useHfTokenStatus } from '../../hooks/useHfTokenStatus';
import {
  cancelModelAbuseGuardInstall,
  getModelAbuseGuardStatus,
  installModelAbuseGuard,
  scanModelAbuseContent,
} from '../../services/apiLocalLlm.js';
import InstallStageList from './InstallStageList';
import useModelInstall from './useModelInstall';
import UntrustedContentPolicyPanel from './UntrustedContentPolicyPanel.jsx';
import ManagedUntrustedCredentialsCard from './ManagedUntrustedCredentialsCard.jsx';
import GuardCandidateCard from './GuardCandidateCard.jsx';
import { formatCount } from '../../lib/formatters';

const INSTALLING_MESSAGE = 'Installing the dedicated guard…';
const MANUAL_SCAN_MAX_CHARS = 2_000_000;

const FALLBACK_STAGES = [
  { id: 'huggingface-token', label: 'Hugging Face access token', description: 'A read token plus gated-model approval on the Prompt Guard model card.' },
  { id: 'python', label: 'Host Python', description: 'Python 3.11 or newer, with a supported PyTorch wheel for this machine.' },
  { id: 'venv', label: 'Dedicated Prompt Guard runtime', description: 'A private virtualenv that never shares packages with image or video generation.' },
  { id: 'packages', label: 'Classifier packages', description: 'Pinned torch, transformers, safetensors, and huggingface_hub imports.' },
  { id: 'model', label: 'Pinned model snapshot', description: 'The five required Prompt Guard files from the pinned revision.' },
];

function stagesFromStatus(status) {
  return Array.isArray(status?.stages) && status.stages.length ? status.stages : FALLBACK_STAGES.map((stage) => {
    if (stage.id === 'packages') return { ...stage, ready: status?.runtimeReady === true };
    if (stage.id === 'model') return { ...stage, ready: status?.modelCached === true };
    if (stage.id === 'venv') return { ...stage, ready: status?.venvReady === true };
    if (stage.id === 'python') return { ...stage, ready: status?.pythonAvailable === true };
    return { ...stage, ready: false };
  });
}

export default function ModelAbuseGuardPanel() {
  const [guardStatus, setGuardStatus] = useState(null);
  // The actor presets the policy panel last stored; null until it saves, so the credentials card keeps its own read.
  const [savedPresetIds, setSavedPresetIds] = useState(null);
  const [scanText, setScanText] = useState('');
  const [scanResult, setScanResult] = useState(null);
  const [scanError, setScanError] = useState('');
  const [scanning, setScanning] = useState(false);
  const [statusError, setStatusError] = useState(false);
  const { present: tokenPresent, source: tokenSource, error: tokenError, refresh: refreshToken } = useHfTokenStatus();

  const loadGuardStatus = useCallback(() => (
    getModelAbuseGuardStatus({ silent: true })
      .then((res) => {
        if (res) { setGuardStatus(res); setStatusError(false); }
        return res;
      })
      .catch(() => { setStatusError(true); return null; })
  ), []);

  useEffect(() => { loadGuardStatus(); }, [loadGuardStatus]);

  const { installing, installingStage, progressMsg, installError, install, cancel } = useModelInstall({
    scope: 'security-guard',
    installRequest: installModelAbuseGuard,
    cancelRequest: cancelModelAbuseGuardInstall,
    reloadStatus: loadGuardStatus,
    installingMessage: INSTALLING_MESSAGE,
    successMessage: 'Model-abuse guard installed and ready',
    cancelFailureMessage: 'Could not cancel the model-abuse guard installation',
  });

  const scanContent = async (event) => {
    event.preventDefault();
    if (scanning || !scanText.trim() || scanText.length > MANUAL_SCAN_MAX_CHARS) return;
    setScanning(true);
    setScanResult(null);
    setScanError('');
    try {
      setScanResult(await scanModelAbuseContent(scanText, { silent: true }));
    } catch (error) {
      setScanError(error.message || 'Scan failed.');
    } finally {
      setScanning(false);
    }
  };

  const stages = stagesFromStatus(guardStatus).map((stage) => {
    if (stage.id !== 'huggingface-token' || tokenPresent === null) return stage;
    return { ...stage, ready: tokenPresent === true };
  });
  const overallReady = guardStatus?.ready === true;
  const contributionBlocked = guardStatus?.contributionAssessment?.ready === false;
  const incomplete = guardStatus?.setupState === 'incomplete' || (!overallReady && (guardStatus?.modelCached || guardStatus?.venvReady));

  return (
    <TabPanel
      prefix="llm-management-panel"
      tabId="abuse"
      isolate={false}
      aria-labelledby="model-abuse-guard-heading"
      data-testid="model-abuse-guard-card"
      className="max-w-6xl bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-5"
    >
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="flex items-start gap-2">
          <ShieldCheck size={18} className="text-port-accent mt-0.5" aria-hidden="true" />
          <div>
            <h2 id="model-abuse-guard-heading" className="text-lg font-semibold text-port-text">Model-abuse guard</h2>
            <p className="text-xs text-port-accent mt-0.5">Required by default · local classifier</p>
          </div>
        </div>
        {contributionBlocked && overallReady ? (
          <span className="text-xs px-2 py-1 rounded border border-port-warning/40 text-port-warning">Not ready</span>
        ) : overallReady ? (
          <span className="text-xs px-2 py-1 rounded border border-port-success/40 text-port-success">Ready</span>
        ) : guardStatus ? (
          <span className="text-xs px-2 py-1 rounded border border-port-warning/40 text-port-warning">{incomplete ? 'Setup incomplete' : 'Not installed'}</span>
        ) : statusError ? (
          <span role="status" className="text-xs text-port-warning">Status unavailable</span>
        ) : (
          <span className="text-xs text-port-text-muted">Checking status…</span>
        )}
      </div>
      <p className="text-sm text-port-text max-w-2xl leading-relaxed">
        Screens external issues, pull requests, and messages before analysis. Runs locally on CPU; no GPU required.
        Required screening blocks analysis when it fails or cannot finish.
      </p>
      {guardStatus?.contributionAssessment?.ready === false && (
        <p role="status" className="text-xs text-port-warning max-w-2xl">
          GitHub pull request and issue assessment is not ready ({guardStatus.contributionAssessment.code}), so the pending-merge coordinator cannot merge.{guardStatus.contributionAssessment.code === 'untrusted-content-model-required' ? ' Pick a provider and model in Content safety policies below.' : ''}
        </p>
      )}
      <details className="text-sm rounded-lg border border-port-border p-3">
        <summary className="cursor-pointer text-port-accent">How screening works and its limits</summary>
        <div className="mt-3 space-y-2 text-xs leading-relaxed text-port-text-muted max-w-2xl">
          <p>Deterministic checks and a local classifier screen content before isolated, tool-free analysis and server-validated actions. A passing scan does not grant trust, prove attachments safe, or authorize private-record access. Classifiers can miss attacks and flag legitimate security examples.</p>
          <p>This installer uses the pinned Llama Prompt Guard 2 86M model for multilingual detection, scanning overlapping 512-token windows. Screening needs no chat model or cloud account. Status refreshes make no model calls.</p>
          <p>Private message analysis also needs a local API provider. Install a text model in <Link className="text-port-accent hover:underline" to="/models/llms?source=recommended">{getNavPageForPath('/models/llms')?.label || 'Model Library'}</Link>, then choose its provider below.</p>
        </div>
      </details>
      <div className="space-y-3">
        <details open={(guardStatus && !overallReady) || tokenPresent === false || Boolean(tokenError)}>
          <summary className="cursor-pointer text-sm font-semibold text-port-text pointer-coarse:min-h-11 pointer-coarse:content-center">
            Installation {guardStatus && <span className="ml-2 text-xs font-normal text-port-text-muted">{stages.filter(stage => stage.ready).length} of {stages.length} checks ready</span>}
          </summary>
          <div className="mt-3 space-y-3">
            <details open={!overallReady || tokenPresent !== true} className="text-sm">
              <summary className="cursor-pointer text-port-accent mb-2">Hugging Face access &amp; token</summary>
              <PromptGuardHfAccessNotice
                tokenPresent={tokenPresent}
                tokenSource={tokenSource}
                tokenError={tokenError}
                onRetry={refreshToken}
                model={guardStatus}
                onSaved={() => { refreshToken(); loadGuardStatus(); }}
              />
            </details>
            {guardStatus && <InstallStageList
              stages={stages}
              installing={installing}
              installingStage={installingStage}
              progressMsg={progressMsg}
              testIdPrefix="abuse-guard-stage"
              gridClass="grid-cols-1 sm:grid-cols-2 lg:grid-cols-3"
              ariaLabel="Abuse guard setup stages"
            />}
            <div className="flex items-center gap-2 flex-wrap text-[11px] text-port-text-muted">
              <span>{guardStatus?.name || 'Llama Prompt Guard 2 86M'}</span>
              <span>·</span>
              <span>86M · offline · no tools</span>
              <a
                href={guardStatus?.sourceUrl || 'https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M'}
                target="_blank"
                rel="noopener noreferrer"
                className="text-port-accent hover:underline inline-flex items-center gap-1"
              >
                Model card <ExternalLink size={11} />
              </a>
            </div>
            {guardStatus?.expectedPackages && <details className="text-xs text-port-text-muted break-words"><summary>Expected classifier packages</summary><p>{guardStatus.expectedPackages.join(', ')}</p></details>}
          </div>
        </details>
        {statusError && <p role="alert" className="text-xs text-port-warning">Could not read the guard status.{guardStatus ? ' This page shows the last reading.' : ''}</p>}
        <div className="flex items-center gap-2 flex-wrap">
          <button type="button" onClick={loadGuardStatus} disabled={installing} className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs border border-port-border text-port-text hover:border-port-accent rounded flex items-center gap-1 disabled:opacity-50">
            <RefreshCw size={12} /> Refresh status
          </button>
          {overallReady ? (
            <span className="text-xs text-port-success">Installed from the pinned model revision.</span>
          ) : installing ? (
            <>
              <span className="flex items-center gap-1.5 text-xs text-port-text"><BrailleSpinner /> {INSTALLING_MESSAGE}</span>
              <button
                type="button"
                onClick={cancel}
                className="px-2.5 py-1 pointer-coarse:min-h-11 text-xs bg-port-border hover:bg-port-border/70 text-port-text rounded"
              >
                Cancel
              </button>
            </>
          ) : guardStatus && (
            <button
              type="button"
              onClick={install}
              disabled={tokenPresent !== true || guardStatus.pythonAvailable !== true}
              className="port-studio-btn port-btn-tint px-2.5 py-1 pointer-coarse:min-h-11 text-xs rounded disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
            >
              <Download size={12} /> {incomplete ? 'Repair model-abuse guard' : 'Install model-abuse guard'}
            </button>
          )}
          {installing && progressMsg && !installingStage && (
            <span className="text-[11px] text-port-text-muted">{progressMsg}</span>
          )}
        </div>
        {(installError || guardStatus?.lastInstallFailure) && (
          <div role="alert" className="text-xs text-port-warning space-y-1 break-words">
            {installError && <p>{installError}</p>}
            {guardStatus?.lastInstallFailure && <p>{guardStatus.lastInstallFailure.stage}: {guardStatus.lastInstallFailure.code}{Number.isInteger(guardStatus.lastInstallFailure.exitCode) ? ` (exit ${guardStatus.lastInstallFailure.exitCode})` : ''}. {guardStatus.lastInstallFailure.message} {guardStatus.lastInstallFailure.action}</p>}
          </div>
        )}
        {guardStatus?.runtimeIssue && <p className="text-xs text-port-warning">{guardStatus.runtimeIssue.message} {guardStatus.runtimeIssue.action}</p>}
        {incomplete && <p role="status" className="text-xs text-port-warning">A partial or failed installation blocks screening, including sources with an optional classifier. Repair the setup before retrying those tasks.</p>}
        {guardStatus && !overallReady && <p className="text-xs text-port-text-muted">Install downloads Python packages and model weights. Accept the model terms and add a read token first.</p>}
      </div>
      <form onSubmit={scanContent} className="space-y-2 border border-port-border rounded-lg p-3">
        <h3 className="text-sm font-semibold text-port-text">Check content</h3>
        <p className="text-xs text-port-text-muted">Paste any text to run the local abuse scan on demand. A pass does not establish trust; this does not run the separate GitHub contribution assessment.</p>
        <label htmlFor="abuse-guard-content" className="block text-xs text-port-text">Text to check</label>
        <textarea id="abuse-guard-content" value={scanText} disabled={scanning}
          aria-invalid={Boolean(scanError || scanText.length > MANUAL_SCAN_MAX_CHARS) || undefined}
          aria-describedby={scanError ? 'abuse-guard-content-error' : undefined}
          onChange={(event) => { setScanText(event.target.value); setScanResult(null); setScanError(''); }}
          rows={5} className="w-full rounded border border-port-border bg-port-bg p-2 text-sm text-port-text" />
        <p className="text-xs text-port-text-muted">{formatCount(scanText.length)} / {formatCount(MANUAL_SCAN_MAX_CHARS)} characters{scanText.length > MANUAL_SCAN_MAX_CHARS ? ' — shorten the text before checking.' : ''}</p>
        <button type="submit" disabled={scanning || !scanText.trim() || scanText.length > MANUAL_SCAN_MAX_CHARS} className="px-3 py-2 pointer-coarse:min-h-11 text-xs border border-port-border rounded text-port-accent disabled:opacity-50">
          {scanning ? 'Checking…' : 'Check content'}
        </button>
        <FormAlert id="abuse-guard-content-error" as="p" className="text-xs text-port-warning">{scanError}</FormAlert>
        {scanResult && <div role="status" className="text-xs space-y-1">
          <p className={scanResult.safe ? 'text-port-success' : 'text-port-warning'}>{scanResult.safe ? 'No abuse detected' : 'Content flagged by the abuse guard'}</p>
          {(scanResult.findings || []).map((finding, index) => <p key={`${finding.category}-${index}`} className="text-port-text-muted">{finding.reason}</p>)}
        </div>}
      </form>
      <GuardCandidateCard />
      <UntrustedContentPolicyPanel onActorPresetsSaved={setSavedPresetIds} />
      <ManagedUntrustedCredentialsCard savedPresetIds={savedPresetIds} />
    </TabPanel>
  );
}
