import ProgressBar from '../ui/ProgressBar.jsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from '../../lib/router/index.js';
import { AlertTriangle, ExternalLink, X } from '../icons';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import { TabPanel } from '../ui/TabPills';
import { JobStage } from '../ui/JobProgress.jsx';
import BrailleSpinner from '../BrailleSpinner';
import { localLlmTargetKey } from '../../lib/localLlmTargetKey';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import useDownloadPreflightConfirm from '../../hooks/useDownloadPreflightConfirm';
import useLocalLlmStatus from '../../hooks/useLocalLlmStatus';
import {
  installLocalLlmModel,
  cancelLocalLlmInstall,
  deleteLocalLlmModel,
  upgradeLocalLlmBackend,
  previewLocalLlmDownload,
} from '../../services/apiLocalLlm.js';
import { installAudioModel } from '../../services/apiMusic.js';
import { localLlmBackendLabel as labelFor } from '../../lib/localLlmBackends.js';
import CatalogBrowser from './library/CatalogBrowser';
import LibraryHeader from './library/LibraryHeader';
import ExternalVoiceModels from './library/ExternalVoiceModels';
import LocalLlmInstalledModels from './LocalLlmInstalledModels.jsx';
import DownloadPreflightConfirm from '../models/DownloadPreflightConfirm.jsx';
import { ModelScanProvider } from '../models/ModelScanContext.jsx';

const btnClass = 'flex items-center gap-1.5 px-2 py-1 text-xs font-medium rounded transition-colors disabled:opacity-50';

const SOURCES = ['installed', 'recommended', 'huggingface'];

