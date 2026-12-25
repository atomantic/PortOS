/**
 * FableLoom index — branching narratives.
 *
 * Lists every loom (a branching-narrative story: episodes of scene graphs a
 * reader plays through by chatting intents) and creates new ones. The list
 * endpoint returns summaries (counts, not the episode graphs); the heavy
 * visual editor lives at /fableloom/:loomId/:episodeId.
 */

import { sortByLabel } from '../lib/sortByLabel.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from '../lib/router/index.js';
import { Plus, Sparkles, Trash2, Waypoints } from '../components/icons';
import PageHeader from '../components/PageHeader';
import ProviderModelSelector from '../components/ProviderModelSelector';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import SyncToPeerButton from '../components/sharing/SyncToPeerButton';
import { FormField } from '../components/ui/FormField.jsx';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import Pill from '../components/ui/Pill';
import { useAsyncAction } from '../hooks/useAsyncAction';
import useListResource from '../hooks/useListResource';
import useSocketListResource from '../hooks/useSocketListResource';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import useProviderModels from '../hooks/useProviderModels';
import toast from '../components/ui/Toast';
import { timeAgo } from '../lib/formatters';
import { effectiveModelFor, effortAwareModelOptions } from '../lib/providers/providerModels';
import { fieldClass, labelClass } from '../components/fableloom/fieldStyles';
import { LOOM_FORMATS, isTeleplayFormat, loomFormatLabel } from '../components/fableloom/loomFormats';
import { createLoom, deleteLoom, generateLoomSeriesPlan, listLooms } from '../services/apiFableLoom.js';
import { listPipelineSeriesNames } from '../services/apiNavNames.js';
import { listUniverseNames } from '../services/apiUniverseBuilder.js';
import { FABLELOOM_PARTICIPATION_MODES } from '../../../server/lib/fableLoom/fableLoomParticipation.js';

const emptyForm = () => ({
  name: '', logline: '', premise: '', styleNotes: '', format: 'prose',
  participationMode: 'helper', audienceCommunicationMedium: '', universeId: '', seriesId: '',
});

const LOOM_EVENTS = ['fableloom:changed'];

