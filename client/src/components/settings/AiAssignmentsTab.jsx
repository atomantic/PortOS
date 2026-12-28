import ListLoadError from '../ui/ListLoadError';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { ArrowRight, Bot, RefreshCw, Save } from '../icons';
import toast from '../ui/Toast';
import ConfirmButtonPair from '../ui/ConfirmButtonPair.jsx';
import FormField from '../ui/FormField';
import SearchField from '../ui/SearchField.jsx';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm.jsx';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import EffortSelect from '../cos/EffortSelect.jsx';
import ToolUseWarning from '../ui/ToolUseWarning.jsx';
import TabPills from '../ui/TabPills.jsx';
import { getAiAssignments, updateAiAssignment } from '../../services/apiSystem.js';
import useMediaQuery from '../../hooks/useMediaQuery.js';
import useSearchQuery from '../../hooks/useSearchQuery.js';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';
import useUrlParams from '../../hooks/useUrlParams.js';
import useVisionModelIds from '../../hooks/useVisionModelIds.js';
import useToolUseModelIds from '../../hooks/useToolUseModelIds.js';
import {
  providerDisplayName,
  assignmentProviderOptions,
  assignmentModelOptions,
  assignmentDefaultModel,
  assignmentToolUseState,
} from '../../lib/providers/providerAssignments.js';
import { isCompositeProviderId } from '../../lib/providers/providerRef.js';
import { effortLevelsForProvider, effortAwareModelOptions, effortSurvivingModel } from '../../lib/providers/providerModels.js';
import { withToolUseOptionLabel } from '../../lib/localModelHeuristics.js';

const getDraft = (entry) => ({
  providerId: entry.providerId || '',
  model: entry.model || '',
  effort: entry.effort || '',
});

const sameDraft = (entry, draft) =>
  (entry.providerId || '') === (draft?.providerId || '') &&
  (entry.model || '') === (draft?.model || '') &&
  (entry.effort || '') === (draft?.effort || '');

// Rebuild the draft map from a server response without discarding edits the
// user has in-flight on OTHER rows: reset only the rows we just saved (and seed
// rows we've never seen), preserving every other row's existing draft.
const reconcileDrafts = (prev, assignments, savedIds) => {
  const saved = new Set(savedIds);
  const next = {};
  for (const item of assignments || []) {
    next[item.id] = saved.has(item.id) || !(item.id in prev) ? getDraft(item) : prev[item.id];
  }
  return next;
};

// Provider label with the settings-table's "Default" fallback for an unset id.
const providerName = (providers, id) => providerDisplayName(providers, id, 'Default');
const effortOptionsFor = (provider, model) => effortLevelsForProvider(provider, model) || [];

// Chip key for rows with no provider pinned. An empty string already means
// "no provider chip selected", so unset rows need their own sentinel to be
// selectable rather than collapsing into "show everything".
const UNSET_PROVIDER = '__unset__';
// Chip key for rows pinned to a provider that is gone or switched off.
const NEEDS_ATTENTION = '__attention__';

// Built-in choices such as embeddings "Disabled" (`id: 'none'`) live on the
// entry's `providerOptions`. They are not rows in `data.providers`, so absence
// from that list is not "this provider was deleted".
const declaredProviderOption = (entry, id) => {
  if (!id || !Array.isArray(entry?.providerOptions)) return undefined;
  return entry.providerOptions.find((option) => option?.id === id);
};

const rowProviderName = (providers, entry, id) =>
  declaredProviderOption(entry, id)?.name || providerName(providers, id);

// A real provider record wins over a built-in option of the same id, so a
// switched-off install provider still shows its record name and warning.
const listedProviderName = (providers, assignments, id) => {
  if ((providers || []).some((provider) => provider.id === id)) return providerName(providers, id);
  for (const entry of assignments || []) {
    const name = declaredProviderOption(entry, id)?.name;
    if (name) return name;
  }
  return providerName(providers, id);
};

// Composite ids (`harness.method@service`) are not stored provider records, so
// their absence from the list says nothing about them. A built-in option that
// is not a provider record is a valid pin, not a missing one.
const providerState = (providers, id, entry) => {
  if (!id || isCompositeProviderId(id)) return 'ok';
  const provider = providers.find((p) => p.id === id);
  if (provider) return provider.enabled === false ? 'disabled' : 'ok';
  if (declaredProviderOption(entry, id)) return 'ok';
  return 'missing';
};

