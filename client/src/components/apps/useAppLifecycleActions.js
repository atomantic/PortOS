// Start, Stop and Restart for managed apps: per-app pending state, the PortOS
// stop confirmation and the self-restart hand-off, shared by every surface that
// renders AppLifecycleControls (Apps list, app detail header, Dashboard tile).

import { useRef, useState } from 'react';
import { handleSelfRestart, restartApp, startApp, stopApp } from '../../services/apiApps.js';
import { PORTOS_APP_ID } from '../../services/apiCore.js';

/**
 * Callbacks are all optional and receive the app the action ran for:
 * `onStarted(app, result)` after Start returns (result is null on failure),
 * `onStopped(app)` after Stop returns, `onChanged(app)` after any action that
 * succeeded and did not hand off to a self-restart.
 */
export function useAppLifecycleActions({ onStarted, onStopped, onChanged } = {}) {
  const [pending, setPending] = useState({});
  const [confirmingStopId, setConfirmingStopId] = useState(null);
  const stopTriggerRef = useRef(null);

  const setPendingFor = (appId, action) => setPending(prev => ({ ...prev, [appId]: action }));

  // `request()` already toasted a failure, so a rejected call just clears pending.
  const run = async (app, action, call) => {
    setPendingFor(app.id, action);
    const result = await call(app.id).catch(() => null);
    if (action === 'restart' && result?.selfRestart) {
      // The server is going away: leave the button busy until the page reloads.
      handleSelfRestart();
      return;
    }
    if (action === 'start') onStarted?.(app, result);
    if (action === 'stop') onStopped?.(app);
    setPendingFor(app.id, null);
    if (result) onChanged?.(app);
  };

  const stop = (app) => run(app, 'stop', stopApp);

  return {
    pendingFor: (appId) => pending[appId] ?? null,
    confirmingStopId,
    stopTriggerRef,
    start: (app) => run(app, 'start', startApp),
    restart: (app) => run(app, 'restart', restartApp),
    // Stopping PortOS shuts down the UI that issued the click, so it asks first.
    requestStop: (app) => (app.id === PORTOS_APP_ID ? setConfirmingStopId(app.id) : stop(app)),
    cancelStop: () => setConfirmingStopId(null),
    confirmStop: (app) => {
      setConfirmingStopId(null);
      return stop(app);
    },
  };
}
