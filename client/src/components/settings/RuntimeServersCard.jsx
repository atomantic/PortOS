import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../server/lib/navManifest.js';
import { Link } from '../../lib/router/index.js';
import { Cpu, Box, Play, Square, Download, ArrowUpCircle, Power, PowerOff, RefreshCw, Save, Settings2, ExternalLink, Server, Trash2 } from '../icons';
import useBaselineDraft from '../../hooks/useBaselineDraft.js';
import BrailleSpinner from '../BrailleSpinner';
import ContextWindowSelect from '../ui/ContextWindowSelect.jsx';
import { JobStage } from '../ui/JobProgress.jsx';
import { LocalSplashInfo, LocalSplashOptions } from './SplashSlotsPanel.jsx';
import RuntimeLogDisclosure from './RuntimeLogDisclosure.jsx';
import { PORTS } from '../../../../server/lib/ports.js';
import SplashPresetAction, { SplashLinkedPresets } from './SplashPresetAction.jsx';
import RuntimeInstance, { RuntimeState } from './RuntimeInstance.jsx';
import { formatContextTokens, formatCount } from '../../lib/formatters';
import { SPLASH_CACHE_DISK_GIB_OPTIONS, SPLASH_COMPANION_CONTEXT, SPLASH_COMPANION_MEMORY_GIB, SPLASH_COMPANION_MODEL, SPLASH_CONTEXT, SPLASH_CONTEXT_WINDOWS, SPLASH_MODEL, SPLASH_MODELS, isLocalSplashModelId, splashModelById } from '../../../../server/lib/splashRuntime.js';
import { LOCAL_RUNTIME_LABELS } from '../../../../server/lib/modelPinMembership.js';
import useSingleFlight from '../../hooks/useSingleFlight.js';
import { commitOnEnter } from '../../lib/a11yKeyboard.js';

/**
 * One control surface for every local LLM server PortOS can run.
 *
 * Ollama, LM Studio, llama.cpp (`llama-server`) and MTPLX each used to be
 * managed somewhere different — two of them inline on this tab, one further down
 * behind the speculative-decoding launcher, and MTPLX only from a provider
 * readiness checklist on another page. They all answer the same three questions
 * ("installed?", "running?", "start it / stop it"), so they get one table that
 * asks them the same way.
 *
 * The runtimes are NOT mutually exclusive: any number of them can be installed
 * and running at once. Which one PortOS routes a given run to is a separate
 * decision — the default backend below, or the provider a task names.
 */

const btnClass = 'port-btn min-h-9 pointer-coarse:min-h-11 gap-1.5 px-3 text-xs';
const neutralBtn = `${btnClass} port-btn-secondary`;
const accentBtn = `${btnClass} port-btn-tint`;

/**
 * Rows for the two backends PortOS installs and catalogs models for.
 *
 * `managed` is deliberately absent: PortOS does not own these processes (Ollama
 * runs as a Homebrew/systemd service, LM Studio's server belongs to its app), so
 * "running" is all that can honestly be reported — there is no external-vs-ours
 * distinction to draw.
 */
function backendRow({ id, label, icon, data, onStart, onStop, onInstall, onUpgrade, startupControl }) {
  const state = !data ? 'unknown' : data?.disabled ? 'disabled' : data?.available ? 'running' : data?.installed ? 'stopped' : 'missing';
  // Same update contract as the PM2 rows, so an outdated backend shows on the
  // roster rather than only inside its detail card. Only Ollama reports one.
  const updateAvailable = Boolean(data?.installed && data?.updateAvailable === true);
  return {
    id,
    label,
    icon,
    configure: 'detail',
    startupControl,
    state,
    endpoint: data?.baseUrl || null,
    detail: data?.installed && Number.isFinite(data?.modelCount)
      ? `${formatCount(data.modelCount)} model${data.modelCount === 1 ? '' : 's'} installed`
      : null,
    onInstall: !data?.installed && data?.canAutoInstall ? onInstall : null,
    downloadUrl: !data?.installed && !data?.canAutoInstall ? data?.downloadUrl : null,
    onStart: data?.installed && !data?.available ? onStart : null,
    onStop: data?.available ? onStop : null,
    version: data?.installed ? data?.version || null : null,
    latestVersion: data?.latestVersion || null,
    updateAvailable,
    updateVia: data?.latestVersionSource === 'homebrew' ? 'Homebrew' : null,
    onUpgrade: updateAvailable && data?.canUpgrade && onUpgrade ? onUpgrade : null,
    updateUrl: updateAvailable && !data?.canUpgrade ? data?.downloadUrl || null : null,
  };
}