// Find, install, compare and remove the model weights available to Ollama and
// LM Studio. `?source=` picks the list: what is installed, what PortOS
// recommends, or a Hugging Face search. The catalog is only queried while one
// of the last two is on screen.
export default function LocalLlmLibraryView() {
  const navigate = useNavigate();
  // id of the installed model awaiting a delete confirmation (two-step inline
  // confirm — deleting weights is an irreversible multi-GB rm -rf / DELETE).
  const { isConfirming: isConfirmingDelete, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [compareTargets, setCompareTargets] = useState([]);
  const { confirm: downloadConfirm, request: requestWeightDownload, cancel: cancelDownloadConfirm, confirmRun: runDownloadConfirm } = useDownloadPreflightConfirm();
  // Refresh the currently visible catalog after an action or a terminal socket
  // frame. The ref keeps the status hook stable while the query changes.
  const reloadCatalogRef = useRef(null);
  const reloadCatalog = useCallback(() => reloadCatalogRef.current?.(), []);
  const {
    status, statusError, loading: statusLoading, loadStatus, selected, setSelected, runAction, installBackend: installRuntimeBackend,
    actionInProgress, busy, progressMsg, setProgressMsg,
  } = useLocalLlmStatus({ onReload: reloadCatalog, inlineErrors: true });

  const selectedData = status?.[selected];
  const installedModels = selectedData?.models || [];
  // A stopped backend or a failed read means "unknown", never "none".
  const installedCount = selectedData?.available && !selectedData.modelsError ? installedModels.length : null;

  // Without a `source` in the URL the page opens on the installed models, or on the
  // recommendations when this backend has none. That choice is made once per backend, so the
  // first install or the last delete does not swap the list under the reader.
  const [searchParams, setSearchParams] = useSearchParams();
  const [landing, setLanding] = useState({});
  const nothingInstalled = selectedData && (installedCount === 0 || !selectedData.installed);
  const landingSource = landing[selected] || (nothingInstalled ? 'recommended' : 'installed');
  useEffect(() => {
    if (selectedData) setLanding((previous) => (previous[selected] ? previous : { ...previous, [selected]: landingSource }));
  }, [landingSource, selected, selectedData]);
  const source = SOURCES.includes(searchParams.get('source')) ? searchParams.get('source') : landingSource;
  const setSource = (next) => setSearchParams((previous) => {
    const params = new URLSearchParams(previous);
    params.set('source', next);
    return params;
  });

  // Active auto-upgrade flow (Ollama outdated → 412 on pull). Stays set while we
  // download / install / relaunch so the warning banner can show live status.
  // `{ modelId, phase: 'upgrading' | 'failed', error? }`.
  const [upgradeFlow, setUpgradeFlow] = useState(null);

  // The download this tab started, for the progress banner. Audio installs
  // share the action-key prefix but are not cancelable here, so they are not set.
  const [startedDownload, setStartedDownload] = useState(null);

  const startInstall = useCallback(function startInstall(modelId, { force = false, afterUpgrade = false } = {}) {
    const download = { backend: selected, modelId };
    setStartedDownload(download);

    function upgradeOllamaAndRetry() {
      setUpgradeFlow({ modelId, force, phase: 'upgrading' });
      runAction(
        'upgrade-ollama',
        () => upgradeLocalLlmBackend('ollama', { silent: true }),
        null,
        { onError: (error) => setUpgradeFlow({ modelId, phase: 'failed', error: error.message }) },
      ).then((result) => {
        if (result?.started) setUpgradeFlow({ modelId, force, phase: 'upgrading', jobId: result.jobId });
      });
    }

    // LM Studio's REST fallback queues a pending download. OLLAMA_OUTDATED
    // opens the upgrade banner, so this layer owns install notification.
    return runAction(
      `install-${modelId}`,
      async () => {
        const result = await installLocalLlmModel(selected, modelId, { silent: true, force });
        if (result?.canceled) toast.info(`${modelId} download canceled`);
        else if (result?.pending) toast.success(`${modelId} download started`);
        else toast.success(`${modelId} ${force ? 'redownloaded' : 'installed'}`);
        return result;
      },
      null,
      {
        onError: (err) => {
          if (err?.code === 'OLLAMA_OUTDATED' && selected === 'ollama') {
            // Don't wait for a click — just upgrade. The user already said "install
            // this model"; needing a newer Ollama to do it is an implementation
            // detail, not a separate decision.
            if (afterUpgrade) setUpgradeFlow({ modelId, phase: 'failed', error: err.message });
            else upgradeOllamaAndRetry();
          } else if (err?.code === 'SHARDED_GGUF') {
            // Ollama can't pull a multi-part GGUF (#5245). The catalog disables
            // Install for known-sharded quants, but a pull-by-name still lands here —
            // explain the fix rather than echoing Ollama's raw 400.
            toast.error('Ollama can’t install sharded (multi-part) GGUFs. Pick a smaller single-file quant, or install this build on LM Studio.');
          } else {
            // Any other failure: restore the default toast we suppressed.
            toast.error(err?.message || 'Install failed');
          }
        },
        clearConfirm: false
      }
    ).finally(() => setStartedDownload((cur) => (cur === download ? null : cur)));
  }, [runAction, selected]);

  const lastUpgrade = status?.ollama?.lastJob;
  useEffect(() => {
    if (!upgradeFlow?.jobId || upgradeFlow.jobId !== lastUpgrade?.id || upgradeFlow.phase !== 'upgrading') return;
    const terminal = lastUpgrade.lines.at(-1);
    if (terminal?.event === 'error') {
      setUpgradeFlow({ modelId: upgradeFlow.modelId, phase: 'failed', error: terminal.message });
    } else if (terminal?.event === 'complete') {
      setUpgradeFlow(null);
      if (selected === 'ollama') startInstall(upgradeFlow.modelId, { force: upgradeFlow.force, afterUpgrade: true });
    }
  }, [lastUpgrade, selected, startInstall, upgradeFlow]);

  const install = useCallback((modelId, opts = {}) => requestWeightDownload({
    title: opts.force ? 'Redownload local model' : 'Install local model',
    preview: () => previewLocalLlmDownload({ kind: 'install', backend: selected, modelId }, { silent: true }),
    run: () => startInstall(modelId, opts),
  }), [requestWeightDownload, selected, startInstall]);
  // Audio/music models don't run on Ollama/LM Studio — they install into the
  // shared audio-model registry (server/services/audioModels.js) via the Music
  // studio's streaming HF-download endpoint, so the Music studio picks them up.
  // The download streams SSE frames; surface progress in the same banner as the
  // socket-driven install progress; the promise owns terminal errors.
  const installAudio = useCallback((model) => {
    return runAction(
      `install-${model.id}`,
      async () => {
        await installAudioModel(
          { engine: model.engine, repo: model.repository, name: model.name },
          (ev) => {
            if (ev?.type === 'stage') setProgressMsg(ev.stage || '');
            else if (ev?.type === 'progress') setProgressMsg(`${ev.file || 'downloading'} — ${Math.round((ev.progress || 0) * 100)}%`);
          },
        );
      },
      `${model.name} installed — available in the Music studio`,
      { onError: (err) => toast.error(err?.message || 'Install failed'), clearConfirm: false },
    ).finally(() => setProgressMsg(''));
  }, [runAction, setProgressMsg]);
  const remove = (modelId) => runAction(`delete-${modelId}`, async () => {
    const result = await deleteLocalLlmModel(selected, modelId);
    if (result.cleanupWarning) toast.warning(result.cleanupWarning);
    else toast.success(`${modelId} deleted`);
    return result;
  }, null)
    .then((result) => {
      // Drop the just-deleted model from any pending comparison (runAction
      // resolves undefined on failure, so only prune on a real success) — else
      // openCompare ships a dead modelId the playground would error on.
      if (!result) return;
      const key = localLlmTargetKey({ backend: selected, modelId });
      setCompareTargets((prev) => prev.filter((t) => localLlmTargetKey(t) !== key));
    });
  const toggleCompareTarget = (backend, modelId) => {
    const key = localLlmTargetKey({ backend, modelId });
    setCompareTargets((prev) => {
      if (prev.some((t) => localLlmTargetKey(t) === key)) {
        return prev.filter((t) => localLlmTargetKey(t) !== key);
      }
      if (prev.length >= 6) {
        toast.error('Compare up to 6 models at once');
        return prev;
      }
      return [...prev, { backend, modelId }];
    });
  };
  const openCompare = () => {
    const params = new URLSearchParams();
    params.set('targets', JSON.stringify(compareTargets));
    params.set('mode', 'compare');
    navigate(`/local-llm/playground?${params.toString()}`);
  };

  // Downloads in flight: the one this tab started (its action key) plus any the
  // server reports, so a download survives a reload with its Cancel button.
  const [cancelling, setCancelling] = useState(() => new Set());
  const downloads = useMemo(() => {
    const rows = new Map();
    for (const install of status?.installs || []) rows.set(`${install.backend}:${install.modelId}`, install);
    if (startedDownload) {
      const key = `${startedDownload.backend}:${startedDownload.modelId}`;
      if (!rows.has(key)) rows.set(key, startedDownload);
    }
    return [...rows.values()];
  }, [status?.installs, startedDownload]);
  const cancelDownload = ({ backend, modelId }) => {
    const key = `${backend}:${modelId}`;
    setCancelling((prev) => new Set(prev).add(key));
    // Not through runAction: that would replace the install's own action key.
    cancelLocalLlmInstall(backend, modelId)
      .catch(() => {})
      .finally(() => setCancelling((prev) => { const next = new Set(prev); next.delete(key); return next; }));
  };

  return (
    <ModelScanProvider>
    <TabPanel prefix="llm-management-panel" tabId="library" isolate={false} aria-labelledby="llm-library-heading" className="space-y-4">
      {downloads.length > 0 && (
        <div className="space-y-2" aria-label="Model downloads">
          {downloads.map((download) => {
            const key = `${download.backend}:${download.modelId}`;
            const detail = progressMsg && progressMsg.includes(download.modelId) ? progressMsg : null;
            const percent = Number(/(\d{1,3})%\s*$/.exec(detail || '')?.[1]);
            return (
              <div key={key} className="bg-port-card border border-port-accent/40 rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="min-w-0 flex-1 text-sm text-white flex items-center gap-2">
                    <span aria-hidden="true"><BrailleSpinner /></span>
                    <span role="status" className="break-all">Downloading {download.modelId} on {labelFor(download.backend)}</span>
                  </div>
                  {download.cancelable !== false && <button
                    type="button"
                    onClick={() => cancelDownload(download)}
                    disabled={cancelling.has(key)}
                    className={`${btnClass} min-h-[44px] bg-port-error/20 hover:bg-port-error/30 text-port-error`}
                    title="Stop this download and delete what it had downloaded so far"
                  >
                    {cancelling.has(key) ? <BrailleSpinner /> : <X size={12} />}
                    Cancel
                  </button>}
                </div>
                {Number.isFinite(percent) && (
                  <ProgressBar percent={percent} label={`${download.modelId} download progress`} valueText={`${percent}%`} track="border" />
                )}
                {detail && <p className="text-xs text-gray-400 break-all"><JobStage icon={null} label={detail} /></p>}
              </div>
            );
          })}
        </div>
      )}
      {upgradeFlow && (
        <div key={upgradeFlow.phase} className="bg-port-warning/10 border-2 border-port-warning/60 rounded-lg p-4 space-y-2" role={upgradeFlow.phase === 'failed' ? 'alert' : undefined}>
          <div className="flex items-start gap-3">
            <AlertTriangle size={20} className="text-port-warning mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0 space-y-1">
              <p role={upgradeFlow.phase === 'failed' ? undefined : 'status'} className="text-sm font-semibold text-port-warning">
                {upgradeFlow.phase === 'failed' ? 'Ollama upgrade failed' : 'Upgrading Ollama'}
              </p>
              <p className="text-xs text-gray-300">
                {upgradeFlow.phase === 'upgrading' && `${upgradeFlow.modelId} needs a newer Ollama than the one installed. Downloading the latest Ollama and replacing the installed app — this can take a minute.`}
                {upgradeFlow.phase === 'failed' && (upgradeFlow.error || 'See the server logs for details.')}
              </p>
              {progressMsg && upgradeFlow.phase !== 'failed' && (
                <p className="text-xs text-port-warning/90 flex items-center gap-2 pt-1">
                  <span aria-hidden="true"><BrailleSpinner /></span> <JobStage icon={null} label={progressMsg} />
                </p>
              )}
              {upgradeFlow.phase === 'failed' && (
                <p className="text-xs text-gray-400 pt-1">
                  You can also upgrade manually from <a href="https://ollama.com/download" target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline inline-flex items-center gap-1">ollama.com/download <ExternalLink size={10} /></a>.
                </p>
              )}
            </div>
            {upgradeFlow.phase === 'failed' && (
              <button onClick={() => setUpgradeFlow(null)} className="text-xs text-gray-400 hover:text-white transition-colors" aria-label="Dismiss">
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}
      <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-4">

        <LibraryHeader
          source={source}
          onSourceChange={setSource}
          installedCount={installedCount}
          selected={selected}
          setSelected={setSelected}
          selectedData={selectedData}
          actionInProgress={actionInProgress}
          busy={busy}
          installRuntimeBackend={installRuntimeBackend}
          runAction={runAction}
        />

        {source === 'installed' ? (
          <>
            {(statusError || selectedData?.modelsError) && (
              <ListLoadError
                what={`installed ${labelFor(selected)} models`}
                error={statusError || { message: selectedData.modelsError }}
                onRetry={loadStatus}
                retrying={statusLoading}
              />
            )}
            {statusLoading && !selectedData && <BrailleSpinner text="Loading installed models" />}
            {!statusError && selectedData && !selectedData.modelsError && installedCount == null && (
              <p className="text-sm text-port-text-muted">
                {selectedData.disabled
                  ? <>{labelFor(selected)} is turned off, so PortOS does not list its models. <Link to="/models/llms-runtimes" className="text-port-accent hover:underline">Open Runtimes</Link></>
                  : selectedData.installed
                    ? <>PortOS can list these models once {labelFor(selected)} is running. <Link to="/models/status" className="text-port-accent hover:underline">Status</Link> shows what is on the disk.</>
                    : `${labelFor(selected)} has no models on this machine.`}
              </p>
            )}
            {(installedModels.length > 0 || (installedCount === 0 && !statusError)) && <LocalLlmInstalledModels
              actionInProgress={actionInProgress}
              backend={selected}
              busy={busy}
              cancelDelete={cancelDelete}
              compareTargets={compareTargets}
              confirmDelete={confirmDelete}
              install={install}
              isConfirmingDelete={isConfirmingDelete}
              models={installedModels}
              onCompare={openCompare}
              onToggleCompare={toggleCompareTarget}
              remove={remove}
              requestDelete={requestDelete}
            />}
          </>
        ) : (
          <>
            <CatalogBrowser
              selected={selected}
              catalogSource={source}
              actionInProgress={actionInProgress}
              busy={busy}
              install={install}
              installAudio={installAudio}
              reloadCatalogRef={reloadCatalogRef}
            />
            <ExternalVoiceModels />
          </>
        )}
      </div>
      <DownloadPreflightConfirm
        open={Boolean(downloadConfirm)}
        title={downloadConfirm?.title}
        loading={Boolean(downloadConfirm?.loading)}
        error={downloadConfirm?.error}
        assessment={downloadConfirm?.assessment}
        confirmLabel="Start download"
        onCancel={cancelDownloadConfirm}
        onConfirm={runDownloadConfirm}
      />
    </TabPanel>
    </ModelScanProvider>
  );
}
