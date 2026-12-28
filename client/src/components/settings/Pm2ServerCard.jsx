import { useEffect, useState } from 'react';
import { RefreshCw, Save, Square, Download, Terminal } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import { RuntimeState } from './RuntimeInstance.jsx';
import RuntimeLogDisclosure from './RuntimeLogDisclosure.jsx';

export const PM2_CARD_BTN_CLASS = 'flex items-center gap-1.5 px-2.5 py-1.5 pointer-coarse:min-h-11 text-xs font-medium rounded-lg transition-colors disabled:opacity-50';

const deriveRuntimeState = ({ runtimeId, status, actionInProgress, runtimeState, external }) => {
  if (actionInProgress === `runtime-install-${runtimeId}`) return 'installing';
  if (actionInProgress === `runtime-start-${runtimeId}`) return 'starting';
  if (actionInProgress === `runtime-stop-${runtimeId}`) return 'stopping';
  if (actionInProgress === `runtime-uninstall-${runtimeId}`) return 'uninstalling';
  if (runtimeState) return runtimeState;
  if (!status) return 'unknown';
  if (status.supported === false) return 'unsupported';
  if (!status.installed) return 'missing';
  if (status.running) return external ? 'external' : 'running';
  if (status.runtimeReady === false) return 'not-ready';
  return 'stopped';
};

const defaultBuildStartPayload = ({ model, port }) => ({
  model: model || null,
  ...(port !== null ? { port } : {}),
});

const defaultBuildSavePayload = ({ model, port, launch }) => ({
  ...launch,
  model: model || null,
  port,
});

