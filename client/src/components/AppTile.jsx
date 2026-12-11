// Shows a managed app and its launch and lifecycle controls, with app and onUpdate.

import { useState, memo } from 'react';
import { Link } from '../lib/router/index.js';
import StatusBadge from './StatusBadge';
import AppIcon from './AppIcon';
import AppLifecycleControls, { AppStopConfirm } from './apps/AppLifecycleControls';
import { useAppLifecycleActions } from './apps/useAppLifecycleActions';
import { launchNativeApp } from '../services/apiApps.js';
import { getPrimaryLaunchUrl } from '../services/appUrls';

// Memoized component to prevent re-renders when parent polls for updates
const AppTile = memo(function AppTile({ app, onUpdate }) {
  const [nativeLoading, setNativeLoading] = useState(false);
  const appUrl = getPrimaryLaunchUrl(app);
  const lifecycle = useAppLifecycleActions({ onChanged: () => onUpdate?.() });

  const handleNative = async () => {
    setNativeLoading(true);
    const result = await launchNativeApp(app.id).catch(() => null);
    setNativeLoading(false);
    if (result) onUpdate?.();
  };

  const isOnline = app.overallStatus === 'online';

  return (
    <article className={`border rounded-lg p-3 transition-colors ${
      app.archived
        ? 'bg-port-card/50 border-port-border/50 opacity-60'
        : 'bg-port-card border-port-border hover:border-port-accent/50'
    }`} aria-labelledby={`app-title-${app.id}`}>
      {/* Header */}
      <div className="flex items-start justify-between mb-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className={`w-8 h-8 rounded-[22%] shrink-0 overflow-hidden ${
            app.appIconPath ? '' : `flex items-center justify-center ${app.archived ? 'bg-port-border/50 text-gray-500' : 'bg-port-border text-port-accent'}`
          }`}>
            <AppIcon icon={app.icon || 'package'} appId={app.id} hasAppIcon={!!app.appIconPath} size={18} ariaLabel={app.name} fillContainer />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 id={`app-title-${app.id}`} className={`text-sm font-semibold truncate ${app.archived ? 'text-gray-500' : 'text-white'}`}>
                <Link to={`/apps/${app.id}`} className="hover:text-port-accent transition-colors">
                  {app.name}
                </Link>
              </h3>
              {app.archived && (
                <span className="px-1 py-0.5 bg-gray-600/30 text-gray-500 text-[10px] rounded shrink-0">Arc</span>
              )}
            </div>
            <p className="text-xs text-gray-500">{app.type}</p>
          </div>
        </div>
        <StatusBadge status={app.overallStatus} size="sm" />
      </div>

      {/* Ports */}
      <div className="mb-2 flex flex-wrap gap-1">
        {app.uiPort && (
          <span className="text-[10px] bg-port-border px-1.5 py-0.5 rounded text-gray-300">
            UI:{app.uiPort}
          </span>
        )}
        {app.apiPort && (
          <span className="text-[10px] bg-port-border px-1.5 py-0.5 rounded text-gray-300">
            API:{app.apiPort}
          </span>
        )}
      </div>

      {/* Path */}
      <p className="text-[10px] text-gray-500 truncate mb-2" title={app.repoPath}>
        {app.repoPath}
      </p>

      {/* Actions */}
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={`Actions for ${app.name}`}>
        {appUrl && isOnline && (
          <a
            href={appUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="px-2.5 py-1 text-xs rounded bg-port-accent hover:bg-port-accent/80 text-white transition-colors inline-flex items-center"
            aria-label={`Open ${app.name} UI in new tab`}
          >
            Open
          </a>
        )}

        {app.nativeLaunch && (
          <button
            onClick={handleNative}
            disabled={nativeLoading}
            className="px-2.5 py-1 text-xs rounded bg-port-success hover:bg-port-success/80 text-white transition-colors disabled:opacity-50"
            aria-label={`Launch ${app.nativeLaunch.label} for ${app.name}`}
            aria-busy={nativeLoading}
          >
            {nativeLoading ? '...' : app.nativeLaunch.label}
          </button>
        )}

        <AppLifecycleControls app={app} lifecycle={lifecycle} density="tile" onRefresh={onUpdate} />
      </div>
      <AppStopConfirm app={app} lifecycle={lifecycle} className="mt-2" />
    </article>
  );
});

export default AppTile;
