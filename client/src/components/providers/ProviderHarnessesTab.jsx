import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { AlertTriangle, Loader2, RefreshCw } from '../icons';
import toast from '../ui/Toast';
import Banner from '../ui/Banner';
import RuntimeInstallModal from '../install/RuntimeInstallModal';
import useMounted from '../../hooks/useMounted';
import { getHarnesses, refreshHarnessModels } from '../../services/apiHarnesses.js';
import { setProviderHarnessEnabled } from '../../services/apiProviders.js';
import useProviderCatalog, { invalidateProviderCatalog } from '../../hooks/useProviderCatalog';
import { pluralize } from '../../lib/textUtils';
import { providerHarnessId } from '../../lib/providers/providerHarnesses';
import ProviderCredentialBootstraps from './ProviderCredentialBootstraps';
import HarnessCard from './HarnessCard';

/**
 * AI Providers → Harnesses: one card per registry harness — the program that
 * drives a model — with the switch that decides whether compose offers it,
 * what the machine knows about its binary, version/update/removal lifecycle,
 * model list refresh, the methods it runs, and how many switched-on services it
 * can be pointed at. `direct` (PortOS's own HTTP runner) is always on and says so.
 *
 * Read from the shared composition catalog (`useProviderCatalog`), so a toggle
 * here is one write plus one cache invalidation, and every open picker's
 * compose flow reflects it without a reload.
 */

const ACTION_COPY = {
  install: {
    title: 'Install harness',
    description: "Installing the CLI and putting it on PortOS's PATH…",
    done: 'Installed.',
  },
  'install-unified': {
    title: 'Install Grok Unified',
    description: 'Download the official Grok binary and verify its checksum. Your existing installation stays in place. If you are switching from Grok 1.x, launch Grok from PortOS and sign in again before running headless jobs.',
    done: 'Grok Unified installed.',
  },
  update: {
    title: 'Update harness',
    description: 'Updating the CLI in place. Providers using it keep their settings.',
    done: 'Update finished.',
  },
  uninstall: {
    title: 'Remove harness',
    description: 'Removing the CLI. Providers that use it will show as needing setup.',
    done: 'Removed.',
  },
};

/**
 * @param {object} props
 * @param {string|null} props.selectedHarnessId - from `/ai/harnesses/:harnessId`; highlighted and scrolled to.
 * @param {object} props.runtimes - the `GET /providers/runtimes` map (by binary id).
 * @param {function} [props.onRuntimesChanged] - re-read the runtimes map after an install/update/removal finishes.
 */
