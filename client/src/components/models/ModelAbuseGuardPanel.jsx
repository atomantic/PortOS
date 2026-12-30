import { useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { getNavPageForPath } from '../../../../server/lib/navManifest.js';
import { CheckCircle2, ChevronDown, Download, ExternalLink, GitPullRequest, RefreshCw, ScanText, ShieldCheck } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import FormAlert from '../ui/FormAlert';
import Pill from '../ui/Pill';
import { TabPanel } from '../ui/TabPills';
import PromptGuardHfAccessNotice from '../imageGen/PromptGuardHfAccessNotice.jsx';
import { useHfTokenStatus } from '../../hooks/useHfTokenStatus';
import { useSocketResource } from '../../hooks/useSocketResource';
import useSwapFocus from '../../hooks/useSwapFocus';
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
import { UNTRUSTED_CONTENT_SOURCE_LABELS } from '../../lib/untrustedContentSources';

const INSTALLING_MESSAGE = 'Installing Prompt Guard…';
const MANUAL_SCAN_MAX_CHARS = 2_000_000;
const STATUS_EVENTS = ['providers:changed'];
const readStatus = async ({ signal }) => {
  const status = await getModelAbuseGuardStatus({ silent: true, signal });
  if (typeof status?.ready !== 'boolean') throw new Error('Missing guard status');
  return status;
};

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

function AssessmentBlocker({ assessment }) {
  const blocked = ['github-pr', 'github-issue'].filter(source => assessment.sources?.[source]?.ready === false);
  const needsModel = assessment.code === 'untrusted-content-model-required';
  return (
    <div role="status" className="space-y-1 text-sm text-port-warning">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>Automatic merges paused. {needsModel ? 'Pick a provider and model.' : 'Check GitHub assessment settings.'}</span>
        {blocked.map(source => (
          <Link key={source} to={`?source=${source}#abuse-policy-source`} className="text-port-accent underline pointer-coarse:py-3">
            Edit {UNTRUSTED_CONTENT_SOURCE_LABELS[source]}
          </Link>
        ))}
        {needsModel && !blocked.length && <Link to="?source=defaults#abuse-policy-source" className="text-port-accent underline">Edit shared defaults</Link>}
      </div>
      {assessment.code && (
        <details className="text-xs text-port-text-muted">
          <summary className="cursor-pointer pointer-coarse:py-2">Technical details</summary>
          <p className="mt-1 font-mono">{assessment.code}</p>
        </details>
      )}
    </div>
  );
}

function GuardStatus({ guardStatus, statusError, loadGuardStatus, scanField }) {
  const [setupOpen, setSetupOpen] = useState(false);
  const { present: tokenPresent, source: tokenSource, error: tokenError, refresh: refreshToken } = useHfTokenStatus();
  const { installing, installingStage, progressMsg, installError, install, cancel } = useModelInstall({
    scope: 'security-guard',
    installRequest: installModelAbuseGuard,
    cancelRequest: cancelModelAbuseGuardInstall,
    reloadStatus: loadGuardStatus,
    installingMessage: INSTALLING_MESSAGE,
    successMessage: 'Model-abuse guard installed and ready',
    cancelFailureMessage: 'Could not cancel the model-abuse guard installation',
  });
  const swapRef = useSwapFocus(installing);
  const stages = stagesFromStatus(guardStatus).map((stage) => {
    if (stage.id !== 'huggingface-token' || tokenPresent === null) return stage;
    return { ...stage, ready: tokenPresent === true };
  });
  const ready = guardStatus?.ready === true;
  const assessment = guardStatus?.contributionAssessment;
  const incomplete = guardStatus?.setupState === 'incomplete' || (!ready && (guardStatus?.modelCached || guardStatus?.venvReady));
  const failure = guardStatus?.lastInstallFailure;
  const modelUrl = guardStatus?.sourceUrl || 'https://huggingface.co/meta-llama/Llama-Prompt-Guard-2-86M';
  const refresh = () => { refreshToken(); loadGuardStatus(); };
  // Runtime repair reuses the pinned files. Only a new download needs gated access.
  const cached = guardStatus?.modelCached === true;
  const needsAccess = !cached && (tokenPresent !== true || Boolean(tokenError));
  const installAccessReason = !needsAccess ? null
    : tokenError ? 'Could not verify Hugging Face token status. Retry below before installing.'
    : tokenPresent === null ? 'Checking Hugging Face token status before enabling installation.'
    : 'Save a Hugging Face read token below before installing.';
  const showAccess = Boolean(tokenError || (guardStatus && !ready && needsAccess));
  const canInstall = !needsAccess && guardStatus?.pythonAvailable === true && !statusError;

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-port-border bg-port-card p-3 @xl/guard:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="grid min-w-0 grow gap-3 @xl/guard:grid-cols-2" aria-live="polite">
          <div className="flex items-center gap-3">
            <ShieldCheck size={21} className="shrink-0 text-port-accent" aria-hidden="true" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="model-abuse-guard-heading" className="text-sm font-semibold">Local screening</h2>
                {installing ? <Pill tone="accent">Installing…</Pill>
                  : ready ? <Pill tone="success" icon={CheckCircle2}>Ready</Pill>
                  : guardStatus ? <Pill tone="warning">{incomplete ? 'Setup incomplete' : 'Not installed'}</Pill>
                  : <span className="text-xs text-port-text-muted">{statusError ? 'Status unavailable' : 'Checking status…'}</span>}
              </div>
              <p className="mt-1 text-xs text-port-text-muted">{guardStatus?.name || 'Llama Prompt Guard 2 86M'} · CPU</p>
            </div>
          </div>
          <div className="flex items-center gap-3 @xl/guard:border-l @xl/guard:border-port-border @xl/guard:pl-4">
            <GitPullRequest size={21} className="shrink-0 text-port-accent" aria-hidden="true" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold">GitHub assessment</h3>
                {assessment?.ready === true ? <Pill tone="success" icon={CheckCircle2}>Ready</Pill>
                  : assessment?.ready === false ? <Pill tone="warning">Not ready</Pill>
                  : <span className="text-xs text-port-text-muted">{guardStatus || statusError ? 'Unknown' : 'Checking…'}</span>}
              </div>
              <p className="mt-1 text-xs text-port-text-muted">Model for pull requests and issues</p>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {guardStatus && (
            <button type="button" className="port-btn port-btn-secondary whitespace-normal min-h-11 text-xs px-2 @xl/guard:px-3" aria-controls="guard-setup" aria-expanded={setupOpen}
              onClick={() => setSetupOpen(open => !open)}>
              Setup {formatCount(stages.filter(stage => stage.ready).length)}/{formatCount(stages.length)}<span className="hidden @xl/guard:inline"> checks</span>
              <ChevronDown size={14} aria-hidden="true" className={setupOpen ? 'rotate-180' : ''} />
            </button>
          )}
          <button type="button" className="port-btn port-btn-tint whitespace-normal min-h-11 text-xs px-2 @min-[44rem]/guard:hidden" onClick={() => scanField.current?.focus()}>
            <ScanText size={14} aria-hidden="true" /> Scan text
          </button>
          <button type="button" onClick={refresh} disabled={installing} aria-label="Refresh status" title="Refresh status"
            className="port-btn port-btn-secondary size-11 p-0">
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      {statusError && <p role="alert" className="text-sm text-port-warning">Could not read the guard status.{guardStatus ? ' Showing the last reading.' : ''}</p>}
      {assessment?.ready === false && <AssessmentBlocker assessment={assessment} />}
      {guardStatus && !ready && !installing && (
        <div className="space-y-2">
          {incomplete && <p role="status" className="text-sm text-port-warning">A partial or failed installation blocks screening, even for optional sources.</p>}
          {guardStatus.pythonAvailable !== true && <p className="text-sm text-port-warning">
            <a href="https://www.python.org/downloads/" target="_blank" rel="noopener noreferrer" className="underline">Install Python 3.11 or newer</a> and refresh status.
          </p>}
          <div className="flex items-center gap-3 flex-wrap">
            <button ref={swapRef} type="button" onClick={install} disabled={!canInstall} aria-describedby="guard-install-note"
              className="port-btn port-btn-tint whitespace-normal">
              <Download size={15} aria-hidden="true" /> {incomplete ? 'Repair' : 'Install'} Prompt Guard
            </button>
            <p id="guard-install-note" className="text-xs text-port-text-muted">
              {cached ? 'Reuses cached weights. May download Python packages.' : 'Downloads Python packages and model weights.'}
              {installAccessReason && <> {installAccessReason}</>}
              {!cached && !needsAccess && <> <a href={modelUrl} target="_blank" rel="noopener noreferrer" className="text-port-accent underline">Accept model terms</a> first.</>}
            </p>
          </div>
        </div>
      )}
      {installing && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <BrailleSpinner /> {INSTALLING_MESSAGE}
          <button type="button" ref={swapRef} onClick={cancel} className="port-btn port-btn-secondary">Cancel</button>
          {progressMsg && !installingStage && progressMsg !== INSTALLING_MESSAGE && <span>{progressMsg}</span>}
        </div>
      )}
      {(installError || failure) && (
        <div role="alert" className="text-sm text-port-warning space-y-1">
          {installError && <p>{installError}</p>}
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
      {guardStatus?.runtimeIssue && <p className="text-sm text-port-warning">{guardStatus.runtimeIssue.message} {guardStatus.runtimeIssue.action}</p>}
      <div id="guard-setup" hidden={!setupOpen && !showAccess && !installing} className="space-y-3">
        <details open={showAccess} hidden={!showAccess && !setupOpen} className="text-sm">
          <summary className="cursor-pointer text-port-accent pointer-coarse:py-3 mb-2">Hugging Face access &amp; token</summary>
          <PromptGuardHfAccessNotice tokenPresent={tokenPresent} tokenSource={tokenSource} tokenError={tokenError}
            onRetry={refreshToken} model={guardStatus} onSaved={refresh} />
        </details>
        {guardStatus && (setupOpen || installing) && <InstallStageList
          stages={stages}
          installing={installing}
          installingStage={installingStage}
          progressMsg={progressMsg}
          testIdPrefix="abuse-guard-stage"
          gridClass="grid-cols-1 @xl/guard:grid-cols-2 @4xl/guard:grid-cols-3"
          ariaLabel="Abuse guard setup stages"
        />}
        {setupOpen && <div className="flex flex-wrap gap-3 text-xs text-port-text-muted">
          <span>Required by default · local classifier</span>
          <a href={modelUrl} target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline inline-flex items-center gap-1">
            Model card <ExternalLink size={12} />
          </a>
          {guardStatus?.expectedPackages && <details><summary className="cursor-pointer">Expected classifier packages</summary><p>{guardStatus.expectedPackages.join(', ')}</p></details>}
        </div>}
      </div>
    </section>
  );
}

function ContentCheck({ scanField }) {
  const [scanText, setScanText] = useState('');
  const [scanResult, setScanResult] = useState(null);
  const [scanError, setScanError] = useState('');
  const [scanning, setScanning] = useState(false);
  const tooLong = scanText.length > MANUAL_SCAN_MAX_CHARS;
  const canScan = !scanning && !tooLong && Boolean(scanText.trim());
  const scanContent = async (event) => {
    event.preventDefault();
    if (!canScan) return;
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

  return (
    <form onSubmit={scanContent} className="flex min-w-0 flex-col gap-3 rounded-xl border border-port-border bg-port-card p-3 @xl/guard:p-4">
      <h3 className="flex min-h-9 items-center gap-2 text-base font-semibold">
        <ScanText size={18} className="text-port-accent" aria-hidden="true" /> Check content
      </h3>
      <p className="text-xs text-port-text-muted" id="guard-scan-note">Local scan only. A pass doesn’t establish trust.</p>
      <label htmlFor="abuse-guard-content" className="sr-only">Text to check</label>
      <textarea ref={scanField} id="abuse-guard-content" value={scanText} disabled={scanning} placeholder="Paste text to check…"
        aria-invalid={Boolean(scanError || tooLong) || undefined}
        aria-describedby={scanError ? 'abuse-guard-content-error' : 'guard-scan-note guard-scan-count'}
        onChange={(event) => { setScanText(event.target.value); setScanResult(null); setScanError(''); }}
        rows={4} className="w-full grow @min-[44rem]/guard:min-h-44 rounded-lg border border-port-border bg-port-bg p-3 text-sm pointer-coarse:text-base" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p id="guard-scan-count" className={`text-xs tabular-nums ${tooLong ? 'text-port-warning' : 'text-port-text-muted'}`}>
          {formatCount(scanText.length)} / {formatCount(MANUAL_SCAN_MAX_CHARS)}{tooLong ? ' — shorten the text before checking.' : ''}
        </p>
        <button type="submit" disabled={!canScan} className="port-btn port-btn-tint whitespace-normal">
          {scanning ? 'Checking…' : 'Check content'}
        </button>
      </div>
      <FormAlert id="abuse-guard-content-error" as="p" className="text-sm text-port-warning">{scanError}</FormAlert>
      {scanResult && <div role="status" className="text-sm space-y-1">
        <p className={scanResult.safe ? 'text-port-success' : 'text-port-warning'}>{scanResult.safe ? 'No abuse detected' : 'Content flagged by the abuse guard'}</p>
        {(scanResult.findings || []).map((finding, index) => <p key={`${finding.category}-${index}`} className="text-port-text-muted">{finding.reason}</p>)}
      </div>}
      <details className="border-t border-port-border pt-3 text-xs text-port-text-muted">
        <summary className="cursor-pointer text-port-accent pointer-coarse:min-h-11 pointer-coarse:content-center">How screening works and its limits</summary>
        <div className="mt-2 space-y-2 leading-relaxed">
          <p>This scan is separate from GitHub assessment. Rules and a local classifier screen external text before tool-free analysis. Required checks block analysis if they fail or can’t finish.</p>
          <p>Prompt Guard scans overlapping 512-token windows on CPU. It can miss attacks or flag legitimate examples. A pass never authorizes actions or access to private records, or proves attachments safe.</p>
          <p>For private messages, install a local text model in <Link className="text-port-accent underline" to="/models/llms?source=recommended">{getNavPageForPath('/models/llms')?.label || 'Model Library'}</Link> and choose its API provider.</p>
        </div>
      </details>
    </form>
  );
}

export default function ModelAbuseGuardPanel() {
  const { data: guardStatus, error: statusError, refetch } = useSocketResource(readStatus, { events: STATUS_EVENTS });
  const [savedPresetIds, setSavedPresetIds] = useState(null);
  const scanField = useRef(null);

  return (
    <TabPanel
      prefix="llm-management-panel"
      tabId="abuse"
      isolate={false}
      aria-labelledby="model-abuse-guard-heading"
      data-testid="model-abuse-guard-card"
      className="@container/guard max-w-6xl min-w-0 space-y-3 text-port-text [overflow-wrap:anywhere]"
    >
      <GuardStatus guardStatus={guardStatus} statusError={statusError} loadGuardStatus={refetch} scanField={scanField} />
      <div className="grid min-w-0 gap-3 has-[details[open]]:items-start @min-[44rem]/guard:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <UntrustedContentPolicyPanel onActorPresetsSaved={setSavedPresetIds} onSaved={refetch} />
        <ContentCheck scanField={scanField} />
      </div>
      <div className="divide-y divide-port-border rounded-xl border border-port-border bg-port-card px-3 @xl/guard:px-4">
        <GuardCandidateCard />
        <ManagedUntrustedCredentialsCard savedPresetIds={savedPresetIds} />
      </div>
    </TabPanel>
  );
}