export default function Pm2ServerCard({
  runtimeId,
  runtimeName,
  icon: Icon,
  title,
  description,
  headerAction = null,
  banner = null,
  status,
  runtimeState = null,
  loading,
  busy,
  actionInProgress,
  defaultPort,
  notInstalledTitle,
  notInstalledDescription,
  runningDetails = null,
  preStoppedState = null,
  emptyCacheMessage,
  autoCheckpointLabel,
  portHelp,
  validatePort = null,
  extraLaunchFields = null,
  extraLaunchInvalid = false,
  formatCacheError,
  launchNote,
  emptyCacheSaveTitle,
  onSeedLaunch = null,
  buildStartPayload = defaultBuildStartPayload,
  buildSavePayload = defaultBuildSavePayload,
  onRefresh,
  onSaveLaunch,
  onStart,
  onStop,
  onInstall,
  onUninstall,
  children,
}) {
  const [model, setModel] = useState('');
  const [port, setPort] = useState('');
  const [badPortInput, setBadPortInput] = useState(false);
  const [seeded, setSeeded] = useState(false);

  // Seed the form from the saved launch line once status arrives.
  // Guarded by `seeded` so a refresh mid-edit does not overwrite user input.
  const launch = status?.launch;
  useEffect(() => {
    if (seeded || !launch) return;
    setModel(launch.model || '');
    setPort(launch.port == null ? '' : String(launch.port));
    setBadPortInput(false);
    onSeedLaunch?.(launch);
    setSeeded(true);
  }, [launch, seeded, onSeedLaunch]);

  const launchPort = port === '' ? null : Number(port);
  const invalidPortRange = badPortInput || (launchPort !== null
    && (!Number.isInteger(launchPort) || launchPort < 1 || launchPort > 65535));
  const customPortError = !invalidPortRange && launchPort !== null
    ? (validatePort?.(launchPort) || '')
    : '';
  const portError = invalidPortRange
    ? 'Enter a whole number from 1 to 65535.'
    : customPortError;
  const invalidPort = Boolean(portError);
  const launchInvalid = invalidPort || extraLaunchInvalid;

  const cached = status?.cachedModels || [];
  const emptyCache = Boolean(status?.installed) && cached.length === 0 && !status?.cacheError;
  const external = status?.running && status?.managed === false;
  const pillState = deriveRuntimeState({ runtimeId, status, actionInProgress, runtimeState, external });

  const modelId = `${runtimeId}-model`;
  const portId = `${runtimeId}-port`;
  const portHelpId = `${runtimeId}-port-help`;

  return (
    <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <Icon size={16} className="text-port-accent" />
          <h2 className="text-sm font-medium text-gray-300">{title}</h2>
          <RuntimeState state={pillState} />
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={onRefresh}
            disabled={loading}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-white transition-colors"
            title={`Refresh ${runtimeName} status`}
            aria-label={`Refresh ${runtimeName} status`}
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          </button>
          {headerAction}
        </div>
      </div>

      <p className="text-xs text-gray-400 leading-relaxed">{description}</p>

      {banner}

      {!status ? (
        <p className="text-xs text-gray-500">Checking for {runtimeName}…</p>
      ) : status.supported === false ? (
        <p className="text-xs text-gray-500">{status.unsupportedReason || `${runtimeName} runs only on macOS with Apple Silicon.`}</p>
      ) : !status.installed ? (
        <div className="bg-port-warning/10 border border-port-warning/30 rounded-lg p-3 text-xs text-port-warning flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="font-semibold">{notInstalledTitle}</p>
            <p className="text-gray-300">{notInstalledDescription}</p>
          </div>
          <button onClick={onInstall} disabled={busy} className={`port-btn port-btn-tint ${PM2_CARD_BTN_CLASS} shrink-0`}>
            {actionInProgress === `runtime-install-${runtimeId}` ? <BrailleSpinner /> : <Download size={13} />}
            Install {runtimeName}
          </button>
        </div>
      ) : status.running ? (
        <div className="bg-port-bg border border-port-success/30 rounded-lg p-3 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="text-xs text-gray-300 space-y-1">
              <p><span className="text-gray-500">Endpoint:</span> <code className="text-port-success">{status.endpoint}</code></p>
              {status.config?.model && (
                <p><span className="text-gray-500">Model:</span> <code className="text-gray-300">{status.config.model}</code></p>
              )}
              {runningDetails}
              {external && (
                <p className="text-blue-300">Started outside PortOS — stop it where you started it.</p>
              )}
            </div>
            {!external && (
              <button onClick={onStop} disabled={busy} className={`${PM2_CARD_BTN_CLASS} bg-port-warning/20 hover:bg-port-warning/30 text-port-warning shrink-0`}>
                {actionInProgress === `runtime-stop-${runtimeId}` ? <BrailleSpinner /> : <Square size={13} />}
                Stop {runtimeName}
              </button>
            )}
          </div>
        </div>
      ) : preStoppedState ? (
        preStoppedState
      ) : (
        <div className="bg-port-bg border border-port-border rounded-lg p-3 space-y-3">
          {emptyCache ? (
            <p className="text-xs text-port-warning">{emptyCacheMessage}</p>
          ) : (
            <div className={`grid grid-cols-1 ${extraLaunchFields ? 'sm:grid-cols-3' : 'sm:grid-cols-2'} gap-3`}>
              <div className="space-y-1">
                <label htmlFor={modelId} className="block text-xs text-gray-400">Checkpoint</label>
                <select
                  id={modelId}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full bg-port-card border border-port-border rounded px-2 py-1.5 text-xs text-white"
                >
                  <option value="">{autoCheckpointLabel}</option>
                  {model && !cached.includes(model) && <option value={model}>{model} (saved)</option>}
                  {cached.map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor={portId} className="block text-xs text-gray-400">Port</label>
                <input
                  id={portId}
                  aria-describedby={portHelpId}
                  aria-invalid={invalidPort}
                  type="number"
                  min={1}
                  max={65535}
                  step={1}
                  value={port}
                  placeholder={String(status?.port ?? defaultPort)}
                  onChange={(e) => setPort(e.target.value)}
                  onInput={(e) => setBadPortInput(e.currentTarget.validity.badInput)}
                  className="w-full bg-port-card border border-port-border rounded px-2 py-1.5 text-xs text-white"
                />
                <p id={portHelpId} className={`text-[11px] ${invalidPort ? 'text-port-warning' : 'text-gray-500'}`}>
                  {portError || portHelp}
                </p>
              </div>
              {extraLaunchFields}
            </div>
          )}
          {status?.cacheError && (
            <p role="status" className="text-xs text-gray-500">{formatCacheError(status.cacheError)}</p>
          )}
          <p className="text-[11px] text-gray-500">{launchNote}</p>
          <div className="flex flex-wrap items-center gap-2">
            {!emptyCache && onStart && (
              <button
                type="button"
                onClick={() => onStart(buildStartPayload({ model, port: launchPort, launch }))}
                disabled={busy || launchInvalid}
                className={`${PM2_CARD_BTN_CLASS} bg-port-success/20 hover:bg-port-success/30 text-port-success`}
                title={`Start ${runtimeName} with the cached checkpoint; no weights are downloaded`}
              >
                {actionInProgress === `runtime-start-${runtimeId}` ? <BrailleSpinner /> : <Terminal size={13} />}
                Start {runtimeName}
              </button>
            )}
            <button
              type="button"
              onClick={() => onSaveLaunch(buildSavePayload({ model, port: launchPort, launch }))}
              disabled={busy || emptyCache || launchInvalid}
              className={`port-btn port-btn-tint ${PM2_CARD_BTN_CLASS}`}
              title={emptyCache ? emptyCacheSaveTitle : 'Remember these options for the next on-demand start'}
            >
              {actionInProgress === `runtime-save-${runtimeId}-launch` ? <BrailleSpinner /> : <Save size={13} />}
              Save configuration
            </button>
          </div>
        </div>
      )}

      {children}

      <RuntimeLogDisclosure logs={status?.recentLogs} />
      {status?.canUninstall && onUninstall && (
        <button type="button" onClick={onUninstall} disabled={busy} className={`${PM2_CARD_BTN_CLASS} border border-port-border text-port-warning`}>
          Uninstall {runtimeName}
        </button>
      )}
    </div>
  );
}