function ProviderStateWarning({ state, usesDefault }) {
  if (state === 'ok') return null;
  return (
    <div className="mt-1.5 text-xs text-port-warning">
      {state === 'missing' ? (
        <>This provider no longer exists{usesDefault && '. Runs use the system default instead'}</>
      ) : (
        <>This provider is switched off. <Link to="/ai/presets" className="underline hover:text-port-warning/80">Manage providers</Link></>
      )}
    </div>
  );
}

export default function AiAssignmentsTab() {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState({});
  const [data, setData] = useState({ providers: [], assignments: [] });
  const [drafts, setDrafts] = useState({});
  // Rows the user opened for editing. Clean rows render a one-line summary so
  // the page doesn't mount every provider/model <option> per row (thousands of
  // DOM nodes); dirty rows stay open regardless, so drafts are never hidden.
  const [editing, setEditing] = useState({});
  const editingNow = useRef(editing);
  editingNow.current = editing;
  const focusRequest = useRef(null);
  const isLg = useMediaQuery('(min-width: 1024px)');
  // Filters live in the URL (?q=&area=&type=&provider=) so a reload or shared
  // link keeps the view. Replace-mode writes: filtering is not navigation.
  const [query, setQuery] = useSearchQuery();
  const [searchParams, updateParams] = useUrlParams();
  const areaParam = searchParams.get('area') || 'all';
  const typeParam = searchParams.get('type') || 'all';
  const providerFilter = searchParams.get('provider') || '';
  const setArea = (value) => updateParams({ area: value === 'all' ? null : value }, { replace: true });
  const setAssignmentType = (value) => updateParams({ type: value === 'all' ? null : value }, { replace: true });
  const setProviderFilter = (value) => updateParams({ provider: value }, { replace: true });
  const [fromProvider, setFromProvider] = useState('');
  const [fromModel, setFromModel] = useState('');
  const [toProvider, setToProvider] = useState('');
  const [toModel, setToModel] = useState('');
  const [toEffort, setToEffort] = useState('');
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  // Authoritative vision-capable ids straight from the local backends, so a
  // vision-filtered row (Scene evaluation) isn't reduced to an empty list by
  // the client's id regex not knowing a newer VLM family. This table renders a
  // <select> either way (no "none installed" claim), so it needs the map only.
  const { idsByProvider: visionIdsByProvider, loaded: visionLoaded } = useVisionModelIds();
  // Same authoritative-union treatment for the AGENT rows the server marks
  // `needsTools` (Creative Director treatment/plan, autofixer, CoS tasks, feature
  // agents, …). Ungated: this table always lists those rows, so there is no
  // "page that merely contains a non-agent picker" case to spare the scan for.
  const { idsByProvider: toolUseIdsByProvider, loaded: toolUseLoaded } = useToolUseModelIds();

  const setRowEditing = (id, open, focus) => {
    focusRequest.current = focus ? { id, focus } : null;
    setEditing((prev) => ({ ...prev, [id]: open }));
  };

  // Move focus into the freshly mounted controls or back to the summary
  // button once the row has re-rendered.
  useEffect(() => {
    const request = focusRequest.current;
    if (!request) return;
    focusRequest.current = null;
    const rows = document.querySelectorAll('[data-assignment-row]');
    const row = Array.from(rows).find((node) => node.dataset.assignmentRow === request.id);
    row?.querySelector(request.focus === 'controls' ? 'select, input' : 'button')?.focus();
  }, [editing]);

  const load = useCallback(async () => {
    setLoading(true);
    await getAiAssignments({ silent: true })
      .then((next) => {
        setData(next);
        // A row that is open keeps what was picked in it.
        const closed = (next.assignments || []).map((entry) => entry.id).filter((id) => !editingNow.current[id]);
        setDrafts((prev) => reconcileDrafts(prev, next.assignments, closed));
        setLoadError(null);
      })
      .catch(setLoadError)
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  const areas = useMemo(
    () => ['all', ...Array.from(new Set((data.assignments || []).map((entry) => entry.area))).sort()],
    [data.assignments]
  );

  const assignmentTypes = useMemo(
    () => ['all', ...Array.from(new Set((data.assignments || []).map((entry) => entry.assignmentType))).filter(Boolean).sort()],
    [data.assignments]
  );

  // A stale shared link naming an area/type that no longer exists falls back to
  // "all" rather than silently filtering to an empty table the select can't show.
  const area = areas.includes(areaParam) ? areaParam : 'all';
  const assignmentType = assignmentTypes.includes(typeParam) ? typeParam : 'all';

  const sourceProviders = useMemo(() => {
    const assigned = new Set((data.assignments || []).map((entry) => entry.providerId).filter(Boolean));
    const byId = new Map(data.providers.map((provider) => [provider.id, provider]));
    return Array.from(assigned, (id) => byId.get(id) || { id, name: id });
  }, [data.assignments, data.providers]);

  const sourceModels = useMemo(() => Array.from(new Set(
    (data.assignments || [])
      .filter((entry) => entry.providerId === fromProvider && entry.model)
      .map((entry) => entry.model)
  )).sort(), [data.assignments, fromProvider]);

  const targetProvider = data.providers.find((provider) => provider.id === toProvider);
  const targetModels = effortAwareModelOptions(targetProvider, '');

  const bulkTargets = useMemo(() => {
    if (!fromProvider || !toProvider) return [];
    return (data.assignments || []).filter((entry) => {
      const modelCompatible = !toModel || (
        entry.modelFilter === 'vision'
          ? assignmentModelOptions(entry, data.providers, toProvider, visionIdsByProvider).includes(toModel)
          : targetModels.includes(toModel)
      );
      return entry.editable !== false &&
        entry.providerEditable !== false &&
        entry.providerId === fromProvider &&
        (!fromModel || entry.model === fromModel) &&
        assignmentProviderOptions(entry, data.providers).some((option) => option.id === toProvider) &&
        modelCompatible;
    });
  }, [data.assignments, data.providers, fromModel, fromProvider, targetModels, toModel, toProvider, visionIdsByProvider]);

  // Everything except the provider chips, so the chip counts describe what the
  // OTHER filters left behind (faceted-filter behaviour) instead of a global
  // total that stops matching the table the moment you type in the search box.
  const preProviderFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data.assignments || []).filter((entry) => {
      if (area !== 'all' && entry.area !== area) return false;
      if (assignmentType !== 'all' && entry.assignmentType !== assignmentType) return false;
      if (!q) return true;
      return [
        entry.area,
        entry.assignmentType,
        entry.label,
        entry.source,
        entry.providerId,
        entry.model,
        entry.notes,
      ].some((value) => String(value || '').toLowerCase().includes(q));
    });
  }, [area, assignmentType, data.assignments, query]);

  const needsAttention = useCallback(
    (entry) => providerState(data.providers, entry.providerId, entry) !== 'ok',
    [data.providers]
  );
  const anyNeedsAttention = (data.assignments || []).some(needsAttention);
  // A link kept after the last affected row was fixed shows everything.
  const activeProviderFilter = providerFilter === NEEDS_ATTENTION && !anyNeedsAttention ? '' : providerFilter;

  const filtered = useMemo(() => {
    if (!activeProviderFilter) return preProviderFiltered;
    if (activeProviderFilter === NEEDS_ATTENTION) return preProviderFiltered.filter(needsAttention);
    return preProviderFiltered.filter((entry) => (
      activeProviderFilter === UNSET_PROVIDER ? !entry.providerId : entry.providerId === activeProviderFilter
    ));
  }, [preProviderFiltered, activeProviderFilter, needsAttention]);

  const providerCounts = useMemo(() => {
    const counts = {};
    for (const entry of preProviderFiltered) {
      const id = entry.providerId || UNSET_PROVIDER;
      counts[id] = (counts[id] || 0) + 1;
    }
    // Keep the active chip on screen even when the other filters zero it out —
    // otherwise clicking Search strands the selection with no way to clear it.
    if (activeProviderFilter && activeProviderFilter !== NEEDS_ATTENTION) counts[activeProviderFilter] ??= 0;
    return counts;
  }, [preProviderFiltered, activeProviderFilter]);

  const providerTabs = useMemo(() => ([
    { id: '', label: 'All', count: preProviderFiltered.length },
    ...(anyNeedsAttention
      ? [{ id: NEEDS_ATTENTION, label: 'Needs attention', count: preProviderFiltered.filter(needsAttention).length }]
      : []),
    ...Object.entries(providerCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([id, count]) => ({
        id,
        label: id === UNSET_PROVIDER ? 'Default / unset' : listedProviderName(data.providers, data.assignments, id),
        count,
      })),
  ]), [anyNeedsAttention, data.assignments, data.providers, needsAttention, preProviderFiltered, providerCounts]);

  const hasUnsavedDrafts = (data.assignments || []).some((entry) => drafts[entry.id] && !sameDraft(entry, drafts[entry.id]));
  const anySaving = Object.values(saving).some(Boolean);
  const routeGuard = useUnsavedChangesGuard(hasUnsavedDrafts && !bulkSaving && !anySaving);

  const setDraft = (id, patch) => {
    setDrafts((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), ...patch } }));
  };

  const saveEntry = async (entry) => {
    const draft = drafts[entry.id] || getDraft(entry);
    setSaving((prev) => ({ ...prev, [entry.id]: true }));
    const next = await updateAiAssignment(entry.id, {
      providerId: draft.providerId || null,
      model: draft.model || null,
      effort: draft.effort || null,
    }, { silent: true }).catch((err) => {
      toast.error(`Save failed: ${err.message}`);
      return null;
    });
    setSaving((prev) => ({ ...prev, [entry.id]: false }));
    if (!next) return;
    setData(next);
    setDrafts((prev) => reconcileDrafts(prev, next.assignments, [entry.id]));
    setRowEditing(entry.id, false, 'summary');
    toast.success('AI assignment saved');
  };

  const runBulkMigration = async () => {
    if (!confirmBulk || bulkSaving || bulkTargets.length === 0) return;
    setBulkSaving(true);
    let latest = data;
    const savedIds = [];
    const errors = new Set();
    for (const entry of bulkTargets) {
      const nextModel = entry.modelEditable === false
        ? (entry.model || '')
        : (toModel || (entry.modelFilter === 'vision'
          ? assignmentDefaultModel(entry, data.providers, toProvider, visionIdsByProvider)
          : ''));
      const next = await updateAiAssignment(entry.id, {
        providerId: toProvider,
        model: nextModel || null,
        ...(entry.effortEditable ? { effort: toEffort || null } : {}),
      }, { silent: true }).catch((error) => {
        if (!error.toasted) errors.add(error.message);
        return null;
      });
      if (next) {
        latest = next;
        savedIds.push(entry.id);
      }
    }
    setData(latest);
    setDrafts((prev) => reconcileDrafts(prev, latest.assignments, savedIds));
    setEditing((prev) => ({ ...prev, ...Object.fromEntries(savedIds.map((id) => [id, false])) }));
    setBulkSaving(false);
    setConfirmBulk(false);
    const result = `Replaced ${savedIds.length} of ${bulkTargets.length} assignments`;
    if (savedIds.length === bulkTargets.length) toast.success(result);
    else if (errors.size) toast.error(`${result}. ${bulkTargets.length - savedIds.length} failed: ${[...errors].join('; ')}`);
  };

  if (loading && !data.assignments?.length) {
    return <div className="text-sm text-port-text-muted">Loading AI assignments...</div>;
  }

  if (loadError && !loading) return <ListLoadError what="AI assignments" error={loadError} onRetry={load} />;

  // Both layouts render from these parts so draft state, handlers and ids
  // never diverge; `isLg` picks exactly one tree, keeping label ids unique.
  const rowParts = (entry) => {
    const draft = drafts[entry.id] || getDraft(entry);
    const selectedProvider = data.providers.find((p) => p.id === (draft.providerId || data.activeProvider));
    const providerOptions = assignmentProviderOptions(entry, data.providers);
    const modelOptions = assignmentModelOptions(entry, data.providers, draft.providerId, visionIdsByProvider);
    const dirty = !sameDraft(entry, draft);
    const providerLabel = rowProviderName(data.providers, entry, draft.providerId);
    const rowLabel = `${entry.label} (${entry.area})`;
    const providerWarning = (
      <ProviderStateWarning
        state={providerState(data.providers, draft.providerId, entry)}
        usesDefault={entry.missingProviderUsesDefault}
      />
    );
    // Agent rows: mark each model option and warn when the EFFECTIVE
    // model isn't a recognized tool-caller. Same server flag, same
    // helper, same copy as the Creative Director drawer — which links
    // here, so the pin it warns about must not be silently editable.
    const { annotate: annotateToolUse, effectiveModel, incapable: toolIncapable } =
      assignmentToolUseState(entry, selectedProvider, draft.model, toolUseIdsByProvider, toolUseLoaded);
    // Choosing a provider seeds its default model; for a vision row
    // that seed is only correct once the capability scan has settled.
    // Picking during it leaves a blank model pin, which the evaluator
    // resolves to the provider's own (possibly text-only) default.
    const visionUnknown = entry.modelFilter === 'vision' && !visionLoaded;
    const open = dirty || editing[entry.id];
    if (!open) {
      const canEdit = entry.editable !== false;
      const showEffort = entry.effortEditable && effortOptionsFor(selectedProvider, draft.model || selectedProvider?.defaultModel).length > 0;
      return {
        rowLabel,
        provider: (
          <>
            {canEdit ? (
              <button
                type="button"
                onClick={() => setRowEditing(entry.id, true, 'controls')}
                aria-label={`${providerLabel} — edit ${rowLabel}`}
                className="max-w-full min-h-[36px] pointer-coarse:min-h-11 rounded border border-port-border bg-port-card px-2 py-1.5 text-left text-sm text-port-text hover:border-port-accent"
              >
                {providerLabel}
              </button>
            ) : <div className="text-sm text-port-text/85 py-2">{providerLabel}</div>}
            {providerWarning}
          </>
        ),
        model: (
          <>
            <div className="text-sm text-port-text/85 py-2">{draft.model || 'Default'}</div>
            {toolIncapable && (
              <ToolUseWarning model={effectiveModel} isProviderDefault={!draft.model} className="mt-1.5">
                <Link to="/models/llms?source=recommended" className="underline hover:text-port-warning/80">Browse models</Link>.
              </ToolUseWarning>
            )}
          </>
        ),
        effort: showEffort
          ? <div className="text-sm text-port-text/85 py-2">{draft.effort || 'Default'}</div>
          : <span className="text-sm text-port-text-subtle">—</span>,
        action: canEdit ? null : <span className="text-xs text-port-text-subtle">Read only</span>,
      };
    }
    const provider = (
      <>
        {entry.providerEditable === false ? (
          <div className="text-sm text-port-text/85 py-2">{providerLabel}</div>
        ) : (
          // Provider-only: this row's model cell is a select OR a
          // free-text pin depending on what the entry's filter left
          // to offer, and its effort lives in a third cell.
          <ProviderModelSelector
            compact
            label={`Provider for ${entry.label}`}
            providers={providerOptions}
            knownProviders={data.providers}
            selectedProviderId={draft.providerId}
            disabled={visionUnknown}
            onProviderChange={(nextProviderId) => {
              // Vision-filtered rows (e.g. Scene evaluation) seed the
              // first eligible VLM when the provider default is text-only.
              const nextDefault = assignmentDefaultModel(entry, data.providers, nextProviderId, visionIdsByProvider);
              setDraft(entry.id, { providerId: nextProviderId, model: entry.modelEditable === false ? draft.model : nextDefault, effort: '' });
            }}
            emptyProviderOption={entry.providerPlaceholder || 'Default / unset'}
            // A composed route is not in `providerOptions`, so the
            // seeding above resolves to a blank model and the row runs
            // the service's own default. On a vision row that default
            // may be text-only, so composing is offered only where a
            // blank model pin is safe.
            compose={entry.providerOptions == null && entry.modelFilter !== 'vision' && entry.modelEditable !== false}
            composeMethods={entry.providerTypes}
          />
        )}
        {providerWarning}
      </>
    );
    const model = (
      <>
        {entry.modelEditable === false ? (
          <div className="text-sm text-port-text/85 py-2">{draft.model || 'Default'}</div>
        ) : modelOptions.length > 0 ? (
          <FormField label={`Model for ${entry.label}`} labelClassName="sr-only">
            <select
              value={draft.model}
              onChange={(e) => setDraft(entry.id, {
                model: e.target.value,
                effort: effortSurvivingModel(selectedProvider, e.target.value, draft.effort),
              })}
              aria-label={`Model for ${entry.label}`}
              className="w-full bg-port-card border border-port-border rounded px-2 py-2 text-sm text-port-text"
            >
              <option value="">Default / auto</option>
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {annotateToolUse
                    ? withToolUseOptionLabel(m, m, selectedProvider, toolUseIdsByProvider)
                    : m}
                </option>
              ))}
            </select>
          </FormField>
        ) : (
          <FormField label={`Model for ${entry.label}`} labelClassName="sr-only">
            <input
              value={draft.model}
              onChange={(e) => setDraft(entry.id, { model: e.target.value })}
              placeholder="Default / auto"
              aria-label={`Model for ${entry.label}`}
              className="w-full bg-port-card border border-port-border rounded px-2 py-2 text-sm text-port-text placeholder:text-port-text-subtle"
            />
          </FormField>
        )}
        {toolIncapable && (
          <ToolUseWarning model={effectiveModel} isProviderDefault={!draft.model} className="mt-1.5">
            <Link to="/models/llms?source=recommended" className="underline hover:text-port-warning/80">Browse models</Link>.
          </ToolUseWarning>
        )}
      </>
    );
    const effort = (
      <>
        {entry.effortEditable && effortOptionsFor(selectedProvider, draft.model || selectedProvider?.defaultModel).length > 0 ? (
          <EffortSelect
            provider={selectedProvider}
            model={draft.model || selectedProvider?.defaultModel}
            value={draft.effort}
            onChange={(effort) => setDraft(entry.id, { effort })}
            label={`Effort for ${entry.label}`}
            labelClassName="sr-only"
            className="w-full bg-port-card border border-port-border rounded px-2 py-2 text-sm text-port-text"
          />
        ) : (
          <span className="text-sm text-port-text-subtle">—</span>
        )}
      </>
    );
    const action = (
      <>
        {entry.editable === false ? (
          <span className="text-xs text-port-text-subtle">Read only</span>
        ) : (
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setRowEditing(entry.id, false, 'summary')}
              disabled={dirty || saving[entry.id]}
              className="px-2.5 py-1.5 text-xs text-port-text-muted hover:text-port-text disabled:opacity-50"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => saveEntry(entry)}
              disabled={!dirty || saving[entry.id] || confirmBulk}
              className="port-studio-btn port-studio-btn-primary gap-1.5"
            >
              <Save size={12} />
              {saving[entry.id] ? 'Saving' : 'Save'}
            </button>
          </div>
        )}
      </>
    );
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || dirty || saving[entry.id]) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      setRowEditing(entry.id, false, 'summary');
    };
    return { rowLabel, provider, model, effort, action, onKeyDown };
  };

  return (
    <div className="min-w-0 space-y-5">
      <UnsavedChangesConfirm
        guard={routeGuard}
        question="Discard your unsaved AI assignment edits and leave?"
        label="Discard unsaved AI assignment edits"
        onDiscard={() => {
          setDrafts(Object.fromEntries((data.assignments || []).map((entry) => [entry.id, getDraft(entry)])));
          routeGuard.proceed();
        }}
      />
      <div className="flex min-w-0 flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-port-text/85">
            <Bot size={18} className="text-port-accent" />
            <div>
              <h2 className="text-lg font-semibold">AI Assignments</h2>
              <p className="mt-0.5 text-sm text-port-text-muted">Manage persisted feature, workflow, and scheduled-task assignments.</p>
            </div>
          </div>
          <TabPills
            tabs={providerTabs}
            activeTab={activeProviderFilter}
            // Re-clicking the active chip clears the filter, so the row needs no
            // separate "clear" affordance beyond the All chip.
            onChange={(id) => setProviderFilter(id === activeProviderFilter ? '' : id)}
            variant="filter"
            size="sm"
            ariaLabel="Filter by provider"
            className="mt-2 max-w-full"
          />
        </div>

        <div className="w-full min-w-0 max-w-full shrink-0 bg-port-card border border-port-border rounded-lg p-3 space-y-2 xl:w-[720px]">
          <div className="text-xs font-medium uppercase tracking-wide text-port-text-muted">Replace assignments</div>
          <fieldset disabled={confirmBulk} className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto_1fr_1fr]">
            <div className="min-w-0 flex-1">
              {/* No compose on either half. "From" names a provider some
                  assignment is ALREADY pinned to, which a route built here by
                  definition is not; "to" is matched against
                  `assignmentProviderOptions`, which lists presets only — a
                  composite would match no row and leave Replace disabled with
                  nothing on screen to explain it. */}
              <ProviderModelSelector
                compact
                label="Replace from provider"
                providers={sourceProviders}
                knownProviders={data.providers}
                selectedProviderId={fromProvider}
                onProviderChange={(id) => { setFromProvider(id); setFromModel(''); }}
                emptyProviderOption="From provider"
                compose={false}
              />
            </div>
            <FormField label="Replace from model" labelClassName="sr-only" className="min-w-0">
              <select
                value={fromModel}
                onChange={(e) => setFromModel(e.target.value)}
                aria-label="Replace from model"
                disabled={!fromProvider}
                className="w-full min-w-0 bg-port-bg border border-port-border rounded px-2 py-2 text-sm text-port-text disabled:opacity-50"
              >
                <option value="">Any model</option>
                {sourceModels.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </FormField>
            <div className="hidden sm:flex items-center justify-center text-port-text-muted">
              <ArrowRight size={16} />
            </div>
            <div className="min-w-0 flex-1">
              <ProviderModelSelector
                compact
                label="Replace with provider"
                providers={data.providers}
                knownProviders={data.providers}
                selectedProviderId={toProvider}
                onProviderChange={(id) => { setToProvider(id); setToModel(''); setToEffort(''); }}
                emptyProviderOption="To provider"
                compose={false}
              />
            </div>
            <FormField label="Replace with model" labelClassName="sr-only" className="min-w-0">
              <select
                value={toModel}
                onChange={(e) => { setToModel(e.target.value); setToEffort(''); }}
                aria-label="Replace with model"
                disabled={!toProvider}
                className="w-full min-w-0 bg-port-bg border border-port-border rounded px-2 py-2 text-sm text-port-text disabled:opacity-50"
              >
                <option value="">Default model</option>
                {targetModels.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </FormField>
          </fieldset>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
            <fieldset disabled={confirmBulk} className="min-w-0">
              <EffortSelect
                provider={targetProvider}
                model={toModel || targetProvider?.defaultModel}
                value={toEffort}
                onChange={setToEffort}
                label="Target effort"
                labelClassName="sr-only"
                fieldClassName="min-w-0 sm:w-48"
                className="w-full bg-port-bg border border-port-border rounded px-2 py-2 text-sm text-port-text"
              />
            </fieldset>
            {confirmBulk ? (
              <ConfirmButtonPair
                prompt={`Replace ${bulkTargets.length} matching ${bulkTargets.length === 1 ? 'assignment' : 'assignments'} across this install with ${providerName(data.providers, toProvider)} (${toModel || 'default model'})?`}
                confirmText="Confirm replace"
                onConfirm={runBulkMigration}
                onCancel={() => setConfirmBulk(false)}
                busy={bulkSaving}
                busyText="Replacing..."
                className="min-w-0 flex-wrap break-words"
              />
            ) : (
              <button
                type="button"
                onClick={() => setConfirmBulk(true)}
                disabled={bulkTargets.length === 0 || Object.values(saving).some(Boolean)}
                className="port-btn port-btn-primary shrink-0"
              >
                Replace all matches
              </button>
            )}
          </div>
          <p className="text-xs text-port-text-muted">
            {fromProvider && toProvider ? `${bulkTargets.length} compatible match${bulkTargets.length === 1 ? '' : 'es'}. ` : ''}
            Match every persisted assignment on a provider, optionally narrow by model, then point compatible assignments to the new provider and model. Effort applies to scheduled assignments that persist it.
          </p>
        </div>
      </div>

      <div className="flex flex-col lg:flex-row gap-2">
        <SearchField
          label="Search assignments"
          placeholder="Search assignments"
          value={query}
          onChange={setQuery}
          results={filtered.length}
          className="flex-1"
        />
        <FormField label="Filter by area" labelClassName="sr-only" className="contents">
          <select value={area} onChange={(e) => setArea(e.target.value)} aria-label="Filter by area" className="bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-port-text">
            {areas.map((a) => <option key={a} value={a}>{a === 'all' ? 'All areas' : a}</option>)}
          </select>
        </FormField>
        <FormField label="Filter by assignment type" labelClassName="sr-only" className="contents">
          <select value={assignmentType} onChange={(e) => setAssignmentType(e.target.value)} aria-label="Filter by assignment type" className="bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-port-text">
            {assignmentTypes.map((type) => <option key={type} value={type}>{type === 'all' ? 'All assignment types' : type}</option>)}
          </select>
        </FormField>
        <button type="button" onClick={load} disabled={loading} className="flex items-center justify-center gap-1.5 px-3 py-2 bg-port-border hover:bg-port-border/80 text-sm text-port-text rounded">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      {isLg ? (
      <div className="overflow-x-auto border border-port-border rounded-lg">
        <table className="min-w-full divide-y divide-port-border">
          <caption className="sr-only">AI model assignments</caption>
          <thead className="bg-port-card">
            <tr className="text-left text-xs uppercase tracking-wide text-port-text-muted">
              <th scope="col" className="px-3 py-2 font-medium">Area</th>
              <th scope="col" className="px-3 py-2 font-medium min-w-[220px]">Assignment</th>
              <th scope="col" className="px-3 py-2 font-medium min-w-[210px]">Provider</th>
              <th scope="col" className="px-3 py-2 font-medium min-w-[220px]">Model</th>
              <th scope="col" className="px-3 py-2 font-medium min-w-[130px]">Effort</th>
              <th scope="col" className="px-3 py-2 font-medium min-w-[160px]">Source</th>
              <th scope="col" className="px-3 py-2 font-medium w-[90px]"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-port-border bg-port-bg">
            {filtered.map((entry) => {
              const { rowLabel, provider, model, effort, action, onKeyDown } = rowParts(entry);
              return (
                <tr key={entry.id} data-assignment-row={entry.id} onKeyDown={onKeyDown} className="align-top">
                  <td className="px-3 py-3 text-sm text-port-text/85 whitespace-nowrap">
                    <div>{entry.area}</div>
                    <div className="mt-1 text-xs text-port-text-subtle">{entry.assignmentType}</div>
                  </td>
                  <td className="px-3 py-3">
                    <div className="text-sm text-port-text">{entry.label}</div>
                    {entry.notes && <div className="mt-1 text-xs text-port-text-muted">{entry.notes}</div>}
                  </td>
                  <td className="px-3 py-3">{provider}</td>
                  <td className="px-3 py-3">{model}</td>
                  <td className="px-3 py-3">{effort}</td>
                  <td className="px-3 py-3 text-xs text-port-text-muted">
                    <div className="break-all">{entry.source}</div>
                    {entry.link && (
                      <Link to={entry.link} aria-label={`Open ${rowLabel}`} className="inline-block mt-1 text-port-accent hover:underline">Open</Link>
                    )}
                  </td>
                  <td className="px-3 py-3 text-right">{action}</td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan="7" className="px-3 py-8 text-center text-sm text-port-text-muted">No assignments match the current filters.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      ) : (
      <div className="space-y-3">
        {filtered.map((entry) => {
          const { rowLabel, provider, model, effort, action, onKeyDown } = rowParts(entry);
          const caption = 'mb-1 text-xs uppercase tracking-wide text-port-text-muted';
          // A group named by its caption gives read-only text and the em dash a field name; table cells get theirs from column headers.
          const field = (name, body) => (
            <div role="group" aria-labelledby={`cap-${name}-${entry.id}`}>
              <div id={`cap-${name}-${entry.id}`} className={caption}>{name}</div>
              {body}
            </div>
          );
          return (
            <div key={entry.id} data-assignment-row={entry.id} onKeyDown={onKeyDown} className="bg-port-card border border-port-border rounded-lg p-3 space-y-3">
              <div className="min-w-0">
                <div className="text-sm text-port-text">{entry.label}</div>
                <div className="mt-0.5 text-xs text-port-text-muted">{entry.area} · {entry.assignmentType}</div>
                {entry.notes && <div className="mt-1 text-xs text-port-text-muted">{entry.notes}</div>}
              </div>
              {field('Provider', provider)}
              {field('Model', model)}
              {entry.effortEditable && field('Effort', effort)}
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 text-xs text-port-text-muted break-all">{entry.source}</div>
                {entry.link && (
                  <Link to={entry.link} aria-label={`Open ${rowLabel}`} className="inline-flex min-h-[44px] shrink-0 items-center px-2 text-sm text-port-accent hover:underline">Open</Link>
                )}
              </div>
              <div className="flex justify-end">{action}</div>
            </div>
          );
        })}
        {filtered.length === 0 && (
          <div className="border border-port-border rounded-lg px-3 py-8 text-center text-sm text-port-text-muted">No assignments match the current filters.</div>
        )}
      </div>
      )}
    </div>
  );
}