export default function ProviderHarnessesTab({ selectedHarnessId = null, runtimes = {}, onRuntimesChanged }) {
  const navigate = useNavigate();
  const catalog = useProviderCatalog(true);
  const [pending, setPending] = useState({});
  const [harnessDetails, setHarnessDetails] = useState([]);
  const [detailsError, setDetailsError] = useState(null);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const mountedRef = useMounted();
  // Only the newest read may write: an install's fresh read must not be overwritten by the slower
  // initial one still in flight.
  const requestIdRef = useRef(0);
  const [pendingAction, setPendingAction] = useState(null);
  const [refreshingIds, setRefreshingIds] = useState(() => new Set());
  const [refreshResults, setRefreshResults] = useState({});

  const loadHarnessDetails = useCallback(async ({ fresh = false } = {}) => {
    if (typeof getHarnesses !== 'function') return;
    const requestId = ++requestIdRef.current;
    setDetailsError(null);
    setLoadingDetails(true);
    const data = await getHarnesses({ fresh, silent: true }).catch((err) => {
      if (mountedRef.current && requestId === requestIdRef.current) {
        setDetailsError(err?.message || 'Could not load harnesses.');
      }
      return null;
    });
    if (!mountedRef.current || requestId !== requestIdRef.current) return;
    setLoadingDetails(false);
    if (data?.harnesses) {
      setHarnessDetails(Array.isArray(data.harnesses) ? data.harnesses : []);
    }
  }, [mountedRef]);

  useEffect(() => {
    loadHarnessDetails();
  }, [loadHarnessDetails]);

  const detailsByHarness = useMemo(() => {
    const map = {};
    for (const item of harnessDetails) {
      if (item.vendor) map[item.vendor] = item;
      if (item.id) map[item.id] = map[item.id] || item;
    }
    return map;
  }, [harnessDetails]);

  // A runtime row is keyed by binary; the harness names it by vendor.
  const runtimeByHarness = useMemo(() => Object.fromEntries(
    Object.values(runtimes).filter((row) => row?.vendor).map((row) => [row.vendor, row]),
  ), [runtimes]);

  const presetCountByHarness = useMemo(() => {
    const counts = {};
    for (const preset of catalog.presets || []) {
      const id = providerHarnessId(preset);
      if (id) counts[id] = (counts[id] || 0) + 1;
    }
    return counts;
  }, [catalog.presets]);

  const subscriptionByHarness = useMemo(() => Object.fromEntries(
    (catalog.services || []).filter((service) => service.definition?.harnessOnly).map((service) => [service.definition.harnessOnly, service]),
  ), [catalog.services]);

  const known = catalog.harnesses.some((harness) => harness.id === selectedHarnessId);
  useEffect(() => {
    if (catalog.loading || !selectedHarnessId || known) return;
    toast.error(`No harness with id "${selectedHarnessId}"`);
    navigate('/ai/harnesses', { replace: true });
  }, [catalog.loading, selectedHarnessId, known, navigate]);

  const handleToggle = async (harness, enabled) => {
    setPending((prev) => ({ ...prev, [harness.id]: true }));
    const result = await setProviderHarnessEnabled(harness.id, enabled, { silent: true }).catch((error) => {
      if (!error.toasted) toast.error(`Could not ${enabled ? 'enable' : 'disable'} ${harness.label}: ${error.message}`);
      return null;
    });
    setPending((prev) => ({ ...prev, [harness.id]: false }));
    if (!result) return;
    invalidateProviderCatalog();
    toast.success(`${harness.label} ${enabled ? 'enabled' : 'disabled'} — compose offers it ${enabled ? 'now' : 'no longer'}`);
  };

  const handleAction = (target, action) => {
    setPendingAction({ harness: target, action });
  };

  const handleRefreshModels = async (target) => {
    const runtimeId = target.id || target.vendor;
    setRefreshingIds((prev) => new Set(prev).add(runtimeId));
    setRefreshResults((prev) => {
      const { [runtimeId]: _dropped, ...rest } = prev;
      return rest;
    });
    const result = await refreshHarnessModels(runtimeId, { silent: true })
      .then((data) => ({
        ok: !data.reason,
        message: [
          `${data.models?.length || 0} models from ${target.command || runtimeId} → ${pluralize(data.updated?.length || 0, 'provider')} updated.`,
          data.reason,
        ].filter(Boolean).join(' '),
      }))
      .catch((err) => ({ ok: false, message: err?.message || 'Could not read the model list.' }));
    setRefreshResults((prev) => ({ ...prev, [runtimeId]: result }));
    setRefreshingIds((prev) => {
      const next = new Set(prev);
      next.delete(runtimeId);
      return next;
    });
  };

  const handleRecheck = () => {
    loadHarnessDetails({ fresh: true });
    invalidateProviderCatalog();
  };

  if (catalog.loading && catalog.harnesses.length === 0) {
    return <p className="text-sm text-gray-400">Loading harnesses…</p>;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Banner tone="info" size="sm" className="flex-1 min-w-[280px]">
          A harness is the program that drives a model. Switch one off and no picker composes a run on it;
          presets that already name it stay stored but stop being offered.
        </Banner>
        <button
          type="button"
          onClick={handleRecheck}
          disabled={loadingDetails}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-port-border px-3 py-1.5 text-xs font-medium text-gray-200 hover:border-port-accent hover:text-white transition-colors disabled:opacity-50"
        >
          {loadingDetails
            ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />} Re-check
        </button>
      </div>

      {detailsError && (
        <Banner tone="error" icon={AlertTriangle}>
          <div className="flex items-center justify-between gap-3">
            <span>{detailsError}</span>
            <button
              type="button"
              onClick={handleRecheck}
              className="shrink-0 rounded-md border border-port-error/50 px-3 py-1 text-xs hover:bg-port-error/20"
            >
              Retry
            </button>
          </div>
        </Banner>
      )}

      <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))]">
        {catalog.harnesses.map((harness) => {
          const detail = detailsByHarness[harness.id] || null;
          const targetId = detail?.id || harness.id;
          return (
            <HarnessCard
              key={harness.id}
              harness={harness}
              detail={detail}
              runtime={runtimeByHarness[harness.id] || null}
              compatibleCount={catalog.compatiblePairs(harness.id).length}
              presetCount={presetCountByHarness[harness.id] || 0}
              subscription={subscriptionByHarness[harness.id] || null}
              selected={harness.id === selectedHarnessId}
              busy={Boolean(pending[harness.id])}
              onToggle={handleToggle}
              onAction={handleAction}
              onRefreshModels={handleRefreshModels}
              refreshing={refreshingIds.has(targetId)}
              refreshResult={refreshResults[targetId]}
            />
          );
        })}
      </div>

      <ProviderCredentialBootstraps harnesses={catalog.harnesses} presets={catalog.presets} />

      <RuntimeInstallModal
        open={Boolean(pendingAction)}
        runtime={pendingAction?.harness?.id}
        label={pendingAction?.harness?.label}
        title={pendingAction ? ACTION_COPY[pendingAction.action]?.title : undefined}
        description={pendingAction ? ACTION_COPY[pendingAction.action]?.description : undefined}
        doneText={pendingAction ? ACTION_COPY[pendingAction.action]?.done : undefined}
        installUrlBase="/api/harnesses/action"
        params={pendingAction ? { action: pendingAction.action === 'install-unified' ? 'install' : pendingAction.action } : undefined}
        streamMethod="POST"
        onClose={() => setPendingAction(null)}
        onComplete={() => {
          loadHarnessDetails({ fresh: true });
          invalidateProviderCatalog();
          onRuntimesChanged?.();
        }}
      />
    </div>
  );
}