/**
 * The dedicated Qwen host — the one runtime on this page PortOS runs as a
 * DOCKER container rather than a PM2 process.
 *
 * It belongs here for the same reason as the rest: it is a local model server,
 * it is either up or it is not, and it can be stopped. Leaving it off was a
 * real dead end — enabling it lives on AI Providers → Model host setup, so an
 * operator who later came to the page named "Runtimes" to turn their GPU loose
 * again found every server they were NOT running and no sign of the one they
 * were.
 *
 * `onStart` is deliberately absent: a first start can mean cloning a compose
 * project and downloading ~30 GB, and the decision (and its progress stream)
 * belongs on the setup page that names the payload. Getting OUT does not need
 * that ceremony, so Stop is here.
 */
function fleetHostRow({ status, onStop }) {
  const up = Boolean(status?.listening || status?.runtimeReachable);
  const state = !status ? 'unknown'
    : up ? 'running'
      : status?.enabled ? 'stopped'
      : status?.recommendation?.supported === false ? 'unsupported' : 'missing';
  return {
    id: 'fleet-host',
    label: 'Dedicated Qwen host',
    icon: Server,
    configure: 'detail',
    hostSetup: true,
    state,
    endpoint: status?.endpoint || null,
    detail: !up && status?.recommendation?.supported === false
      ? status.recommendation.title
      : up && !status?.serving
        ? 'Container up, model still loading'
        : up && status?.queue
          ? `${formatCount(status.queue.active)} generating · ${formatCount(status.queue.queued)} queued`
          : null,
    onStop: status?.stoppable ? onStop : null,
  };
}

/**
 * The per-daemon "release the model when nothing is using it" window.
 *
 * The two daemons honour this the same way from the user's side and in two very
 * different ways underneath, which is why the copy is per-row rather than shared:
 * llama.cpp unloads the checkpoint IN PLACE (`--sleep-idle-seconds`) and reloads
 * it on the next request without the process ever going away, while MTPLX — which
 * cannot unload anything but its retrieval models — is stopped outright and
 * started again by the next request that needs it.
 *
 * `0` means never release, which is what every install did before this setting
 * existed and is still the default.
 *
 * Committed on blur/Enter rather than per keystroke: each save is a settings
 * PATCH, and a three-digit window would otherwise write three times.
 */
function IdleWindowField({ id, value, onSave, busy, note }) {
  const minutes = value ?? 0;
  const { draft, setDraft, save } = useBaselineDraft({ minutes });
  const saveOnce = useSingleFlight(save, (_send, value) => value);

  const commit = () => {
    const next = Number(draft.minutes);
    if (!Number.isFinite(next) || next < 0) { setDraft({ minutes }); return; }
    const clamped = { minutes: Math.min(1440, Math.floor(next)) };
    setDraft(clamped);
    // Holds the entry during the save, then shows whatever the server kept.
    if (clamped.minutes !== minutes) saveOnce(async () => { await onSave(clamped.minutes); return clamped; }, clamped.minutes);
  };

  const fieldId = `idle-window-${id}`;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <label htmlFor={fieldId} className="text-xs text-port-text-muted whitespace-nowrap">
        Idle release
      </label>
      <input
        id={fieldId}
        type="number"
        min="0"
        max="1440"
        value={draft.minutes}
        disabled={busy}
        onChange={(e) => setDraft({ minutes: e.target.value })}
        onBlur={commit}
        onKeyDown={commitOnEnter}
        className="w-16 px-1.5 py-1 text-xs bg-port-bg border border-port-border rounded text-port-text disabled:opacity-50"
        title={note}
      />
      <span className="text-xs text-port-text-muted whitespace-nowrap" title={note}>
        min {Number(draft.minutes) === 0 ? '(never)' : ''}
      </span>
    </div>
  );
}

