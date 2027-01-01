import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ListOrdered, Plus, Save, Trash2 } from '../icons';
import toast from '../ui/Toast';
import { Link } from '../../lib/router/index.js';
import { PROVIDERS_PAGE_PATH } from '../../../../server/lib/navManifest.js';
import { getProviders, getProviderFallbacks, saveProviderFallbacks } from '../../services/apiProviders.js';
import { ReorderLiveRegion, useReorderFeedback } from '../ui/ReorderControls';
import ListLoadError from '../ui/ListLoadError';
import PageSkeleton from '../ui/PageSkeleton';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import ProviderModelSelector from '../ProviderModelSelector';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import { uuidv4 } from '../../lib/uuid.js';

/**
 * Fallbacks — ONE ordered list of provider presets tried in turn when a run
 * fails or its provider is unavailable, whichever preset the run started on.
 * The step after the one that failed runs next; past the last step the list
 * wraps to the first. A preset may appear more than once with different models
 * or effort (limits and availability differ per model). An empty list keeps the
 * legacy per-preset fallback behavior.
 */

const withRowIds = (chain) => (chain.entries || []).map((entry) => ({ ...entry, rowId: uuidv4() }));

export default function ProviderFallbacks() {
  const [providers, setProviders] = useState([]);
  const [allProviders, setAllProviders] = useState([]);
  const [entries, setEntries] = useState(null);
  const latestEntries = useRef(null);
  latestEntries.current = entries;
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const leaveGuard = useUnsavedChangesGuard(dirty);

  // A failed read stays an error with Retry: rendering it as an empty list
  // would read as "no fallback list" over a configured chain.
  useEffect(() => {
    let active = true;
    setLoadError(null);
    Promise.all([getProviders({ silent: true }), getProviderFallbacks({ silent: true })])
      .then(([provs, chain]) => {
        if (!active) return;
        const all = provs.providers || [];
        setAllProviders(all);
        setProviders(all.filter((p) => p.enabled !== false));
        setEntries(withRowIds(chain));
      })
      .catch((err) => { if (active) setLoadError(err); });
    return () => { active = false; };
  }, [loadAttempt]);

  const byId = useMemo(() => Object.fromEntries(providers.map((p) => [p.id, p])), [providers]);

  const update = useCallback((next) => { setEntries(next); setDirty(true); }, []);
  const patch = (i, changes) => update(entries.map((e, at) => (at === i ? { ...e, ...changes } : e)));
  const { announcement, registerControl, announceMove } = useReorderFeedback();
  const move = (i, delta) => {
    const next = [...entries];
    const [item] = next.splice(i, 1);
    next.splice(i + delta, 0, item);
    update(next);
    const to = i + delta;
    // Focus stays on the pressed arrow, or goes to the other one when this end disables it.
    const pressed = delta < 0 ? 'up' : 'down';
    const other = delta < 0 ? 'down' : 'up';
    const atEnd = to === 0 || to === next.length - 1;
    announceMove(
      `${byId[item.providerId]?.name || item.providerId} moved to step ${to + 1} of ${next.length}`,
      `${item.rowId}:${atEnd ? other : pressed}`,
    );
  };
  const add = () => {
    if (!providers.length) return;
    update([...entries, { rowId: uuidv4(), providerId: providers[0].id }]);
  };

  const save = async () => {
    setSaving(true);
    const result = await saveProviderFallbacks(entries.map(({ rowId, ...entry }) => entry)).catch(() => null);
    setSaving(false);
    if (!result) return;
    toast.success('Fallback list saved');
    // A step changed while the save ran is not in it, so the list stays unsaved.
    if (latestEntries.current !== entries) return;
    setEntries(withRowIds(result));
    setDirty(false);
  };

  if (loadError) {
    return (
      <div className="mx-auto w-full max-w-4xl">
        <ListLoadError what="the fallback list" error={loadError} onRetry={() => setLoadAttempt((n) => n + 1)} />
      </div>
    );
  }
  if (!entries) return <PageSkeleton header="none" label="Loading fallbacks" cards={2} sidebar={false} />;

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4">
      <p className="text-sm text-port-text-muted">
        When a run fails or its provider is unavailable, PortOS tries the next preset in this list after the one that
        failed, wrapping from the last back to the first. The same preset can appear several times with different
        models. With an empty list, each preset&apos;s own fallback setting applies.
      </p>

      <UnsavedChangesConfirm
        guard={leaveGuard}
        when={!saving}
        question="Leave without saving the fallback list?"
        label="Discard unsaved changes to the fallback list"
        onDiscard={leaveGuard.proceed}
      />

      {entries.length === 0 && (
        <div className="rounded border border-dashed border-port-border p-6 text-center text-sm text-port-text-muted">
          <ListOrdered size={20} aria-hidden="true" className="mx-auto mb-2" />
          No fallback list yet.
        </div>
      )}

      <ol className="space-y-2">
        {entries.map((entry, i) => {
          const provider = byId[entry.providerId];
          return (
            <li key={entry.rowId} className="flex flex-wrap items-end gap-2 rounded border border-port-border bg-port-card p-3">
              <span className="w-6 self-start text-sm text-port-text-muted">{i + 1}.</span>
              <div className="min-w-0 flex-1 basis-56">
                <ProviderModelSelector
                  providers={providers}
                  knownProviders={allProviders}
                  selectedProviderId={entry.providerId}
                  selectedModel={entry.model || ''}
                  availableModels={provider?.models || []}
                  onProviderChange={(id) => patch(i, { providerId: id, model: undefined, effort: undefined })}
                  onModelChange={(model) => patch(i, { model: model || undefined, effort: undefined })}
                  effort={entry.effort || ''}
                  onEffortChange={(effort) => patch(i, { effort: effort || undefined })}
                  emptyModelOption="Preset default"
                  alwaysShowModel
                  label="Preset"
                />
              </div>
              <div className="ml-auto flex gap-1">
                <button type="button" ref={registerControl(`${entry.rowId}:up`)} aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}
                  className="port-btn port-btn-secondary inline-flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 disabled:opacity-30"><ArrowUp size={14} aria-hidden="true" /></button>
                <button type="button" ref={registerControl(`${entry.rowId}:down`)} aria-label={`Move step ${i + 1} down`} disabled={i === entries.length - 1} onClick={() => move(i, 1)}
                  className="port-btn port-btn-secondary inline-flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 disabled:opacity-30"><ArrowDown size={14} aria-hidden="true" /></button>
                <button type="button" aria-label={`Remove step ${i + 1}`} onClick={() => update(entries.filter((_, at) => at !== i))}
                  className="inline-flex items-center justify-center pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded border border-port-border p-2 text-port-error hover:bg-port-error/10"><Trash2 size={14} aria-hidden="true" /></button>
              </div>
            </li>
          );
        })}
      </ol>
      <ReorderLiveRegion announcement={announcement} />

      {!providers.length && (
        <p className="text-sm text-port-text-muted">
          A step needs an enabled provider. <Link to={PROVIDERS_PAGE_PATH} className="text-port-accent hover:underline">Open Providers</Link>
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={add} disabled={!providers.length}
          className="port-btn port-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-sm disabled:opacity-50">
          <Plus size={14} aria-hidden="true" /> Add step
        </button>
        <button type="button" onClick={save} disabled={!dirty || saving}
          className="port-btn port-btn-primary gap-1.5">
          <Save size={14} aria-hidden="true" /> {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  );
}
