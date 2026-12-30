import { useCallback } from 'react';
import { AlertTriangle, Film, RefreshCw, Settings as SettingsIcon } from '../icons';
import LocalSetupPanel from '../settings/LocalSetupPanel';
import RuntimeFingerprint from './RuntimeFingerprint';
import toast from '../ui/Toast';
import { patchSettingsSlice } from '../../services/apiSystem.js';

/**
 * Global VideoGen actions (`Episode` and `Settings`), shown across every
 * backend lane above the backend switcher.
 */
export function VideoGenActionBar({ onOpenEpisode, onOpenSettings }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs">
      <button
        type="button"
        onClick={onOpenEpisode}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 max-sm:min-h-11 pointer-coarse:min-h-11 text-port-text hover:text-port-text border border-port-border rounded hover:bg-port-border/50"
        title="Compose a multi-scene continuous-video episode"
      >
        <Film className="w-3.5 h-3.5" /> Episode
      </button>
      <button
        type="button"
        onClick={onOpenSettings}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 max-sm:min-h-11 pointer-coarse:min-h-11 text-port-text hover:text-port-text border border-port-border rounded hover:bg-port-border/50"
        title="Video Gen settings"
      >
        <SettingsIcon className="w-3.5 h-3.5" /> Settings
      </button>
    </div>
  );
}

/**
 * Local Python runtime status strip and in-place setup panel, rendered below
 * the backend switcher only when the local machine lane is active.
 */
export default function VideoGenStatusBar({ status, statusLoading, onRefresh }) {
  const handleSavePythonPath = useCallback(async (path) => {
    await patchSettingsSlice('imageGen.local', { pythonPath: path || null }, { silent: true })
      .then(() => onRefresh())
      .catch((err) => toast.error(`Failed to save: ${err.message}`));
  }, [onRefresh]);

  const host = status?.runtime?.host;
  const hostLabel = [host?.chip, host?.os].filter(Boolean).join(' · ');
  const hasDiagnostics = !!status && (status.pythonVersion || hostLabel || Object.keys(status.runtime?.runtimes || {}).length > 0);

  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs" role="group" aria-label="Local runtime status">
        {status ? (
          <span
            role={status.connected ? undefined : 'alert'}
            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-full border ${
              status.connected
                ? 'border-port-success/40 bg-port-success/10 text-port-success'
                : 'border-port-error/40 bg-port-error/10 text-port-error'
            }`}
            title={status.pythonPath || 'Local Python'}
          >
            {status.connected ? (
              <><span aria-hidden="true" className="w-2 h-2 rounded-full bg-port-success shrink-0" /> Local ready</>
            ) : (
              <>
                <AlertTriangle aria-hidden="true" className="w-3 h-3 shrink-0" />
                {status.reason || 'Local Python not configured — set one up below'}
              </>
            )}
          </span>
        ) : (
          <span className="text-port-text-muted">Checking…</span>
        )}
        {hasDiagnostics && (
          <details className="relative min-w-0">
            <summary className="cursor-pointer list-none text-xs text-port-text-muted hover:text-port-text underline underline-offset-2 max-sm:min-h-11 pointer-coarse:min-h-11 flex items-center">Diagnostics</summary>
            <div className="absolute left-0 top-full z-30 mt-1 w-max max-w-[calc(100vw-2rem)] rounded-lg border border-port-border bg-port-card p-3 shadow-lg space-y-2">
              {status.pythonVersion && <p className="text-port-text-muted">Python {status.pythonVersion}</p>}
              {hostLabel && <p className="text-port-text-muted break-words">{hostLabel}</p>}
              <RuntimeFingerprint runtime={status.runtime} />
            </div>
          </details>
        )}
        <button
          type="button"
          onClick={() => onRefresh({ fresh: true })}
          disabled={statusLoading}
          className="ml-auto min-h-6 min-w-6 max-sm:min-h-11 max-sm:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center p-1.5 rounded text-port-text-muted hover:text-port-text hover:bg-port-border/50 disabled:opacity-50"
          title="Refresh status"
          aria-label="Refresh status"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${statusLoading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {status && status.connected === false && (() => {
        const missingCount = status.missingPackages?.length || 0;
        const hasPath = !!status.pythonPath;
        return (
          <div className="bg-port-card border border-port-border rounded-xl px-3 py-2 sm:px-4">
            <div className="mb-2">
              <h3 className="text-sm font-medium text-port-text">
                {hasPath ? 'Install missing Python packages' : 'Set up Local Python'}
              </h3>
              <p className="text-[11px] text-port-text-muted mt-0.5">
                {hasPath
                  ? `Your Python is selected (${status.pythonPath}), but ${missingCount} required ${missingCount === 1 ? "package isn't" : "packages aren't"} installed. Click "Install" below — PortOS will pip-install them into this interpreter.`
                  : 'Pick a Python 3.10+ interpreter — PortOS auto-detects venvs and conda installs and can install missing packages directly.'}
              </p>
            </div>
            <LocalSetupPanel
              pythonPath={status.pythonPath || ''}
              onPythonPathChange={handleSavePythonPath}
              onPackagesChanged={onRefresh}
            />
          </div>
        );
      })()}
    </>
  );
}