function isRunning(row) {
  return row?.state === 'running' || row?.state === 'external';
}

function ServerRow({ row, busy, actionInProgress, selected, children }) {
  const Icon = row.icon;
  return (
    <div role="group" aria-label={row.label} data-runtime-id={row.id} className={`flex flex-col @min-[48rem]:grid @min-[48rem]:grid-cols-[10rem_minmax(0,1fr)_minmax(12rem,20rem)] gap-2 @min-[48rem]:gap-3 border rounded-lg px-3 py-2 ${selected ? 'border-transparent bg-port-card' : 'border-port-border bg-port-bg'}`}>
      <div className="flex items-center gap-2 min-w-0 @min-[48rem]:w-full @min-[48rem]:shrink-0">
        <Icon size={14} className="text-port-accent shrink-0" />
        <span className="text-sm text-port-text break-words">{row.label}</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
        {row.companion && <span className="text-xs text-port-text-muted">Primary</span>}
        <RuntimeState state={row.state} pid={row.pid} />
        {row.endpoint && (
          <code className="text-xs text-port-text-muted break-all max-w-full">{row.endpoint}</code>
        )}
        {row.model && <span className="text-xs text-port-text-muted break-all">Model: {row.model}</span>}
        {row.version && <span className="text-xs text-port-text-muted">v{row.version}</span>}
        {row.updateAvailable && row.latestVersion && (
          <span
            className="text-xs text-port-warning"
            title={`${row.label} v${row.latestVersion} is available (you have ${row.version ? `v${row.version}` : 'an older version'})`}
          >
            v{row.latestVersion} available
          </span>
        )}
        {row.runAtStartup && (
          <span className="px-1.5 py-0.5 text-xs rounded border border-port-success/40 text-port-success" title="This PM2 process is in the saved list `pm2 resurrect` replays at boot">
            starts at boot
          </span>
        )}
        {row.releaseReason && (
          <span className="text-xs text-port-warning" title={row.releaseReason}>
            {row.releaseReason}
          </span>
        )}
        {row.companion && (
          <span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-port-text-muted">
            Glimmer <RuntimeState state={row.companion.state} />
          </span>
        )}
        {row.slotsError && <span role="status" className="text-xs text-port-warning">Custom instance status unavailable</span>}
        {row.slots?.map(slot => (
          <div key={slot.port} role="group" aria-label={slot.name} className="flex basis-full flex-wrap items-center gap-1.5 min-w-0 text-xs text-port-text-muted">
            <span className="break-words font-medium text-port-text">{slot.name}</span>
            <RuntimeState state={slot.state} />
            {slot.endpoint && <code className="break-all max-w-full">{slot.endpoint}</code>}
            <span className="break-all">Model: {slot.modelLabel || splashModelById(slot.model)?.label || slot.model}</span>
            {slot.localModelAvailable === false && <span className="text-port-warning">Source model missing</span>}
          </div>
        ))}
        {row.detail && <span className="text-xs text-port-text-muted">{row.detail}</span>}
        {row.progress && <JobStage icon={null} className="text-xs text-port-accent" label={row.progress} />}
        {row.error && <span role="alert" className="text-xs text-port-error break-words">{row.error}</span>}
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <ServerActions row={row} busy={busy} actionInProgress={actionInProgress} detail={selected} />
        {children}
      </div>
    </div>
  );
}

/**
 * Every action is invoked as `row.onX()`, never bound straight to `onClick` —
 * React would hand the handler its SyntheticEvent as the first argument, and a
 * handler that takes a launch config (MTPLX's start) would serialize the event
 * into the request body instead of the config.
 */
