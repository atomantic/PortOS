import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import { Link } from '../../lib/router/index.js';
import { Gauge, ExternalLink, Download } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import MtplxCheckpoints from './MtplxCheckpoints.jsx';
import Pm2ServerCard, { PM2_CARD_BTN_CLASS } from './Pm2ServerCard.jsx';

/**
 * MTPLX launcher — a PM2 process (`portos-mtplx`) PortOS starts, stops, logs,
 * and can persist across a reboot.
 *
 * Weights are managed here too, in `MtplxCheckpoints` below: search, download,
 * remove. A download is never implicit — it moves tens of gigabytes and only
 * runs from a button that says so — but it IS in the app, because sending the
 * user to a terminal for the one step in the middle of a managed lifecycle is a
 * dead end (PRD NR-9). See `docs/features/local-llm-runtimes.md`.
 */

export default function MtplxServerCard({
  status,
  visible = true,
  loading,
  busy,
  actionInProgress,
  onRefresh,
  onSaveLaunch,
  onStart,
  onStop,
  onInstall,
  onUninstall,
  onSearchModels,
  onPullModel,
  onCancelPull,
  cancellingPull,
  onRemoveModel,
  download,
}) {
  const cached = status?.cachedModels || [];
  // Rows carry size/verification for the manage-checkpoints list; older status
  // payloads (a peer or a tab open across an upgrade) carry only the ids.
  const cachedRows = status?.cachedModelRows || cached.map((repo) => ({ repo }));
  // The Homebrew `mtplx` is a wrapper that downloads its real Python runtime on
  // first run, so "on PATH" and "can serve" are two different facts. Older
  // status payloads (a peer, or a tab left open across an upgrade) carry no
  // `runtimeReady` at all — treat those as ready, which is what the card did
  // before this field existed.
  const runtimeMissing = Boolean(status?.installed) && status?.runtimeReady === false;
  const tuningFlags = status?.tuningFlags || [];

  return (
    <Pm2ServerCard
      runtimeId="mtplx"
      runtimeName="MTPLX"
      icon={Gauge}
      title="MTPLX (native multi-token prediction)"
      headerAction={(
        <Link to="/ai" className="text-xs text-port-accent hover:underline flex items-center gap-1">
          MTPLX presets in {PROVIDERS_PAGE_BREADCRUMB} <ExternalLink size={11} />
        </Link>
      )}
      description={(
        <>
          MTPLX runs Qwen and Inkling checkpoints with native multi-token-prediction decoding on Apple Silicon and serves them over an OpenAI-compatible loopback API. PortOS manages it as a PM2 process, exactly like <code className="text-gray-300">llama-server</code> — start it here, then pick an <strong className="text-white">MTPLX</strong> preset in {PROVIDERS_PAGE_BREADCRUMB}. Search for and download MTP checkpoints below — PortOS never fetches weights on its own, but every download, removal, and launch happens here.
        </>
      )}
      banner={status?.runtimeOutdated && (
        <div className="bg-port-accent/10 border border-port-accent/30 rounded-lg p-3 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-gray-300">
            {status.runtimeManaged === false
              ? <>The <code className="text-gray-200">mtplx</code> on your PATH is <code className="text-gray-200">{status.runtimeVersion}</code>, older than the <code className="text-gray-200">{status.lockedVersion}</code> this PortOS version ships, so newer checkpoints may not load. Installing PortOS's own runtime takes precedence and leaves your install untouched.</>
              : <>MTPLX <code className="text-gray-200">{status.runtimeVersion}</code> is installed; this PortOS version ships <code className="text-gray-200">{status.lockedVersion}</code>.</>}
            {status.running && ' Restart MTPLX afterwards to use it.'}
          </p>
          <button onClick={onInstall} disabled={busy} className={`port-btn port-btn-tint ${PM2_CARD_BTN_CLASS} shrink-0`}>
            {actionInProgress === 'runtime-install-mtplx' ? <BrailleSpinner /> : <Download size={13} />}
            {status.runtimeManaged === false ? "Install PortOS's MTPLX runtime" : 'Update MTPLX runtime'}
          </button>
        </div>
      )}
      status={status}
      loading={loading}
      busy={busy}
      actionInProgress={actionInProgress}
      defaultPort={8000}
      notInstalledTitle={<><code>mtplx</code> was not detected on system PATH.</>}
      notInstalledDescription={<>Install MTPLX creates a PortOS-private, hash-verified Python runtime under <code>data/tools/mtplx</code>. It does not change Homebrew or your system Python.</>}
      runningDetails={tuningFlags.length > 0 && (
        /*
          A measured assessment relaunches this daemon with tuning flags
          and leaves them on. Every later request through the `mtplx`
          provider runs under them, so a card that showed only the model
          would report a server as plain "running" while it is serving
          with, say, MTP decoding switched off.
        */
        <p><span className="text-gray-500">Tuning:</span> <code className="text-port-warning">{tuningFlags.join(' ')}</code></p>
      )}
      preStoppedState={runtimeMissing && (
        <div className="bg-port-warning/10 border border-port-warning/30 rounded-lg p-3 text-xs text-port-warning flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="font-semibold">Installed — runtime not yet downloaded.</p>
            <p className="text-gray-300">
              The Homebrew wrapper on PATH would fetch MTPLX itself (several hundred megabytes of
              Python and MLX) with an unpinned bootstrap the first time it runs. Downloading here
              instead installs PortOS's own private, hash-verified runtime, which takes precedence
              over the wrapper. It streams into the install progress and takes a few minutes.
            </p>
          </div>
          <button onClick={onInstall} disabled={busy} className={`port-btn port-btn-tint ${PM2_CARD_BTN_CLASS} shrink-0`}>
            {actionInProgress === 'runtime-install-mtplx' ? <BrailleSpinner /> : <Download size={13} />}
            Download MTPLX runtime
          </button>
        </div>
      )}
      emptyCacheMessage="MTPLX's model cache is empty, so its server exits before it binds a port. Download a checkpoint below — the first request that needs MTPLX will start it on one."
      autoCheckpointLabel="Auto — first verified checkpoint in the cache"
      portHelp="Must match the endpoint your MTPLX provider points at."
      formatCacheError={(err) => `Couldn't read MTPLX's model cache (${err}) — an on-demand start will fall through to MTPLX's own default checkpoint.`}
      launchNote="MTPLX starts on demand when a request needs it. You can also start it now with the cached checkpoint; its idle window (set under Local Runtime Servers) stops it again to release the checkpoint. Neither path downloads weights without an explicit download."
      emptyCacheSaveTitle="Download an MTP checkpoint below first — a start never fetches weights"
      onRefresh={onRefresh}
      onSaveLaunch={onSaveLaunch}
      onStart={onStart}
      onStop={onStop}
      onInstall={onInstall}
      onUninstall={onUninstall}
    >
      {status?.installed && status?.supported !== false && !runtimeMissing && (
        <MtplxCheckpoints
          visible={visible}
          cached={cachedRows}
          cacheError={status?.cacheError || null}
          download={download}
          busy={busy}
          actionInProgress={actionInProgress}
          onSearch={onSearchModels}
          onPull={onPullModel}
          onCancelPull={onCancelPull}
          cancellingPull={cancellingPull}
          onRemove={onRemoveModel}
        />
      )}
    </Pm2ServerCard>
  );
}
