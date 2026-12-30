import { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, Download, XCircle, Check, Loader, Loader2, AlertTriangle, Clock, Trash2, ExternalLink, Tag, GitFork, GitBranch } from '../../icons';
import toast from '../../ui/Toast';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import MarkdownOutput from '../../cos/MarkdownOutput';
import Banner from '../../ui/Banner';
import ListLoadError from '../../ui/ListLoadError';
import AutoUpdatePanel from './AutoUpdatePanel';
import NodeRuntimePanel from './NodeRuntimePanel';
import ChromeUpdatePanel from './ChromeUpdatePanel';
import {
  getUpdateStatus,
  checkForUpdate,
  executePortosUpdate,
  syncPortosFork,
  ignoreUpdateVersion,
  clearIgnoredVersions,
} from '../../../services/apiSystem.js';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import { formatDateTime, formatDateNumeric, formatTimeOfDaySeconds } from '../../../lib/formatters';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { usePortosRestartWatch } from '../../../hooks/usePortosRestartWatch';

const STATUS_EVENTS = ['portos:update:checked', 'portos:update:available', 'portos:auto-update:changed', 'system:activity', 'maintenance:changed'];

const STEP_LABELS = {
  starting: 'Starting update',
  'node-install': 'Installing Node.js',
  'node-default': 'Setting nvm default',
  'pm2-cli': 'Installing pm2 CLI',
  'node-pin': 'Pinning PortOS to Node',
  'git-pull': 'Pulling latest changes',
  'pm2-stop': 'Stopping apps',
  'npm-install': 'Installing dependencies',
  setup: 'Running setup',
  ffmpeg: 'Checking ffmpeg',
  migrations: 'Running migrations',
  'network-setup': 'Checking secure access',
  build: 'Building client',
  restart: 'Restarting PortOS',
  restarting: 'Restarting PortOS',
  verify: 'Verifying PortOS is back',
  complete: 'Complete'
};

function StepIndicator({ status }) {
  if (status === 'running') return <Loader size={14} className="text-port-accent animate-spin" />;
  if (status === 'done') return <Check size={14} className="text-port-success" />;
  if (status === 'error') return <XCircle size={14} className="text-port-error" />;
  // The post-restart health check reports 'warning' when it could not confirm
  // the server came back — the update finished, but the install may be down.
  if (status === 'warning') return <AlertTriangle size={14} className="text-port-warning" />;
  return <span className="w-3.5 h-3.5 rounded-full border border-gray-600 inline-block" />;
}