function ServerActions({ row, busy, actionInProgress, detail, unavailable }) {
  // The launcher owns draft-dependent actions. llama.cpp updates live here.
  const launcher = detail && row.kind === 'pm2';
  return (
    <>
      {!launcher && !unavailable && row.onInstall && (
        <button type="button"
          onClick={() => row.onInstall()}
          disabled={busy}
          className={accentBtn}
          title={`Install ${row.label} on this machine`}
        >
          {actionInProgress === `runtime-install-${row.id}` ? <BrailleSpinner /> : <Download size={12} />}
          Install
        </button>
      )}
      {!unavailable && row.onRepair && (
        <button type="button" onClick={row.onRepair} disabled={busy} className={accentBtn}
          title={`Repair ${row.label} and its model cache`}>
          <Download size={12} />Repair
        </button>
      )}
      {row.downloadUrl && (
        <a
          href={row.downloadUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={`${neutralBtn} no-underline`}
          title={`PortOS can't install ${row.label} on this platform — download it from the vendor`}
        >
          <ExternalLink size={12} />
          Download
        </a>
      )}
      {!launcher && !unavailable && row.onStart && (
        <button type="button"
          onClick={() => row.onStart()}
          disabled={busy}
          className={neutralBtn}
          title={`Start the local ${row.label} server`}
        >
          {actionInProgress === `runtime-start-${row.id}` ? <BrailleSpinner /> : <Play size={12} />}
          Start
        </button>
      )}
      {!detail && row.startBlockedReason && (
        <span className="text-xs text-port-text-muted max-w-xs">{row.startBlockedReason}</span>
      )}
      {!launcher && row.onStop && (
        <button type="button"
          onClick={() => row.onStop()}
          disabled={busy}
          className={neutralBtn}
          title={`Stop the local ${row.label} server`}
        >
          {actionInProgress === `runtime-stop-${row.id}` ? <BrailleSpinner /> : <Square size={12} />}
          Stop
        </button>
      )}
      {!unavailable && row.onUpgrade && (!launcher || row.id === 'llama') && (
        <button type="button"
          onClick={() => row.onUpgrade()}
          disabled={busy}
          className={accentBtn}
          title={`Update ${row.label}${row.latestVersion ? ` to v${row.latestVersion}` : ''}${row.updateVia ? ` through ${row.updateVia}` : ''}`}
        >
          {actionInProgress === `runtime-upgrade-${row.id}` ? <BrailleSpinner /> : <ArrowUpCircle size={12} />}
          {row.latestVersion ? `Update to v${row.latestVersion}` : 'Update'}
        </button>
      )}
      {!launcher && row.onUninstall && (
        <button type="button" onClick={row.onUninstall} disabled={busy} className={`${btnClass} port-btn-danger`}
          title={`Uninstall ${row.label}`}>
          {actionInProgress === `runtime-uninstall-${row.id}` ? <BrailleSpinner /> : <Trash2 size={12} />}
          Uninstall
        </button>
      )}
      {row.updateUrl && (
        <a
          href={row.updateUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={`${neutralBtn} no-underline text-port-warning`}
          title={`${row.label} has an update, but PortOS cannot update this installation automatically`}
        >
          <ExternalLink size={12} />
          Update available
        </a>
      )}
    </>
  );
}

export default function RuntimeServersCard({
  status,
  runtimes,
  onAction,
  loading,
  busy,
  actionInProgress,
  onRefresh,
  onControlOllama,
  onUpgradeOllama,
  onControlLmStudio,
  onInstallBackend,
  onSaveStartup,
  onSaveIdleWindow,
  onToggleKeepLoaded,
  fleetHostStatus,
  onStopFleetHost,
  selectedRuntime,
  slots,
  splashBusy,
  onSelectRuntime,
}) {
  const ollamaService = status?.ollama?.service;
  const ollamaRunsAtStartup = Boolean(ollamaService?.runAtStartup);

  const companion = runtimes.find(({ descriptor }) => descriptor.parentId === 'splash');
  const rows = [
    backendRow({
      id: 'ollama',
      label: LOCAL_RUNTIME_LABELS.ollama,
      icon: Cpu,
      data: status?.ollama,
      onInstall: () => onInstallBackend('ollama'),
      onStart: () => onControlOllama('start'),
      onStop: () => onControlOllama('stop'),
      onUpgrade: onUpgradeOllama,
      startupControl: ollamaService?.supported,
    }),
    backendRow({
      id: 'lmstudio',
      label: LOCAL_RUNTIME_LABELS.lmstudio,
      icon: Box,
      data: status?.lmstudio,
      onInstall: () => onInstallBackend('lmstudio'),
      onStart: () => onControlLmStudio('start'),
      onStop: () => onControlLmStudio('stop'),
    }),
    ...runtimes.filter(({ descriptor }) => !descriptor.parentId).map(({ descriptor, status }) => {
      const { id, capabilities, kind, copy } = descriptor;
      const row = descriptor.toRow(status, (action) => () => onAction(id, action));
      return {
        ...row,
        configure: capabilities.configure,
        kind,
        companion: id === 'splash' && companion ? companion.descriptor.toRow(companion.status, () => null) : null,
        slots: id === 'splash' ? slots?.data?.slots : null,
        slotsError: id === 'splash' && slots?.error,
        runAtStartup: capabilities.bootPersist && row.runAtStartup,
        idleRelease: capabilities.idleRelease && !['unsupported', 'missing', 'unknown'].includes(row.state),
        idleMinutes: status?.idleMinutes ?? 0,
        keepLoaded: Boolean(status?.keepLoaded),
        idleNote: copy?.idleRelease,
      };
    }),
    // Last, and only once its status has landed: an absent payload would
    // otherwise render a "Not installed" row for a host that is serving.
    ...(fleetHostStatus ? [fleetHostRow({ status: fleetHostStatus, onStop: onStopFleetHost })] : []),
  ];

  const visibleRows = selectedRuntime ? rows.filter(row => row.id === selectedRuntime) : rows;
  if (!visibleRows.length) return null;
  const running = rows.filter(row => isRunning(row) || isRunning(row.companion) || row.slots?.some(isRunning));
  return (
    <div className={`@container bg-port-card border border-port-border rounded-xl space-y-3 ${selectedRuntime ? "p-1" : "p-3"}`}>
      {!selectedRuntime && <>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-port-text-muted">Local Runtime Servers</h2>
          <button type="button"
            onClick={onRefresh}
            disabled={loading}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text transition-colors"
            title="Refresh runtime server status"
            aria-label="Refresh runtime server status"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
        <p role="status" className="text-xs text-port-text-muted">
          {loading ? 'Refreshing runtime status…' : `${formatCount(running.length)} ${running.length === 1 ? 'runtime' : 'runtimes'} running · ${formatCount(rows.filter((row) => row.state === 'unknown').length)} status unavailable`}
        </p>

      </>}
      <div className="space-y-2">
        {visibleRows.map((row) => (
          <ServerRow key={row.id} row={row} busy={busy || (row.id === 'splash' && splashBusy)} actionInProgress={actionInProgress} selected={selectedRuntime === row.id}>
            {selectedRuntime && row.kind !== 'pm2' && (
              <button type="button" disabled={loading} onClick={onRefresh} className={neutralBtn}><RefreshCw size={14} />Refresh server status</button>
            )}
            {row.hostSetup && (
              <Link
                to="/ai/fleet?fleetStep=host"
                className={`${neutralBtn} no-underline`}
                title="Set up, reconfigure or inspect the dedicated Qwen host and its inbound usage"
              >
                <Settings2 size={12} />
                {fleetHostStatus?.stoppable ? 'Host setup & usage' : 'Set up host'}
              </Link>
            )}
            {(row.startupControl || row.idleRelease) && (
              <details className="open:w-full">
                <summary className="min-h-[44px] content-center cursor-pointer text-xs text-port-text-muted">Startup &amp; residency</summary>
                {row.startupControl && (
                  <button type="button"
                    onClick={() => onControlOllama(ollamaRunsAtStartup ? 'disable' : 'enable')}
                    disabled={busy}
                    className={neutralBtn}
                    title={ollamaRunsAtStartup
                      ? 'Stop the background service and remove the launch-at-login registration'
                      : 'Run Ollama in the background at login via its own service manager'}
                  >
                    {actionInProgress === `runtime-startup-ollama` ? <BrailleSpinner /> : ollamaRunsAtStartup ? <PowerOff size={12} /> : <Power size={12} />}
                    {ollamaRunsAtStartup ? 'Disable at login' : 'Run at login'}
                  </button>
                )}
                {row.idleRelease && (
                  <div className="flex flex-wrap items-center gap-3">
                    <IdleWindowField
                      id={row.id}
                      value={row.idleMinutes}
                      busy={busy || row.keepLoaded}
                      onSave={(minutes) => onSaveIdleWindow?.(row.id, minutes)}
                      note={row.keepLoaded
                        ? `${row.label} is pinned to keep loaded and is exempt from idle release and memory pressure eviction.`
                        : row.idleNote}
                    />
                    <label className="flex items-center gap-1.5 text-xs text-port-text-muted cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={row.keepLoaded}
                        disabled={busy}
                        onChange={() => onToggleKeepLoaded?.(row.id, !row.keepLoaded)}
                        className="rounded bg-port-bg border-port-border text-port-accent focus:ring-0 focus:ring-offset-0"
                        aria-label={`Keep ${row.label} loaded`}
                      />
                      <span>Keep loaded</span>
                    </label>
                  </div>
                )}
              </details>
            )}
            {!selectedRuntime && onSelectRuntime && (row.configure === 'detail' || (row.configure === 'pm2' && row.state !== 'unsupported')) && (
              <button type="button"
                onClick={() => onSelectRuntime(row.id)}
                className={neutralBtn}
                title={`Configure ${row.label}`}
                aria-pressed={selectedRuntime === row.id}
              >
                <Settings2 size={12} />
                Configure
              </button>
            )}
          </ServerRow>
        ))}
      </div>

      {!selectedRuntime && <>
        <details>
        <summary className="min-h-[44px] content-center cursor-pointer text-xs text-port-text-muted">Startup and idle-release guidance</summary>
        <p className="text-xs text-port-text-muted">
          <span className="text-port-text-muted">Idle release</span> puts a model down when nothing has used it for that many minutes — llama.cpp unloads it in place and reloads it on the next request; MTPLX and Slotstream are stopped and restarted on demand. <span className="text-port-text-muted">Only PortOS traffic counts.</span> A client hitting these ports directly is invisible to the timer and cannot lazily start a stopped server, so set <code className="text-port-text-muted">0</code> for a daemon you drive from outside PortOS.
        </p>

        </details>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 pt-1">
          <button type="button" onClick={onSaveStartup} disabled={busy} className={accentBtn} title="Run `pm2 save` so the running PM2 processes are in the list a reboot resurrects">
            {actionInProgress === 'runtime-save-startup' ? <BrailleSpinner /> : <Save size={12} />}
            Save PM2 list for reboot
          </button>
          <details className="text-xs text-port-text-muted">
            <summary className="min-h-[44px] content-center cursor-pointer">What is saved for reboot?</summary>
            <p>llama.cpp, MTPLX and Slotstream run as PM2 processes (<code className="text-port-text-muted">portos-llama-server</code>, <code className="text-port-text-muted">portos-mtplx</code>, <code className="text-port-text-muted">portos-slotstream</code>). Saving snapshots what is running now so it comes back after a reboot — this needs <code className="text-port-text-muted">npm run pm2:startup</code> to have been run once in a terminal, which is a privileged one-time step PortOS deliberately leaves to you. <span className="text-port-text-muted">MTPLX, Slotstream, Splash, mkserve and oMLX are deliberately left out of that snapshot</span>: MTPLX and Slotstream can start on demand; Splash, mkserve and oMLX are started here. This button does not change those running servers. Ollama and LM Studio manage their own launch-at-login.</p>
          </details>
        </div>
      </>}
    </div>
  );
}

function SplashContextPicker({ status, busy, onSave }) {
  const contextWindow = status.requestedContextWindow;
  const editable = ['stopped', 'missing'].includes(status.state) && !status.operation;
  return (
    <div className="min-w-0 space-y-1.5 [&_select]:w-full [&_select]:min-h-10">
      <label htmlFor="splash-context" className="block text-sm font-medium text-port-text-muted">Splash context window</label>
      <ContextWindowSelect
        id="splash-context"
        label="Splash context window"
        value={contextWindow}
        disabled={busy || !editable}
        onChange={(event) => onSave(Number(event.target.value))}
        aria-describedby="splash-context-help"
        options={SPLASH_CONTEXT_WINDOWS.map((window) => ({
          value: window, label: `${formatContextTokens(window)}${window === SPLASH_CONTEXT ? ' (default)' : ''}`,
        }))}
      />
      <p id="splash-context-help" className="text-xs text-port-text-muted">
        {editable
          ? 'Saves for the next start. Larger windows can need more memory or SSD space.'
          : 'Stop Splash before changing its next-start context window.'}
      </p>
      {status.servedContextWindow != null && (
        <p className="text-xs text-port-text-muted">Currently serving: {formatContextTokens(status.servedContextWindow)} tokens</p>
      )}
    </div>
  );
}

function SplashCacheDiskPicker({ status, busy, onSave }) {
  const editable = ['stopped', 'missing'].includes(status.state) && !status.operation;
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor="splash-cache-disk" className="block text-sm font-medium text-port-text-muted">Splash SSD cache quota</label>
      <select
        id="splash-cache-disk"
        value={status.requestedCacheDiskGib}
        disabled={busy || !editable}
        onChange={(event) => onSave(event.target.value === 'auto' ? 'auto' : Number(event.target.value))}
        aria-describedby="splash-cache-disk-help"
        className="w-full min-h-10 pointer-coarse:text-base bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-port-text disabled:opacity-50"
      >
        {SPLASH_CACHE_DISK_GIB_OPTIONS.map(value => (
          <option key={value} value={value}>{value === 'auto' ? 'Automatic (runtime default)' : `${value} GiB`}</option>
        ))}
      </select>
      <p id="splash-cache-disk-help" className="text-xs text-port-text-muted">
        Limits saved conversation checkpoints on disk. {editable ? 'Applies at the next start.' : 'Stop Splash before changing its quota.'}
      </p>
    </div>
  );
}

function SplashModelPicker({ status, busy, onSave, localModels }) {
  const selected = splashModelById(status.selectedModel);
  const local = localModels.find(model => model.id === status.selectedModel);
  const editable = ['stopped', 'missing'].includes(status.state) && !status.operation;
  const prepared = status.preparedModels ?? [];
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor="splash-model" className="block text-sm font-medium text-port-text-muted">Splash model</label>
      <select
        id="splash-model"
        value={status.selectedModel}
        disabled={busy || !editable}
        onChange={(event) => onSave(event.target.value)}
        aria-describedby="splash-model-help"
        className="w-full min-h-10 pointer-coarse:text-base bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-port-text disabled:opacity-50"
      >
        <optgroup label="Reviewed Splash models">
          {SPLASH_MODELS.map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}{model.id === SPLASH_MODEL ? ' (default)' : ''}{prepared.includes(model.id) ? ' · prepared' : ''}
            </option>
          ))}
        </optgroup>
        <LocalSplashOptions models={localModels} selected={status.selectedModel} />
      </select>
      {selected ? <p id="splash-model-help" className="text-xs text-port-text-muted">
        {selected.label}: about {Math.round(selected.downloadBytes / 1e9)} GB download with its DFlash drafter · {selected.license}.
        {selected.licenseNote ? ` ${selected.licenseNote}` : ''}
        {' '}{editable
          ? 'Saves for the next start. Prepared models stay cached.'
          : 'Stop the primary instance to switch models.'}
      </p> : (
        <div id="splash-model-help" className="space-y-1">
          {local ? <LocalSplashInfo model={local} /> : <p className="text-xs text-port-warning">The selected GGUF could not be verified. Refresh Custom Splash instances or choose an installed model.</p>}
        </div>
      )}
    </div>
  );
}

