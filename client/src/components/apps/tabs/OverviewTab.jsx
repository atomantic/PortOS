import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useNavigate } from '../../../lib/router/index.js';
import { FolderOpen, Gamepad2, Terminal, Code, RefreshCw, Archive, ArchiveRestore, Download, Tag, Rocket, Camera, Image, Sparkles, Trash2, Smartphone, Clapperboard, X, Loader2, Wrench } from '../../icons';
import toast from '../../ui/Toast';
import AppRemovalConfirm from '../AppRemovalConfirm';
import { isStandardizable, NON_PM2_TYPES, isLaunchVideoDisabled } from '../constants';
import { PORTOS_APP_ID } from '../../../lib/appIdentity.js';
import ActivityLog from '../ActivityLog';
import ForgeScopeFix, { forgeScopeFailureFrom } from '../ForgeScopeFix';
import UpdatePreflightActions from './UpdatePreflightActions';
import { isEidoverseSaveCheckFailure } from '../../../lib/eidoverseUpgradeInvestigation.js';
import SlashDoPanel from '../SlashDoPanel';
import ProjectSetupDrawer from '../ProjectSetupDrawer';
import { queuedTaskPath } from '../../cos/crossLinks.js';
import AppAutomationOptimizerCard from '../AppAutomationOptimizerCard';
import AppOnboardingCard from '../AppOnboardingCard';
import Banner from '../../ui/Banner';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import { safeReadStorage, safeWriteStorage } from '../../../lib/safeStorage';
import { useAppOperation } from '../../../hooks/useAppOperation';
import { PROCESS_COPY } from '../../../../../server/lib/ui/copyGlossary.js';
import {
  getAppSpriteBindings,
  refreshAppConfig,
  openAppInXcode,
  detectAppIcon,
  installXcodeScripts,
  archiveApp,
  unarchiveApp,
  openAppInEditor,
  openAppFolder,
} from '../../../services/apiApps.js';
import { PORTOS_APP_ID as apiPORTOS_APP_ID } from '../../../services/apiCore.js';
import { formatBytes } from '../../../lib/formatters';

const SCRIPT_ICONS = {
  'deploy.sh': Rocket,
  'take_screenshots.sh': Camera,
  'take_screenshots_macos.sh': Camera
};