export default function UpdateTab() {
  const { data: status, loading, error: statusError, refetch: fetchStatus, updateData: setStatus } = useSocketResource(
    () => getUpdateStatus({ silent: true }), { events: STATUS_EVENTS }
  );
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [steps, setSteps] = useState([]);
  const [updateError, setUpdateError] = useState(null);
  const [interruptionRequest, setInterruptionRequest] = useState(null);
  const lastUpdateRequest = useRef(null);
  const [syncingFork, setSyncingFork] = useState(false);
  const [forkSyncError, setForkSyncError] = useState(null);

  // The server's own account of a self-update, which may have been started by the
  // scheduler, another tab or this page before a reload. A manual update may
  // replace a waiting one, so only a started run locks the controls.
  const deferredPhase = status?.deferredUpdate?.phase;
  const serverRunning = !!status?.updateInProgress || deferredPhase === 'starting' || deferredPhase === 'running';
  const serverWaiting = !serverRunning && deferredPhase === 'waiting';
  const baselineHeld = useRef(false);

  // There is no completion event to wait for once update.sh pm2-deletes this
  // server, so the restart handoff — arming, health polling, the reload — lives
  // in the shared watch that every PortOS self-update surface uses.
  const { polling, captureBaseline } = usePortosRestartWatch({
    active: updating || serverRunning,
    onRestart: () => setUpdating(false),
    onFailure: ({ message, code }) => {
      setUpdating(false);
      fetchStatus();
      if (message) setUpdateError(message);
      if (code === 'UPDATE_INTERRUPTION_REQUIRED' && lastUpdateRequest.current)
        setInterruptionRequest({ ...lastUpdateRequest.current, acknowledgment: 'acknowledgeInterruption' });
    },
  });

  // Take the restart baseline once per run: the reported version is read from
  // disk, so a later status read can already name the incoming one.
  useEffect(() => {
    if (updating || polling) return;
    if (!serverRunning) {
      baselineHeld.current = false;
      return;
    }
    if (baselineHeld.current) return;
    baselineHeld.current = true;
    captureBaseline(status?.currentVersion);
  }, [serverRunning, updating, polling, status?.currentVersion, captureBaseline]);

  // Step frames for the activity list. The restart handoff these frames end in
  // is the shared watch's job, not this component's.
  useEffect(() => {
    const handleStep = ({ step, status: stepStatus, message }) => {
      setSteps(prev => {
        const existing = prev.findIndex(s => s.step === step);
        const entry = { step, status: stepStatus, message, timestamp: Date.now() };
        if (existing >= 0) {
          const updated = [...prev];
          updated[existing] = entry;
          return updated;
        }
        return [...prev, entry];
      });
    };

    const stopUpdateStep = subscribeSocketEvent('portos:update:step', handleStep);
    return () => stopUpdateStep();
  }, []);


  const handleCheck = async () => {
    setChecking(true);
    const result = await checkForUpdate().catch(() => null);
    if (result) setStatus(prev => ({ ...prev, ...result }));
    setChecking(false);
  };

  // `launch` lets the Node runtime panel start its restart through the same
  // baseline, step list and restart watch as a release update.
  const runUpdate = useCallback(async (opts = {}, fromStatus = null, launch = executePortosUpdate) => {
    lastUpdateRequest.current = launch === executePortosUpdate ? { opts, fromStatus, launch } : null;
    const s = fromStatus || status;
    // Record the version and uptime of the still-running server, so even an
    // instant restart (whose first post-restart poll already reports a small
    // uptime) is detected as a drop below this pre-update value.
    await captureBaseline(s?.currentVersion);
    baselineHeld.current = true;
    setUpdating(true);
    setSteps([]);
    setUpdateError(null);
    setInterruptionRequest(null);
    const result = await launch(opts).catch(err => {
      setUpdateError(err.message);
      const acknowledgments = { UPDATE_INTERRUPTION_REQUIRED: 'acknowledgeInterruption', FORK_SYNC_REQUIRED: 'acknowledgeFork', PERSISTENT_MIND_IMAGES_IN_FLIGHT: 'acknowledgePersistentMindImageBackup' };
      if (acknowledgments[err.code]) setInterruptionRequest({ opts, fromStatus, launch, acknowledgment: acknowledgments[err.code] });
      setUpdating(false);
      return null;
    });
    // A pm2 CLI refresh finishes without restarting PortOS.
    if (result?.restart === false) setUpdating(false);
    return result;
  }, [captureBaseline, status]);

  const handleUpdate = () => runUpdate();

  const handleUpdateFromForkAsIs = () => runUpdate({ acknowledgeFork: true });

  // Reconcile a half-updated install (issue #1779) — same machinery as a normal
  // update, but `reconcile: true` lets the server run update.sh even with no
  // newer release. Fork-aware variants mirror the release-update buttons.
  const handleReconcile = () => runUpdate({ reconcile: true });

  const handleReconcileFromForkAsIs = () => runUpdate({ acknowledgeFork: true, reconcile: true });

  const syncFork = async () => {
    setSyncingFork(true);
    setForkSyncError(null);
    const synced = await syncPortosFork({}, { silent: true }).catch(err => {
      setForkSyncError(err.message);
      return null;
    });
    setSyncingFork(false);
    if (!synced) return null;
    toast.success(
      synced.alreadyUpToDate
        ? `Fork already up to date with ${status?.upstream?.fullName || 'upstream'}`
        : `Synced ${synced.fullName} from ${synced.source}`
    );
    return synced;
  };

  // Pass the fresh status to runUpdate because setStatus only schedules a render.
  const syncForkThenRun = async (opts = {}) => {
    if (!(await syncFork())) return;
    const fresh = await getUpdateStatus().catch(() => null);
    if (!fresh) return;
    setStatus(fresh);
    await runUpdate(opts, fresh);
  };

  const handleSyncForkOnly = async () => {
    if (await syncFork()) await fetchStatus();
  };

  const handleIgnore = async (version) => {
    const result = await ignoreUpdateVersion(version).catch(() => null);
    if (!result) return;
    fetchStatus();
    toast.success(`v${version} ignored`);
  };

  const handleClearIgnored = async () => {
    const result = await clearIgnoredVersions().catch(() => null);
    if (!result) return;
    fetchStatus();
    toast.success('Ignored versions cleared');
  };

  if (loading) {
    return <StackedCardsSkeleton label="Loading update status" cards={3} />;
  }

  const release = status?.latestRelease;
  const hasUpdate = status?.updateAvailable;
  const remote = status?.remoteInfo;
  const upstreamName = status?.upstream?.fullName;

  // Install-sync state (issue #1779) — surfaces a half-updated install (bare
  // `git pull`, no ./update.sh). Distinct from "a new release is available".
  const installState = status?.installState;
  const outOfSync = !!installState?.outOfSync;

  // Manual actions remain available; the server names interruption risks.
  const activeCosAgents = status?.activeCosAgents || 0;
  const agentsActive = activeCosAgents > 0;

  return (
    <div className="space-y-6">
      {statusError && <ListLoadError what="the update status" error={statusError} onRetry={fetchStatus} />}
      {serverRunning && (
        <Banner tone="info" icon={RefreshCw} size="md" title="A PortOS update is running">
          Update controls are unavailable until it finishes. This page reloads if PortOS restarts.
        </Banner>
      )}
      {serverWaiting && !updating && (
        <Banner tone="info" icon={Clock} size="md" title="A PortOS update is waiting">
          It restarts PortOS once running work finishes. You can still start a manual update, which replaces the waiting one.
        </Banner>
      )}
      {/* Current Version + Check Button */}
      {status && <div className="flex items-end justify-between">
        <div>
          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Current Version</div>
          <div className="flex items-center gap-2">
            <Tag size={16} className="text-port-accent shrink-0" />
            <span className="text-lg font-mono text-white">v{status.currentVersion}</span>
          </div>
        </div>
        <button
          onClick={handleCheck}
          disabled={checking || updating || serverRunning}
          className="px-4 py-2 bg-port-border text-white rounded-lg text-sm flex items-center gap-2 hover:bg-port-border/80 disabled:opacity-50"
        >
          <RefreshCw size={14} className={checking ? 'animate-spin' : ''} />
          {checking ? 'Checking...' : 'Check for Updates'}
        </button>
      </div>}

      {remote?.hasOrigin && (
        <ForkStatusCard
          remote={remote}
          upstreamName={upstreamName}
          lastForkSync={status.lastForkSync}
          forkSyncFresh={!!status.forkSyncFresh}
          forkSyncError={forkSyncError}
        />
      )}

      {/* Manual actions remain available; continuing requires acknowledgment of interruption. */}
      {agentsActive && (outOfSync || hasUpdate) && (
        <Banner tone="warning" icon={AlertTriangle} size="md" title="Updating will interrupt active work">
          {activeCosAgents} agent{activeCosAgents === 1 ? ' is' : 's are'} currently running.
          Updating or reconciling restarts PortOS, which would sever {activeCosAgents === 1 ? 'it' : 'them'} mid-task.
          Save your work before continuing. You can wait, or explicitly continue the manual update.
        </Banner>
      )}

      {outOfSync && (
        <OutOfSyncCard
          installState={installState}
          remote={remote}
          upstreamName={upstreamName}
          updating={updating}
          polling={polling}
          syncingFork={syncingFork}
          serverRunning={serverRunning}
          onSyncAndReconcile={() => syncForkThenRun({ reconcile: true })}
          onReconcileFromFork={handleReconcileFromForkAsIs}
          onReconcile={handleReconcile}
        />
      )}

      {release && <ReleaseUpdateCard release={release} hasUpdate={hasUpdate} />}

      {hasUpdate && (
        <ReleaseUpdateActions
          release={release}
          remote={remote}
          upstreamName={upstreamName}
          updating={updating}
          polling={polling}
          syncingFork={syncingFork}
          serverRunning={serverRunning}
          onSyncAndUpdate={() => syncForkThenRun()}
          onSyncOnly={handleSyncForkOnly}
          onUpdateFromFork={handleUpdateFromForkAsIs}
          onUpdate={handleUpdate}
          onIgnore={handleIgnore}
        />
      )}

      {/* Last Check */}
      {status?.lastCheck && (
        <div className="text-xs text-gray-500">
          Last checked: {formatDateTime(status.lastCheck)}
        </div>
      )}

      <NodeRuntimePanel
        busy={updating || polling || syncingFork || serverRunning}
        onLaunch={(call) => runUpdate({}, null, call)}
      />
      <ChromeUpdatePanel />

      {steps.length > 0 && <UpdateProgressCard steps={steps} />}

      {/* Update Error */}
      {updateError && (
        <Banner tone="error" size="md" icon={AlertTriangle}>{updateError}</Banner>
      )}
      {interruptionRequest && (
        <button
          onClick={() => runUpdate({ ...interruptionRequest.opts, [interruptionRequest.acknowledgment]: true }, interruptionRequest.fromStatus, interruptionRequest.launch)}
          disabled={updating || polling || serverRunning}
          className="px-4 py-2 bg-port-warning text-black rounded-lg text-sm disabled:opacity-50"
        >
          {interruptionRequest.acknowledgment === 'acknowledgeInterruption' ? 'Update now and interrupt active work' : interruptionRequest.acknowledgment === 'acknowledgeFork' ? 'Update from fork as-is' : 'I backed up image work — continue update'}
        </button>
      )}

      {/* Automatic updates — configuration plus what the scheduler is waiting on */}
      <AutoUpdatePanel />

      {status?.lastUpdateResult && <LastUpdateCard result={status.lastUpdateResult} />}

      {/* Ignored Versions */}
      {status?.ignoredVersions?.length > 0 && (
        <div>
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs text-gray-500 uppercase tracking-wide">Ignored Versions</div>
            <button
              onClick={handleClearIgnored}
              disabled={updating || serverRunning}
              className="text-xs text-port-text-muted hover:text-port-text flex items-center gap-1 disabled:opacity-50"
            >
              <Trash2 size={12} /> Clear All
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {status.ignoredVersions.map(v => (
              <span
                key={v}
                className="px-2 py-1 bg-port-card border border-port-border rounded text-sm text-gray-400 font-mono"
              >
                v{v}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ForkStatusCard({ remote, upstreamName, lastForkSync, forkSyncFresh, forkSyncError }) {
  const isFork = !!remote.isFork;
  return (
    <div className={`p-3 rounded-lg border text-sm ${
      isFork
        ? 'border-port-warning/40 bg-port-warning/5'
        : 'border-port-border bg-port-card'
    }`}>
      <div className="flex items-start gap-2">
        {isFork ? <GitFork size={16} className="text-port-warning shrink-0 mt-0.5" /> : <GitBranch size={16} className="text-gray-400 shrink-0 mt-0.5" />}
        <div className="flex-1">
          <div className="text-white">
            {remote.isUpstream && <>Running from upstream <span className="font-mono">{remote.fullName}</span></>}
            {isFork && <>Running from fork <span className="font-mono">{remote.fullName}</span></>}
            {!remote.isUpstream && !isFork && <>Origin: <span className="font-mono">{remote.fullName || remote.originUrl}</span></>}
          </div>
          {isFork && (
            <div className="text-xs text-gray-400 mt-1 space-y-1">
              <div>Updates pull from your fork's <span className="font-mono">main</span>. Sync it from <span className="font-mono">{upstreamName}</span> before updating, or apply upstream changes onto a working branch first to preserve customizations.</div>
              <div>Tip: PR shareable fixes upstream; keep private changes on a separate branch and rebase that branch onto <span className="font-mono">main</span> after each sync.</div>
              {forkSyncFresh && (
                <div className="text-port-success">✓ Fork synced {formatTimeOfDaySeconds(lastForkSync.syncedAt)} — ready to update.</div>
              )}
            </div>
          )}
          {forkSyncError && (
            <div role="alert" className="mt-2 text-xs text-port-error whitespace-pre-wrap">{forkSyncError}</div>
          )}
        </div>
      </div>
    </div>
  );
}

function OutOfSyncCard({
  installState, remote, upstreamName, updating, polling, syncingFork, serverRunning,
  onSyncAndReconcile, onReconcileFromFork, onReconcile,
}) {
  const installIssues = [];
  if (installState.runningStaleCode) {
    installIssues.push('Running code is older than what’s checked out — a restart/update is required.');
  }
  if (installState.staleDeps?.stale) {
    const ws = (installState.staleDeps.workspaces || []).filter(w => w.stale).map(w => w.name);
    installIssues.push(`Dependencies are out of date${ws.length ? ` (${ws.join(', ')})` : ''} — they need to be reinstalled.`);
  }
  if (installState.staleBuild === true) {
    installIssues.push('The served client build is older than the UI source — a rebuild is needed.');
  }
  if (installState.pendingMigrations?.count > 0) {
    const n = installState.pendingMigrations.count;
    installIssues.push(`${n} pending data migration${n === 1 ? '' : 's'} not yet applied.`);
  }
  if (installState.submodules?.stale) {
    const n = installState.submodules.paths?.length || 0;
    installIssues.push(`${n || 'One or more'} submodule checkout${n === 1 ? ' is' : 's are'} out of sync with the revisions pinned by PortOS.`);
  }

  const busy = updating || polling || syncingFork || serverRunning;
  return (
    <div className="p-4 rounded-lg border border-port-warning/50 bg-port-warning/5">
      <div className="flex items-start gap-2">
        <AlertTriangle size={18} className="text-port-warning shrink-0 mt-0.5" />
        <div className="flex-1">
          <div className="text-sm text-white font-medium">Install out of sync</div>
          <div className="text-xs text-gray-400 mt-1">
            Your checked-out code is ahead of what’s running or installed — this happens after a
            manual <span className="font-mono">git pull</span> without <span className="font-mono">./update.sh</span>.
            Reconcile to finish the update (sync submodules, install dependencies, rebuild, run migrations, restart).
          </div>
          <ul className="text-xs text-gray-300 mt-2 space-y-1 list-disc list-inside">
            {installIssues.map(msg => (
              <li key={msg}>{msg}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2 mt-3">
            {remote?.isFork ? (
              <>
                <button
                  onClick={onSyncAndReconcile}
                  disabled={busy}
                  className="px-4 py-2 bg-port-warning text-black rounded-lg text-sm flex items-center gap-2 hover:bg-port-warning/80 disabled:opacity-50"
                  title={`Fast-forwards ${remote?.fullName} main from ${upstreamName}, then runs update.sh to sync pinned submodules and reconcile the install.`}
                >
                  <GitFork size={14} className={syncingFork ? 'animate-pulse' : ''} />
                  {syncingFork ? 'Syncing fork...' : updating ? 'Reconciling...' : polling ? 'Restarting...' : 'Sync Fork & Reconcile'}
                </button>
                <button
                  onClick={onReconcileFromFork}
                  disabled={busy}
                  className="px-4 py-2 bg-port-border text-gray-300 rounded-lg text-sm flex items-center gap-2 hover:bg-port-border/80 hover:text-white disabled:opacity-50"
                  title="Skip the fork sync and reconcile from your fork's origin as-is."
                >
                  <RefreshCw size={14} className={updating ? 'animate-spin' : ''} />
                  Reconcile from Fork As-Is
                </button>
              </>
            ) : (
              <button
                onClick={onReconcile}
                disabled={busy}
                className="px-4 py-2 bg-port-warning text-black rounded-lg text-sm flex items-center gap-2 hover:bg-port-warning/80 disabled:opacity-50"
                title="Run update.sh to sync pinned submodules, install dependencies, rebuild the client, run migrations, and restart."
              >
                <RefreshCw size={14} className={updating ? 'animate-spin' : ''} />
                {updating ? 'Reconciling...' : polling ? 'Restarting...' : 'Reconcile Now'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function ReleaseUpdateCard({ release, hasUpdate }) {
  return (
    <div className={`p-4 rounded-lg border ${hasUpdate ? 'border-port-accent/50 bg-port-accent/5' : 'border-port-border bg-port-card'}`}>
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <span className="text-sm text-gray-400">Latest Release:</span>
          <span className="text-lg font-mono text-white">v{release.version}</span>
          {hasUpdate && (
            <span className="px-2 py-0.5 bg-port-accent/20 text-port-accent text-xs rounded-full">New</span>
          )}
        </div>
        {release.url && (
          <a
            href={release.url}
            target="_blank"
            rel="noopener noreferrer"
            className="text-gray-400 hover:text-white transition-colors flex items-center gap-1 text-xs"
          >
            <ExternalLink size={12} /> GitHub
          </a>
        )}
      </div>
      {release.publishedAt && (
        <div className="text-xs text-gray-500 mb-2">
          Released {formatDateNumeric(release.publishedAt)}
        </div>
      )}
      {release.body && (
        <div className="mt-3 p-3 bg-port-bg rounded border border-port-border">
          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Release Notes</div>
          <div className="max-h-[32rem] overflow-y-auto">
            <MarkdownOutput content={release.body} />
          </div>
        </div>
      )}
    </div>
  );
}

function ReleaseUpdateActions({
  release, remote, upstreamName, updating, polling, syncingFork, serverRunning,
  onSyncAndUpdate, onSyncOnly, onUpdateFromFork, onUpdate, onIgnore,
}) {
  const busy = updating || polling || syncingFork || serverRunning;
  return (
    <div className="flex flex-wrap gap-2">
      {remote?.isFork ? (
        <>
          <button
            onClick={onSyncAndUpdate}
            disabled={busy}
            className="port-btn port-btn-primary flex gap-2"
            title={`Fast-forwards ${remote?.fullName} main from ${upstreamName} via gh repo sync, then runs the local update including pinned submodules. Refuses to overwrite divergent fork commits.`}
          >
            <GitFork size={14} className={syncingFork ? 'animate-pulse' : ''} />
            {syncingFork ? 'Syncing fork...' : updating ? 'Updating...' : polling ? 'Restarting...' : 'Sync Fork & Update'}
          </button>
          <button
            onClick={onSyncOnly}
            disabled={busy}
            className="px-4 py-2 bg-port-border text-white rounded-lg text-sm flex items-center gap-2 hover:bg-port-border/80 disabled:opacity-50"
            title={`Run gh repo sync ${remote?.fullName} only — useful if you want to merge upstream into a feature branch yourself before applying.`}
          >
            <GitFork size={14} />
            Sync Fork Only
          </button>
          <button
            onClick={onUpdateFromFork}
            disabled={busy}
            className="px-4 py-2 bg-port-border text-gray-400 rounded-lg text-sm flex items-center gap-2 hover:bg-port-border/80 hover:text-white disabled:opacity-50"
            title="Skip the fork sync and pull from your fork's origin as-is, then sync pinned submodules. Use this if you already merged upstream into your fork via your own workflow."
          >
            {updating ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            Update from Fork As-Is
          </button>
        </>
      ) : (
        <button
          onClick={onUpdate}
          disabled={updating || polling || serverRunning}
          className="port-btn port-btn-primary flex gap-2"
          title="Pull PortOS, sync pinned submodules, install dependencies, rebuild, run migrations, and restart."
        >
          {updating ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          {updating ? 'Updating...' : polling ? 'Restarting...' : 'Update Now'}
        </button>
      )}
      {release && (
        <button
          onClick={() => onIgnore(release.version)}
          disabled={updating || syncingFork || serverRunning}
          className="px-4 py-2 bg-port-border text-gray-400 rounded-lg text-sm flex items-center gap-2 hover:bg-port-border/80 hover:text-white disabled:opacity-50"
        >
          <XCircle size={14} />
          Ignore v{release.version}
        </button>
      )}
    </div>
  );
}

function UpdateProgressCard({ steps }) {
  return (
    <div>
      <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Update Progress</div>
      <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-2">
        {steps.map(({ step, status: stepStatus, message }) => (
          <div key={step} className="flex items-center gap-3">
            <StepIndicator status={stepStatus} />
            <span className="text-sm text-white font-medium">{STEP_LABELS[step] || step}</span>
            <span className="text-xs text-gray-500 flex-1 truncate">{message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function LastUpdateCard({ result }) {
  return (
    <div>
      <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Last Update</div>
      <div
        role={result.success ? 'status' : 'alert'}
        className={`p-3 rounded-lg border ${
          result.success
            ? 'border-port-success/30 bg-port-success/5'
            : 'border-port-error/30 bg-port-error/5'
        }`}
      >
        <div className="flex items-center gap-2">
          {result.success
            ? <Check size={14} aria-hidden="true" className="text-port-success" />
            : <XCircle size={14} aria-hidden="true" className="text-port-error" />
          }
          <span className="text-sm text-white">
            v{result.version} — {result.success ? 'Success' : 'Failed'}
          </span>
          {result.completedAt && (
            <span className="text-xs text-gray-500">
              {formatDateTime(result.completedAt)}
            </span>
          )}
        </div>
        {result.log && (
          <pre className="text-xs text-gray-400 mt-2 font-mono whitespace-pre-wrap break-all max-h-48 overflow-y-auto">{result.log}</pre>
        )}
      </div>
    </div>
  );
}