export default function FableLoom() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const incomingUniverseId = (searchParams.get('universeId') || '').trim();
  const fetchLooms = useCallback(() => listLooms({ silent: true }), []);
  const loomsResource = useSocketListResource(fetchLooms, { events: LOOM_EVENTS });
  const { items: looms, setItems: setLooms } = loomsResource;
  const fetchUniverses = useCallback(() => listUniverseNames({ silent: true }), []);
  const universesResource = useListResource(fetchUniverses);
  const fetchSeries = useCallback(() => listPipelineSeriesNames({ silent: true }), []);
  const seriesResource = useListResource(fetchSeries);
  const universes = universesResource.items;
  const series = seriesResource.items;
  const [showForm, setShowForm] = useState(() => Boolean(incomingUniverseId));
  const [form, setForm] = useState(() => ({ ...emptyForm(), universeId: incomingUniverseId }));
  const [planRoute, setPlanRoute] = useState({ providerId: '', model: '', effort: '' });

  // When launched from Start a Story with ?universeId=, open the new-loom form
  // and preselect that universe.
  useEffect(() => {
    if (!incomingUniverseId) return;
    setForm((prev) => ({ ...prev, universeId: incomingUniverseId }));
    setShowForm(true);
  }, [incomingUniverseId]);
  const { providers, loading: providersLoading } = useProviderModels({
    allowDefault: true, enabled: showForm, silent: true, withEffort: true,
  });
  const del = useConfirmDelete();

  const universeNames = useMemo(() => new Map(universes.map((u) => [u.id, u.name])), [universes]);
  const seriesNames = useMemo(() => new Map(series.map((s) => [s.id, s.name])), [series]);

  const unresolvedUniverseState = !form.universeId || (universesResource.state === 'ready' && universeNames.has(form.universeId))
    ? null
    : universesResource.state === 'loading'
      ? 'loading'
      : universesResource.state === 'error'
        ? 'error'
        : 'missing';

  const planProvider = providers.find((provider) => provider.id === planRoute.providerId);
  const planRouteBody = {
    ...(planRoute.providerId ? { providerId: planRoute.providerId } : {}),
    ...(planRoute.model ? { model: planRoute.model } : {}),
    ...(planRoute.effort ? { effort: planRoute.effort } : {}),
  };

  const [runCreate, creating] = useAsyncAction(async (draftPlan = false) => {
    const loom = await createLoom({
      name: form.name.trim(),
      logline: form.logline,
      premise: form.premise,
      styleNotes: form.styleNotes,
      format: form.format,
      participationMode: form.participationMode,
      audienceCommunicationMedium: form.participationMode === 'helper' ? form.audienceCommunicationMedium.trim() : '',
      universeId: form.universeId || null,
      seriesId: form.seriesId || null,
    }, { silent: true });
    if (draftPlan) {
      const generated = await generateLoomSeriesPlan(loom.id, planRouteBody, { silent: true })
        .catch((error) => {
          toast.error(`Loom created, but plan drafting failed: ${error.message}`);
          return null;
        });
      if (generated) toast.success('Loom created with a full series-plan draft');
    }
    navigate(`/fableloom/${loom.id}/plan`);
  }, { errorMessage: 'Could not create the loom' });

  const canCreate = Boolean(
    !creating
    && !unresolvedUniverseState
    && form.name.trim()
    && (form.participationMode !== 'helper' || form.audienceCommunicationMedium.trim()),
  );

  const handleCreate = (event) => {
    event.preventDefault();
    if (!canCreate) return;
    runCreate(event.nativeEvent.submitter?.value === 'draft');
  };

  const handleDelete = async (id) => {
    const ok = await deleteLoom(id).then(() => true).catch(() => false);
    if (ok) setLooms((prev) => prev.filter((l) => l.id !== id));
    del.cancelDelete();
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={Waypoints}
        title="FableLoom"
        subtitle="Branching narratives readers play through by chatting their intents — every episode is a graph of scenes with multiple endings."
        actions={(
          <button
            type="button"
            onClick={() => setShowForm((v) => !v)}
            className="port-btn port-btn-primary flex gap-1.5"
          >
            <Plus size={15} /> New loom
          </button>
        )}
      />
      <div className="flex-1 min-h-0 overflow-auto p-4 space-y-6">
        {showForm && (
          <form onSubmit={handleCreate} className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
            <div className="grid gap-3 md:grid-cols-2">
              <FormField label="Name" labelClassName={labelClass}>
                <input
                  className={fieldClass}
                  value={form.name}
                  onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="e.g. The Hollow Crown"
                  required
                />
              </FormField>
              <FormField label="Logline" labelClassName={labelClass}>
                <input
                  className={fieldClass}
                  value={form.logline}
                  onChange={(e) => setForm((p) => ({ ...p, logline: e.target.value }))}
                  placeholder="One sentence of premise"
                />
              </FormField>
              <FormField label="Scene format" labelClassName={labelClass}>
                <select
                  className={fieldClass}
                  value={form.format}
                  onChange={(e) => setForm((p) => ({ ...p, format: e.target.value }))}
                >
                  {LOOM_FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                </select>
              </FormField>
              <FormField label="Audience role" labelClassName={labelClass}>
                <select
                  className={fieldClass}
                  value={form.participationMode}
                  onChange={(e) => setForm((p) => ({ ...p, participationMode: e.target.value }))}
                >
                  {FABLELOOM_PARTICIPATION_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {mode === 'helper' ? 'Audience helps the protagonist' : 'Audience acts as the protagonist'}
                    </option>
                  ))}
                </select>
              </FormField>
              {form.participationMode === 'helper' && (
                <FormField label="Audience communication medium" labelClassName={labelClass}>
                  <textarea
                    rows={2}
                    className={fieldClass}
                    value={form.audienceCommunicationMedium}
                    onChange={(e) => setForm((p) => ({ ...p, audienceCommunicationMedium: e.target.value }))}
                    placeholder="e.g. a cracked field radio the protagonist activates in the opening"
                    required
                  />
                </FormField>
              )}
              <FormField label="Universe (canon + style for AI)" labelClassName={labelClass}>
                <select
                  className={fieldClass}
                  value={form.universeId}
                  aria-invalid={unresolvedUniverseState === 'missing' || unresolvedUniverseState === 'error' || undefined}
                  onChange={(e) => setForm((p) => ({ ...p, universeId: e.target.value }))}
                >
                  <option value="">No universe</option>
                  {unresolvedUniverseState && (
                    <option value={form.universeId} disabled>
                      {unresolvedUniverseState === 'loading'
                        ? `Loading requested universe (${form.universeId})…`
                        : unresolvedUniverseState === 'error'
                          ? `Unverified universe (${form.universeId})`
                          : `Unavailable universe (${form.universeId})`}
                    </option>
                  )}
                  {sortByLabel(universes).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                </select>
                {unresolvedUniverseState === 'loading' && (
                  <p role="status" className="mt-1.5 text-xs text-port-text-muted">
                    Checking requested universe “{form.universeId}”… Choose “No universe” to create without waiting.
                  </p>
                )}
                {unresolvedUniverseState === 'missing' && (
                  <p role="alert" className="mt-1.5 text-xs text-port-error">
                    Requested universe “{form.universeId}” was not found. Choose another universe or “No universe” to continue.
                  </p>
                )}
                {universesResource.state === 'error' && (
                  <ListLoadError what="universes" error={universesResource.error} onRetry={universesResource.retry} className="mt-2" />
                )}
                {unresolvedUniverseState === 'error' && (
                  <p role="status" className="mt-1.5 text-xs text-port-warning">
                    Requested universe “{form.universeId}” could not be verified. Retry loading universes or choose “No universe” to continue.
                  </p>
                )}
              </FormField>
              <FormField label="Part of series (optional)" labelClassName={labelClass}>
                <select
                  className={fieldClass}
                  value={form.seriesId}
                  onChange={(e) => setForm((p) => ({ ...p, seriesId: e.target.value }))}
                >
                  <option value="">Standalone</option>
                  {sortByLabel(series).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                {seriesResource.state === 'error' && (
                  <ListLoadError what="series" error={seriesResource.error} onRetry={seriesResource.retry} className="mt-2" />
                )}
              </FormField>
            </div>
            <FormField label="Premise" labelClassName={labelClass}>
              <textarea
                rows={3}
                className={fieldClass}
                value={form.premise}
                onChange={(e) => setForm((p) => ({ ...p, premise: e.target.value }))}
                placeholder="The setup, stakes, and tone the AI should weave from"
              />
            </FormField>
            <FormField label="Image style notes (appended to every scene render prompt)" labelClassName={labelClass}>
              <textarea
                rows={2}
                className={fieldClass}
                value={form.styleNotes}
                onChange={(e) => setForm((p) => ({ ...p, styleNotes: e.target.value }))}
                placeholder="e.g. painterly, muted palette, storybook illustration"
              />
            </FormField>
            <section className="border-t border-port-border pt-3 space-y-2">
              <div>
                <h2 className="text-sm font-semibold flex items-center gap-1.5">
                  <Sparkles size={14} className="text-port-accent" /> AI series-plan draft
                </h2>
                <p className="text-xs text-port-text-muted mt-1">
                  Optionally draft the complete arc, ordered plot points, and side quests from
                  these story details and the linked universe canon.
                </p>
              </div>
              <ProviderModelSelector
                providers={providers}
                selectedProviderId={planRoute.providerId}
                selectedModel={planRoute.model}
                availableModels={effortAwareModelOptions(planProvider, planRoute.model)}
                onProviderChange={(providerId) => setPlanRoute({ providerId, model: '', effort: '' })}
                onModelChange={(model) => setPlanRoute((current) => ({ ...current, model }))}
                effort={planRoute.effort}
                onEffortChange={(effort) => setPlanRoute((current) => ({ ...current, effort }))}
                label="Plan AI provider"
                disabled={creating || providersLoading}
                modelDisabled={creating || providersLoading}
                loading={providersLoading}
                emptyProviderOption="Default (series-plan stage or active provider)"
                emptyModelOption="Default model"
                alwaysShowModel={!!planRoute.providerId}
              />
              {planProvider ? (
                <p className="text-xs text-port-text-muted">
                  The draft will use {planProvider.name}{effectiveModelFor(planProvider, planRoute.model) ? ` (${effectiveModelFor(planProvider, planRoute.model)})` : ''}.
                </p>
              ) : null}
            </section>
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
              <button
                type="submit"
                value="empty"
                disabled={!canCreate}
                className="px-4 py-2 rounded border border-port-border text-sm hover:border-port-accent disabled:opacity-50"
              >
                {creating ? 'Creating…' : 'Create loom'}
              </button>
              <button
                type="submit"
                value="draft"
                disabled={!canCreate || providersLoading}
                className="port-btn port-btn-primary flex gap-1.5"
              >
                <Sparkles size={14} /> {creating ? 'Creating…' : 'Create & draft plan'}
              </button>
            </div>
          </form>
        )}

        {loomsResource.state === 'loading' ? (
          <PageSkeleton header="none" label="Loading branching narratives" cards={4} sidebar={false} layout="grid" />
        ) : loomsResource.state === 'error' ? (
          <ListLoadError what="branching narratives" error={loomsResource.error} onRetry={loomsResource.retry} />
        ) : looms.length === 0 ? (
          <div className="text-center py-16 border border-dashed border-port-border rounded-lg">
            <Waypoints size={32} className="mx-auto text-port-text-muted mb-3" />
            <p className="text-sm text-port-text-muted">
              No branching narratives yet. Create a loom, shape its series plan, then weave its episodes.
            </p>
            <button
              type="button"
              onClick={() => setShowForm(true)}
              className="port-btn port-btn-primary mt-4 gap-1.5"
            >
              <Plus size={15} /> Create your first loom
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {looms.map((loom) => (
              <div
                key={loom.id}
                className="relative isolate min-w-0 bg-port-card border border-port-border rounded-lg p-4 hover:border-port-accent transition-colors"
              >
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 break-words">
                    <h2 className="font-medium break-words">
                      <Link
                        to={`/fableloom/${loom.id}`}
                        className="after:absolute after:inset-0 after:rounded-lg"
                      >
                        {loom.name}
                      </Link>
                    </h2>
                    {loom.logline && <p className="text-xs text-port-text-muted mt-0.5 line-clamp-2 break-words">{loom.logline}</p>}
                  </div>
                  <div className="relative z-10 flex shrink-0 items-center gap-1">
                    <SyncToPeerButton recordKind="fableLoom" recordId={loom.id} compact />
                    {del.isConfirming(loom.id) ? (
                      <ConfirmButtonPair
                        prompt="Delete?"
                        onConfirm={() => handleDelete(loom.id)}
                        onCancel={del.cancelDelete}
                        largeTouchTargets
                      />
                    ) : (
                      <button
                        type="button"
                        aria-label={`Delete ${loom.name}`}
                        onClick={() => del.requestDelete(loom.id)}
                        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-port-text-muted hover:text-port-error p-1"
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-3 mt-3 text-xs text-port-text-muted flex-wrap">
                  <span>{loom.episodeCount} episode{loom.episodeCount === 1 ? '' : 's'}</span>
                  <span>{loom.sceneCount} scene{loom.sceneCount === 1 ? '' : 's'}</span>
                  <span>{loom.endingCount} ending{loom.endingCount === 1 ? '' : 's'}</span>
                  {universeNames.has(loom.universeId) && (
                    <Pill tone="accent" bordered={false}>{universeNames.get(loom.universeId)}</Pill>
                  )}
                  {seriesNames.has(loom.seriesId) && (
                    <Pill tone="muted">{seriesNames.get(loom.seriesId)}</Pill>
                  )}
                  {loom.participationMode === 'helper' && <Pill tone="accent" bordered={false}>Audience helper</Pill>}
                  {isTeleplayFormat(loom.format) && <Pill tone="muted">{loomFormatLabel(loom.format)}</Pill>}
                  <span className="ml-auto">{timeAgo(loom.updatedAt)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