export default function OverviewTab({ app, onRefresh }) {
  const navigate = useNavigate();
  const [refreshingConfig, setRefreshingConfig] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [installingScripts, setInstallingScripts] = useState(false);
  const [detectingIcon, setDetectingIcon] = useState(false);
  const [setupDrawerOpen, setSetupDrawerOpen] = useState(false);
  const removeBtnRef = useRef(null);

  const onComplete = useMemo(() => () => onRefresh(), [onRefresh]);
  // Scoped to this app: the shared hook otherwise reports whichever operation
  // is running, which would stream another app's steps into this tab.
  const { steps, isOperating, operationType, error, errorCode, errorContext, completed, restarting, filesPreserved, startUpdate, startStandardize } = useAppOperation({ onComplete, appId: app?.id });
  const updating = isOperating && operationType === 'update';
  const [updateAcknowledgments, setUpdateAcknowledgments] = useState({});
  const [dismissedScopeError, setDismissedScopeError] = useState(null);
  const scopeFailure = useMemo(
    () => (error === dismissedScopeError ? null : forgeScopeFailureFrom({ code: errorCode, context: errorContext, message: error })),
    [errorCode, errorContext, error, dismissedScopeError],
  );
  const showSaveRecovery = Boolean(error) && isEidoverseSaveCheckFailure(errorCode, steps);
  const waitingForWork = app?.id === PORTOS_APP_ID && updating
    && steps.some(step => step.step === 'waiting' && step.status === 'running');
  const standardizing = isOperating && operationType === 'standardize';
  // The operation entry clears itself seconds after completing; the preserved
  // notice must outlive it until the user acts on or dismisses it.
  const [preservedFiles, setPreservedFiles] = useState([]);

  // Reverse lookup (#2991): sprite records that publish assets into this app.
  const appId = app?.id;
  const fetchSpriteBindings = useCallback(
    () => getAppSpriteBindings(appId).then((res) => res?.bindings || []),
    [appId],
  );
  const {
    items: spriteBindings, state: spriteBindingsState, error: spriteBindingsError, retry: retrySpriteBindings,
  } = useListResource(fetchSpriteBindings, { enabled: Boolean(appId) });

  // Acknowledgements are per app; a fresh Update or app switch starts clean.
  useEffect(() => {
    setUpdateAcknowledgments({});
    setDismissedScopeError(null);
    setPreservedFiles([]);
    setSetupDrawerOpen(false);
  }, [app?.id]);

  // Declared after the app-switch reset so a mount-time completion isn't wiped.
  useEffect(() => {
    if (completed && operationType === 'standardize' && filesPreserved?.length > 0) setPreservedFiles(filesPreserved);
  }, [completed, operationType, filesPreserved]);

  const handleUpdate = () => {
    setUpdateAcknowledgments({});
    setDismissedScopeError(null);
    startUpdate(app.id, app.name);
  };

  // Retry a refused update with the acknowledgement its refusal code named,
  // keeping earlier acknowledgements from the same attempt.
  const handleAcknowledgeAndRetry = (ackOptions) => {
    const options = { ...updateAcknowledgments, ...ackOptions };
    setUpdateAcknowledgments(options);
    startUpdate(app.id, app.name, options);
  };

  const handleRefreshConfig = async () => {
    setRefreshingConfig(true);
    await refreshAppConfig(app.id).catch(() => null);
    setRefreshingConfig(false);
    onRefresh();
  };

  const handleStandardize = (options) => {
    setPreservedFiles([]);
    startStandardize(app.id, app.name, options);
  };

  const handleOpenXcode = () => openAppInXcode(app.id)
    .then(result => {
      if (result?.success) toast.success(`Opening ${app.name} in Xcode`);
    })
    .catch(() => null);

  const handleDetectIcon = async () => {
    setDetectingIcon(true);
    const result = await detectAppIcon(app.id).catch(() => null);
    setDetectingIcon(false);
    if (!result) return;
    if (result.detected) {
      toast.success(`Icon detected for ${app.name}`);
      onRefresh();
    } else {
      toast.error(`No icon found for ${app.name}`);
    }
  };

  const missingScripts = app.xcodeScripts?.missing || [];
  const presentScripts = app.xcodeScripts?.present || [];

  const handleInstallScripts = async (scriptNames) => {
    setInstallingScripts(true);
    const result = await installXcodeScripts(app.id, scriptNames).catch(() => null);
    setInstallingScripts(false);
    if (!result) return; // request() already showed error toast

    if (result.installed?.length) {
      toast.success(`Installed: ${result.installed.join(', ')}`);
      onRefresh();
    }

    if (result.skipped?.length) {
      toast(`Already present: ${result.skipped.join(', ')}`);
      if (!result.installed?.length) onRefresh();
    }

    if (result.errors?.length) {
      toast.error(`Some scripts could not be installed: ${result.errors.join(', ')}`);
    }
  };

  // Same contract as the /apps list (#3436): `request()` already toasted the
  // failure, so a success toast on top of it would tell the user the app was
  // excluded from CoS scheduling when nothing changed.
  const setArchived = async (archived) => {
    setArchiving(true);
    const result = await (archived ? archiveApp(app.id) : unarchiveApp(app.id)).catch(() => null);
    setArchiving(false);
    if (!result) return;
    toast.success(archived
      ? `${app.name} archived — excluded from Chief of Staff tasks`
      : `${app.name} unarchived — included in Chief of Staff tasks`);
    onRefresh();
  };

  const handleArchive = () => setArchived(true);

  const handleUnarchive = () => setArchived(false);

  const launchVideoPath = `/apps/${encodeURIComponent(app.id)}/launch-video`;
  const launchVideoDismissKey = `portos:launch-video-card-dismissed:${app?.id}`;
  const [launchVideoCardDismissed, setLaunchVideoCardDismissed] = useState(
    () => safeReadStorage(launchVideoDismissKey) === 'true'
  );

  useEffect(() => {
    if (!app?.id) return;
    setLaunchVideoCardDismissed(safeReadStorage(`portos:launch-video-card-dismissed:${app.id}`) === 'true');
  }, [app?.id]);

  const handleDismissLaunchVideoCard = () => {
    setLaunchVideoCardDismissed(true);
    if (app?.id) {
      safeWriteStorage(`portos:launch-video-card-dismissed:${app.id}`, 'true');
    }
  };

  const showLaunchVideoCard = app.id !== PORTOS_APP_ID && !isLaunchVideoDisabled(app) && !launchVideoCardDismissed;

  return (
    <div className="space-y-6">
      {showLaunchVideoCard && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-port-border bg-port-card p-4">
          <div>
            <h2 className="font-semibold">Launch videos</h2>
            <p className="text-sm text-port-text-muted">Make a short launch video with any agent, then preview and download every take.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link to={launchVideoPath} className="inline-flex items-center gap-2 rounded border border-port-border px-3 py-2 text-port-text hover:border-port-accent">
              <Clapperboard size={16} aria-hidden="true" />View launch videos
            </Link>
            <Link to={`${launchVideoPath}?launchVideo=true`} className="port-btn port-btn-primary">Make launch video</Link>
            <button
              type="button"
              onClick={handleDismissLaunchVideoCard}
              aria-label="Dismiss launch video card"
              title="Dismiss launch video card"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center rounded p-2 text-port-text-muted hover:bg-port-border hover:text-white transition-colors"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
      {/* Capped width so key/value pairs stay legible. (JIRA config + the sprint
          Kanban board, which needed the full page width, now live on the app's
          own JIRA tab.) */}
      <div className="space-y-6 max-w-5xl">
      {/* Details Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6">
        {typeof app.description === 'string' && app.description.trim() && (
          <div className="sm:col-span-2">
            <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">Description</h2>
            <p className="text-sm text-gray-300 whitespace-pre-wrap">{app.description}</p>
          </div>
        )}
        <div>
          <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">Repository Path</h2>
          <div className="flex items-start gap-2">
            <FolderOpen size={16} className="text-yellow-400 shrink-0 mt-0.5" />
            <code className="text-sm text-gray-300 font-mono break-all">{app.repoPath}</code>
          </div>
        </div>
        <div>
          <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">Editor Command</h2>
          <div className="flex items-center gap-2">
            <Code size={16} className="text-blue-400 shrink-0" />
            <code className="text-sm text-gray-300 font-mono">{app.editorCommand || 'code .'}</code>
          </div>
        </div>
        {app.appVersion && (
          <div>
            <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Version</div>
            <div className="flex items-center gap-2">
              <Tag size={16} className="text-port-accent shrink-0" />
              <span className="px-2 py-0.5 bg-port-accent/10 text-port-accent text-sm font-mono rounded">
                v{app.appVersion}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Template filenames are not requirements of an existing Xcode repo. */}
      {(missingScripts.length > 0 || presentScripts.length > 0) && (
        <details className="bg-port-card border border-port-border rounded-lg p-3">
          <summary className="cursor-pointer text-sm font-medium text-port-text">Optional Xcode management scripts</summary>
          <p className="text-xs text-port-text-muted mt-2">
            Existing project-specific scripts or manual workflows are fine. These starter templates may need adaptation to your project's schemes and tests before use.
          </p>
          {presentScripts.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-port-text-muted">
              {presentScripts.map(s => (
                <li key={s.name}>
                  <span className="font-mono text-port-text break-all">{s.path || s.name}</span> — detected {s.description}
                </li>
              ))}
            </ul>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {missingScripts.map(s => {
              const Icon = SCRIPT_ICONS[s.name] || Terminal;
              return (
                <button
                  key={s.name}
                  onClick={() => handleInstallScripts([s.name])}
                  disabled={installingScripts}
                  title={s.description}
                  className="port-btn port-btn-secondary text-xs flex items-center gap-1.5"
                >
                  <Icon size={12} />
                  {installingScripts ? 'Installing...' : `Install starter ${s.name}`}
                </button>
              );
            })}
          </div>
        </details>
      )}

      {/* Start Commands */}
      {app.startCommands?.length > 0 && (
        <div>
          <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">Start Commands</h2>
          <div className="bg-port-card border border-port-border rounded-lg p-3">
            {app.startCommands.map((cmd, i) => (
              <div key={i} className="flex items-start gap-2 py-1">
                <Terminal size={14} className="text-green-400 shrink-0 mt-0.5" />
                <code className="text-sm text-cyan-300 font-mono break-all">{cmd}</code>
              </div>
            ))}
          </div>
        </div>
      )}

      {!app.lifecycle && app.nativeLaunch && (
        <div>
          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Native Launch</div>
          <div className="flex flex-wrap items-center gap-2 bg-port-card border border-port-border rounded-lg p-3">
            <Gamepad2 size={14} className="text-port-success shrink-0" />
            <span className="text-sm text-white">{app.nativeLaunch.label}</span>
            <code className="text-sm text-cyan-300 font-mono break-all">{app.nativeLaunch.command}</code>
            <span className="text-xs text-gray-500 font-mono">{app.nativeLaunch.processName}</span>
          </div>
        </div>
      )}

      {/* PM2 Processes Status */}
      {app.pm2Status && Object.keys(app.pm2Status).length > 0 && (
        <div>
          <h2 className="text-xs text-gray-500 uppercase tracking-wide mb-2">{PROCESS_COPY.backgroundProcessesPm2}</h2>
          <div className="flex flex-wrap gap-2">
            {Object.values(app.pm2Status).map((proc, i) => {
              const processConfig = app.processes?.find(p => p.name === proc.name);
              return (
                <div
                  key={i}
                  className="flex flex-wrap items-center gap-2 px-3 py-1.5 bg-port-card border border-port-border rounded-lg"
                >
                  <span className={`w-2 h-2 rounded-full shrink-0 ${
                    proc.status === 'online' ? 'bg-port-success' :
                    proc.status === 'stopped' ? 'bg-gray-500' :
                    proc.status === 'unknown' ? 'bg-port-warning' : 'bg-port-error'
                  }`} />
                  <span className="text-sm text-white font-mono">{proc.name}</span>
                  {processConfig?.ports && Object.keys(processConfig.ports).length > 0 && (
                    <span className="text-xs text-cyan-400 font-mono">
                      {Object.entries(processConfig.ports).length > 1
                        ? ` (${Object.entries(processConfig.ports).map(([label, port]) => `${label}:${port}`).join(', ')})`
                        : `:${Object.values(processConfig.ports)[0]}`}
                    </span>
                  )}
                  <span className="text-xs text-gray-500">{proc.status}</span>
                  {proc.cpu !== undefined && (
                    <span className="text-xs text-green-400">{proc.cpu}%</span>
                  )}
                  {proc.memory !== undefined && (
                    <span className="text-xs text-blue-400">{formatBytes(proc.memory)}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Sprite assets PortOS publishes into this app (reverse lookup, #2991).
          Shown only when at least one sprite record is bound (or the read failed) — makes "PortOS is
          the creative source for this app" visible from the app side. */}
      {spriteBindingsState === 'error' && (
        <ListLoadError what="published sprite assets" error={spriteBindingsError} onRetry={retrySpriteBindings} />
      )}
      {spriteBindings.length > 0 && (
        <div>
          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Published Sprite Assets</div>
          <div className="bg-port-card border border-port-border rounded-lg divide-y divide-port-border">
            {spriteBindings.map((b) => (
              <div key={b.recordId} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <Sparkles size={14} className="text-port-accent shrink-0" />
                <Link
                  to={`/sprites/${b.recordId}`}
                  className="text-sm text-port-accent hover:underline font-medium"
                >
                  {b.name}
                </Link>
                {b.kind && <span className="text-xs text-gray-500">{b.kind}</span>}
                {b.atlasDestPath && (
                  <code className="text-xs text-cyan-300 font-mono break-all">→ {b.atlasDestPath}</code>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Agent Operations */}
      <SlashDoPanel appId={app.id} appName={app.name} appType={app.type} />

      {/* Quick Actions */}
      <div className="flex flex-wrap gap-2 pt-2">
        <button
          onClick={() => openAppInEditor(app.id).catch(() => null)}
          className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1"
        >
          <Code size={14} /> Open in Editor
        </button>
        <button
          onClick={() => openAppFolder(app.id).catch(() => null)}
          className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1"
        >
          <FolderOpen size={14} /> Open Folder
        </button>
        {NON_PM2_TYPES.has(app.type) && (
          <button
            onClick={handleOpenXcode}
            className="port-btn port-btn-tint px-3 py-1.5 rounded-lg text-xs flex items-center gap-1"
            aria-label={`Open ${app.name} in Xcode`}
          >
            <Smartphone size={14} /> Open in Xcode
          </button>
        )}
        {app.id !== apiPORTOS_APP_ID && !app.archived && (
          <button
            type="button"
            onClick={() => setSetupDrawerOpen(true)}
            className="port-btn port-btn-tint px-3 py-1.5 rounded-lg text-xs flex items-center gap-1"
          >
            <Wrench size={14} /> Setup Project
          </button>
        )}
        <button
          onClick={handleUpdate}
          disabled={isOperating || restarting}
          className="px-3 py-1.5 bg-port-success/20 text-port-success hover:bg-port-success/30 rounded-lg text-xs flex items-center gap-1 disabled:opacity-50"
        >
          {updating ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          {updating ? 'Updating...' : restarting ? 'Restarting...' : 'Update'}
        </button>
        <button
          onClick={handleRefreshConfig}
          disabled={refreshingConfig}
          className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1 disabled:opacity-50"
        >
          <RefreshCw size={14} className={refreshingConfig ? 'animate-spin' : ''} />
          Refresh Config
        </button>
        <button
          onClick={handleDetectIcon}
          disabled={detectingIcon}
          className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1 disabled:opacity-50"
          title="Scan the app's repo for an icon/logo"
        >
          <Image size={14} />
          {detectingIcon ? 'Scanning...' : 'Detect Icon'}
        </button>
        {app.id !== apiPORTOS_APP_ID && (
          <button
            onClick={app.archived ? handleUnarchive : handleArchive}
            disabled={archiving}
            className={`px-3 py-1.5 rounded-lg text-xs flex items-center gap-1 transition-colors disabled:opacity-50 border ${
              app.archived
                ? 'bg-port-success/20 text-port-success border-port-success/30 hover:bg-port-success/30'
                : 'bg-port-border text-gray-400 border-port-border hover:text-white hover:bg-port-border/80'
            }`}
          >
            {app.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            {archiving ? '...' : app.archived ? 'Unarchive' : 'Archive'}
          </button>
        )}
      </div>

      {setupDrawerOpen && (
        <ProjectSetupDrawer
          open
          app={app}
          onClose={() => setSetupDrawerOpen(false)}
          onQueued={(task) => {
            setSetupDrawerOpen(false);
            toast.success(`Queued project setup for ${app.name}`);
            navigate(queuedTaskPath(task.id));
          }}
        />
      )}
      {!app.archived && !app.lifecycle && isStandardizable(app.type) && app.id !== apiPORTOS_APP_ID && (
        <AppOnboardingCard key={app.id} app={app} onRefresh={onRefresh} onStandardize={handleStandardize}
          isOperating={isOperating || restarting} completed={completed && operationType === 'standardize'} />
      )}
      {!app.archived && <AppAutomationOptimizerCard app={app} />}

      {app.id !== apiPORTOS_APP_ID && (
        <div className="border-t border-port-border pt-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium text-white">PortOS registration</h2>
              <p className="text-xs text-gray-500 mt-1">
                Remove PortOS&apos;s record of this app without deleting its repository from disk.
              </p>
            </div>
            {!confirmingDelete && (
              <button
                ref={removeBtnRef}
                onClick={() => setConfirmingDelete(true)}
                className="self-start sm:self-auto px-3 py-1.5 bg-port-error/10 text-port-error hover:bg-port-error/20 rounded-lg text-xs flex items-center gap-1"
              >
                <Trash2 size={14} />
                Remove from PortOS
              </button>
            )}
          </div>
          {confirmingDelete && (
            <AppRemovalConfirm
              key={app.id}
              app={app}
              returnFocusRef={removeBtnRef}
              onRemoved={() => navigate('/apps')}
              onCancel={() => setConfirmingDelete(false)}
            />
          )}
        </div>
      )}

      {/* Activity Log */}
      <ActivityLog steps={steps} error={error} completed={completed} />
      {preservedFiles.length > 0 && !standardizing && (
        <Banner tone="warning" size="md">
          <p className="text-sm">
            Existing custom <code className="bg-port-bg px-1 rounded">{preservedFiles.join(', ')}</code> was
            preserved and not modified. Overwriting replaces it with an ecosystem.config.cjs generated from an LLM analysis (a git backup branch is created first).
          </p>
          <div className="flex gap-2 mt-2">
            <button
              type="button"
              onClick={() => handleStandardize({ overwriteEcosystem: true })}
              disabled={isOperating}
              className="px-3 py-1.5 bg-port-warning/20 text-port-warning hover:bg-port-warning/30 rounded-lg text-xs disabled:opacity-50"
            >
              Overwrite ecosystem config
            </button>
            <button
              type="button"
              onClick={() => setPreservedFiles([])}
              className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs"
            >
              Dismiss
            </button>
          </div>
        </Banner>
      )}
      {scopeFailure && (
        <ForgeScopeFix
          appId={app.id}
          failure={scopeFailure}
          onDismiss={() => setDismissedScopeError(error)}
          onRefreshed={() => {
            setDismissedScopeError(error);
            toast('Token updated — retry the original action');
          }}
        />
      )}
      <UpdatePreflightActions
        appId={app.id}
        showSaveRecovery={showSaveRecovery}
        errorCode={errorCode}
        waitingForWork={waitingForWork}
        isOperating={isOperating}
        disabled={restarting}
        onRetry={handleAcknowledgeAndRetry}
      />
      </div>
    </div>
  );
}