export function ManagedBundleRuntimeCard({ descriptor, status, busy, actionInProgress, onAction, onRefresh, onSaveContext, onSaveCacheDisk, onSaveModel, localModels = [], children }) {
  const { id, label, copy: { requirement, download, model, provider } } = descriptor;
  const operation = status?.operation;
  const cancellable = ['install', 'upgrade', 'repair'].includes(operation?.action);
  const companion = id === 'splash-companion';
  const primary = id === 'splash';
  const canPrepareCompanion = companion && status?.state === 'stopped' && status.canInstall && !operation;
  const localSelection = primary && isLocalSplashModelId(status?.selectedModel);
  const splashModel = primary && (localSelection
    ? localModels.find(item => item.id === status.selectedModel)
    : splashModelById(status?.selectedModel));
  const canPrepare = splashModel && status?.installed && status.selectedModelPrepared === false && !status.updateAvailable
    && ['stopped', 'error'].includes(status.state) && !operation;
  const row = descriptor.toRow(status, (action) => () => onAction(id, action));
  const unavailable = localSelection && !splashModel;
  const title = companion ? splashModelById(SPLASH_COMPANION_MODEL).label : [label, splashModel?.label ?? model].filter(Boolean).join(' · ');
  return (
    <RuntimeInstance
      label={label}
      kind={primary ? 'Primary' : companion ? 'Companion' : 'Managed server'}
      title={title}
      state={row.state}
      endpoint={row.endpoint}
      summary={<>
        {row.version && <span>v{row.version}</span>}
        {row.model && row.model !== splashModel?.id && !companion && <span>Model: {row.model}</span>}
        {companion && <span>{formatContextTokens(SPLASH_COMPANION_CONTEXT)} context · {SPLASH_COMPANION_MEMORY_GIB} GiB Metal limit</span>}
      </>}
      actions={<>
        <ServerActions row={row} busy={busy} actionInProgress={actionInProgress} detail unavailable={unavailable} />
        {(canPrepare || canPrepareCompanion) && (
          <button type="button" onClick={() => onAction(id, 'install')} disabled={busy} className={accentBtn}>
            <Download size={12} />Prepare {companion ? 'Muse Glimmer' : localSelection ? 'local GGUF' : splashModel.label}
          </button>
        )}
        {(primary || companion) && status?.installed && (companion || status.selectedModel) && (
          <SplashPresetAction key={status.selectedModel ?? id} port={primary ? PORTS.SPLASH : PORTS.SPLASH_COMPANION}
            model={primary ? status.selectedModel : SPLASH_COMPANION_MODEL}
            disabled={busy || !!operation || unavailable || !['stopped', 'running'].includes(status.state)} />
        )}
        {cancellable && (
          <button type="button" onClick={() => onAction(id, 'cancel', operation.id)} disabled={busy || operation.cancelling} className={neutralBtn}>
            {operation.cancelling ? 'Cancelling…' : 'Cancel'}
          </button>
        )}
        <button type="button" onClick={onRefresh} aria-label={`Check ${label} status`} title={`Check ${label} status`} className="port-btn port-btn-secondary size-11 p-0"><RefreshCw size={15} /></button>
      </>}
    >
      {row.progress && <JobStage icon={null} className="text-sm text-port-accent" label={row.progress} />}
      {row.error && <p role="alert" className="text-sm text-port-error">{row.error}</p>}
      {row.detail && <p className="text-sm text-port-text-muted">{row.detail}</p>}
      {canPrepareCompanion && <p className="text-sm text-port-text-muted">{download}</p>}
      {(primary || companion) && status?.installed && (
        <SplashLinkedPresets port={primary ? PORTS.SPLASH : PORTS.SPLASH_COMPANION} />
      )}
      {primary && status?.supported && (
        <div className="grid gap-4 border-t border-port-border pt-4 @min-[46rem]:grid-cols-[1.4fr_1fr_1fr]">
          {status.selectedModel != null && <SplashModelPicker status={status} busy={busy} onSave={onSaveModel} localModels={localModels} />}
          {status.requestedContextWindow != null && <SplashContextPicker status={status} busy={busy} onSave={onSaveContext} />}
          {status.requestedCacheDiskGib != null && <SplashCacheDiskPicker status={status} busy={busy} onSave={onSaveCacheDisk} />}
        </div>
      )}
      {children}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <details className="min-w-0 text-xs text-port-text-muted">
          <summary className="cursor-pointer content-center min-h-8 pointer-coarse:min-h-11">{companion ? 'Companion Splash instance setup' : 'Requirements and provider setup'}</summary>
          <p className="max-w-prose">{requirement} {!companion && !localSelection && download}</p>
          <p className="mt-1 max-w-prose">{provider} <Link className="text-port-accent hover:underline" to="/ai">Open {PROVIDERS_PAGE_BREADCRUMB}</Link>.</p>
        </details>
        <RuntimeLogDisclosure logs={status?.recentLogs} />
      </div>
    </RuntimeInstance>
  );
}
