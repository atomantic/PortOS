// Shows PortOS update availability and progress with update actions.

import { AlertTriangle, RefreshCw } from './icons';
import { useNavigate } from '../lib/router/index.js';
import Banner from './ui/Banner';
import { useRegisterGlobalAdvisory } from './GlobalAdvisoryBar.jsx';
import { useSystemActivity } from '../hooks/useSystemActivity';
import { useUpdateChecker } from './useUpdateChecker';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';

// A non-transient advisory must never occlude the current screen's primary
// action (#3786), so these render in normal document flow above <main> and
// push the page down instead of floating over a bottom-anchored composer.
export default function UpdateBanners() {
  const navigate = useNavigate();
  const {
    update, outOfSync, ignoreUpdate, dismissUpdate, clearOutOfSync, dismissOutOfSync
  } = useUpdateChecker();

  const hasAdvisory = Boolean(update || outOfSync);
  // The server's idle verdict, not a client recount. `status !== 'ready'`
  // (still loading, or the last read failed) stays busy so a restart prompt
  // cannot appear over work we failed to see. Hiding must not dismiss the
  // advisory: it becomes actionable again when the verdict is idle.
  const { snapshot, status } = useSystemActivity({ enabled: hasAdvisory });
  const idle = status === 'ready' && snapshot?.activity?.idle === true;
  const goToUpdate = () => navigate(`/apps/${PORTOS_APP_ID}/update`);

  const outOfSyncActions = (
    <div className="flex gap-2">
      <button
        type="button"
        onClick={() => { clearOutOfSync(); goToUpdate(); }}
        className="min-h-[44px] px-2 py-2 bg-port-warning text-black text-xs rounded hover:bg-port-warning/80 pointer-fine:lg:min-h-0 lg:py-1"
      >
        Reconcile
      </button>
      <button
        type="button"
        onClick={dismissOutOfSync}
        className="min-h-[44px] px-2 py-2 bg-gray-600 text-white text-xs rounded hover:bg-gray-500 pointer-fine:lg:min-h-0 lg:py-1"
      >
        Dismiss
      </button>
    </div>
  );

  const updateActions = (
    <div className="flex gap-2">
      <button
        type="button"
        onClick={() => { dismissUpdate(); goToUpdate(); }}
        className="port-studio-btn port-studio-btn-primary min-h-[44px] pointer-fine:lg:min-h-0 lg:py-1"
      >
        Update
      </button>
      <button
        type="button"
        onClick={ignoreUpdate}
        className="min-h-[44px] px-2 py-2 bg-gray-600 text-white text-xs rounded hover:bg-gray-500 pointer-fine:lg:min-h-0 lg:py-1"
      >
        Ignore
      </button>
    </div>
  );

  const coordinatedOutOfSync = useRegisterGlobalAdvisory(
    'update-out-of-sync',
    outOfSync && idle
      ? {
          severity: 'warning',
          order: 40,
          tone: 'warning',
          icon: AlertTriangle,
          role: 'status',
          content: 'Install out of sync — you pulled new code but haven’t reconciled it.',
          actions: outOfSyncActions,
        }
      : null,
  );

  const coordinatedUpdate = useRegisterGlobalAdvisory(
    'update-available',
    update && idle
      ? {
          severity: 'info',
          order: 60,
          tone: 'info',
          icon: RefreshCw,
          role: 'status',
          content: (
            <>
              Update available: <strong>v{update.currentVersion}</strong> → <strong>v{update.latestVersion}</strong>
            </>
          ),
          actions: updateActions,
        }
      : null,
  );

  if (!hasAdvisory || !idle || coordinatedOutOfSync || coordinatedUpdate) return null;

  return (
    <div className="shrink-0 px-3 pt-2 flex flex-col gap-2 print:hidden">
      {outOfSync ? (
        <Banner
          tone="warning"
          icon={AlertTriangle}
          align="center"
          role="status"
          actions={outOfSyncActions}
        >
          Install out of sync — you pulled new code but haven’t reconciled it.
        </Banner>
      ) : null}
      {update ? (
        <Banner
          tone="info"
          icon={RefreshCw}
          align="center"
          role="status"
          actions={updateActions}
        >
          Update available: <strong>v{update.currentVersion}</strong> → <strong>v{update.latestVersion}</strong>
        </Banner>
      ) : null}
    </div>
  );
}
