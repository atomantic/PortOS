/**
 * Pipeline page — series index.
 *
 * Lists existing production series and lets the user create new ones. Each
 * series is the long-lived parent for a set of issues/episodes that share a
 * bible (logline, premise, characters, world ref, style). Clicking a series
 * drills into its detail page where issues are created and managed.
 */

import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import useSocketListResource from '../hooks/useSocketListResource';
import { useSocketResource } from '../hooks/useSocketResource';
import { Link, Navigate, useNavigate, useSearchParams } from '../lib/router/index.js';
import { Plus, Workflow as WorkflowIcon, Trash2, Loader2, Globe2, FileInput, Sparkles, BookOpen, Waypoints } from '../components/icons';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import PageSkeleton from '../components/ui/PageSkeleton';
import toast from '../components/ui/Toast';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import ListLoadError from '../components/ui/ListLoadError';
import ImageThumb from '../components/ui/ImageThumb';
import ShareToButton from '../components/sharing/ShareToButton';
import SyncToPeerButton from '../components/sharing/SyncToPeerButton';
import OriginBadge from '../components/sharing/OriginBadge';
import SyncBadge from '../components/sync/SyncBadge';
import { useSyncIntegrity, syncBadgeStatus } from '../hooks/useSyncIntegrity';
import { listLooms } from '../services/apiFableLoom.js';
import {
  listPipelineSeriesSummaries,
  createPipelineSeries,
  deletePipelineSeries,
  generateSeriesTitleLogo,
  generateSeriesConcepts,
} from '../services/apiPipeline.js';
import {
  listUniverseNames,
  getUniverse,
  WORLD_LOGLINE_MAX,
  WORLD_PREMISE_MAX,
  WORLD_STYLE_NOTES_MAX,
} from '../services/apiUniverseBuilder.js';
import { ArcShapePicker, ArcShapeSparkline, getStoryShape } from '../components/pipeline/StoryShapes';
import AuthorPicker from '../components/pipeline/AuthorPicker';
import MoodBoardReferenceStrip from '../components/moodBoard/MoodBoardReferenceStrip';
import { buildImporterLink } from '../lib/importerDeepLink';

const SERIES_EVENTS = ['pipeline-series:changed', 'universe:changed'];
const LOOM_EVENTS = ['fableloom:changed'];

// Roll the loom summaries into a per-series count for the row badge. Looms with
// no seriesId (standalone) and looms pointing at a series that no longer exists
// simply never match a row — the link is a soft ref in both directions.
const countLoomsBySeries = (looms) => {
  const counts = new Map();
  for (const loom of Array.isArray(looms) ? looms : []) {
    if (!loom?.seriesId) continue;
    counts.set(loom.seriesId, (counts.get(loom.seriesId) || 0) + 1);
  }
  return counts;
};

const emptyForm = () => ({
  name: '',
  universeId: '',
  logline: '',
  premise: '',
  styleNotes: '',
  author: '',
  authorId: '',
  shape: null,
  issueCountTarget: '',
});

export default function Pipeline({ tool }) {
  const navigate = useNavigate();
  const fetchSeries = useCallback(() => listPipelineSeriesSummaries({ silent: true }), []);
  const seriesResource = useSocketResource(fetchSeries, { events: SERIES_EVENTS });
  const { data: series, updateData: updateSeries } = seriesResource;
  const fetchUniverses = useCallback(() => listUniverseNames({ silent: true }), []);
  const { data: universes, loading: universesLoading, error: universesError, refetch: retryUniverses } = useSocketResource(fetchUniverses, { events: SERIES_EVENTS });
  // Series badges are optional; a failed loom read leaves the series list
  // usable and exposes its own retry row below.
  const fetchLooms = useCallback(() => listLooms({ silent: true }), []);
  const loomsResource = useSocketListResource(fetchLooms, { events: LOOM_EVENTS });
  const { items: looms } = loomsResource;
  const loomCounts = useMemo(() => countLoomsBySeries(looms), [looms]);

  const sync = useSyncIntegrity('series');
  const [creating, setCreating] = useState(false);
  const [loadingUniverse, setLoadingUniverse] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(emptyForm);
  // Multi-concept ideation (#2180): the generated candidate concepts (kept in
  // memory so the user can switch without regenerating — they also persist in
  // run history server-side). The picked candidate index is the URL source of
  // truth (`?concept=`) so the selection is deep-linkable per convention.
  const [candidates, setCandidates] = useState([]);
  const [searchParams, setSearchParams] = useSearchParams();
  const pickedConcept = (() => {
    const raw = parseInt(searchParams.get('concept'), 10);
    return Number.isInteger(raw) && raw >= 0 && raw < candidates.length ? raw : null;
  })();
  // Live mirror of the selected universe so an in-flight concept-generate can
  // detect a mid-request universe switch (see handleGenerate). Synced from the
  // committed form value — covers every path that changes it (pick, reset, create).
  const universeIdRef = useRef(form.universeId);
  useEffect(() => { universeIdRef.current = form.universeId; }, [form.universeId]);

  // Pull logline/premise/styleNotes from the selected world. Only overwrites
  // form fields that are currently empty so a user who's already typed a
  // logline doesn't lose it when they pick a world afterwards.
  const BIBLE_FIELDS = ['logline', 'premise', 'styleNotes'];

  // Drop any generated candidate concepts + the `?concept=` selection. Called
  // when the universe changes (stale candidates were seeded from the old world)
  // and after a series is created.
  const clearCandidates = () => {
    setCandidates([]);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('concept');
      return next;
    }, { replace: true });
  };

  const worldRequestRef = useRef(0);
  const handleWorldChange = async (universeId) => {
    clearCandidates();
    const request = ++worldRequestRef.current;
    setLoadingUniverse(!!universeId);
    setForm((f) => ({ ...f, universeId }));
    if (!universeId) return;
    // Only the selected universe needs a bible; do not hydrate the catalog on mount.
    const w = await getUniverse(universeId, { silent: true }).catch((err) => {
      if (request === worldRequestRef.current) toast.error(err.message || 'Failed to load universe');
      return null;
    });
    if (request !== worldRequestRef.current) return;
    setLoadingUniverse(false);
    if (!w) return;
    setForm((f) => {
      if (f.universeId !== universeId) return f;
      const next = { ...f };
      for (const k of BIBLE_FIELDS) {
        if (!f[k].trim()) next[k] = w[k] || '';
      }
      return next;
    });
  };

  // Invent several distinct candidate concepts (#2180) from the selected
  // universe under the anti-generic banlist, and present them for the user to
  // pick from. The user clicked "Generate" explicitly (satisfies the AI-provider
  // policy). Nothing is applied until they pick a candidate — the rejected ones
  // stay available so they can switch without regenerating.
  const handleGenerate = async () => {
    if (!form.universeId) {
      toast.error('Pick a universe first — the generator uses it as seed material');
      return;
    }
    const requestedUniverseId = form.universeId;
    setGenerating(true);
    const result = await generateSeriesConcepts(requestedUniverseId, {}, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to generate series concepts');
      return null;
    });
    setGenerating(false);
    if (!result) return;
    // The request can outlive the selection: if the user switched universes
    // while it was in flight (which cleared candidates), the arriving batch was
    // seeded from the OLD universe — drop it rather than showing mismatched
    // concepts. `universeIdRef` tracks the live selection race-free.
    if (universeIdRef.current !== requestedUniverseId) return;
    const list = Array.isArray(result.candidates) ? result.candidates : [];
    if (!list.length) {
      toast.error('The generator returned no usable concepts — try again');
      return;
    }
    setCandidates(list);
    // Clear any prior selection — the new batch is unpicked until the user chooses.
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('concept');
      return next;
    }, { replace: true });
    toast.success(
      result.rationale
        ? `${list.length} concepts — ${result.rationale}`
        : `${list.length} concepts ready — pick one to continue`,
    );
  };

  // Apply a picked candidate to the form's story fields (name / logline /
  // premise / shape) and record the selection in the URL (`?concept=`) so it's
  // deep-linkable. An empty field from the LLM keeps the prior value; the shape
  // is applied verbatim (including null) since the concept owns it. styleNotes
  // is left to the universe-pull (world-level aesthetic, not a story choice).
  const applyCandidate = (index) => {
    const concept = candidates[index];
    if (!concept) return;
    setForm((f) => ({
      ...f,
      name: concept.name || f.name,
      logline: concept.logline || f.logline,
      premise: concept.premise || f.premise,
      shape: concept.shape ?? null,
    }));
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('concept', String(index));
      return next;
    }, { replace: true });
  };

  const overLimit = isTextOverLimit(form.premise, WORLD_PREMISE_MAX) || isTextOverLimit(form.styleNotes, WORLD_STYLE_NOTES_MAX);
  const handleCreate = async (e) => {
    e?.preventDefault();
    if (loadingUniverse) return;
    const name = form.name.trim();
    if (!name) {
      toast.error('Series name is required');
      return;
    }
    if (!form.universeId) {
      toast.error('Pick a universe — series must be linked to one');
      return;
    }
    setCreating(true);
    const target = parseInt(form.issueCountTarget, 10);
    const created = await createPipelineSeries({
      name,
      logline: form.logline.trim(),
      premise: form.premise.trim(),
      styleNotes: form.styleNotes.trim(),
      author: form.author.trim(),
      authorId: form.authorId || null,
      universeId: form.universeId,
      issueCountTarget: Number.isFinite(target) && target > 0 ? target : undefined,
      arc: form.shape ? { shape: form.shape } : undefined,
    }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to create series');
      return null;
    });
    setCreating(false);
    if (!created) return;
    // Reactive insert — no full refetch (AGENTS.md convention).
    updateSeries((prev) => [created, ...(prev || []).filter((item) => item.id !== created.id)], { reconcilePending: true });
    setForm(emptyForm());
    clearCandidates();
    setShowForm(false);
    const message = `Created "${created.name}"`;
    if (!created.universeId) {
      toast.success(message);
      return;
    }
    toast.success(({ id }) => (
      <div className="flex flex-wrap items-center gap-2">
        <span>{message}</span>
        <button
          type="button"
          className="pointer-coarse:min-h-11 rounded border border-port-border px-2 py-1 text-port-accent hover:border-port-accent"
          onClick={() => handleDesignTitleLogo(created, id)}
        >
          Design title logo
        </button>
      </div>
    ), { duration: 10000 });
  };

  const handleDesignTitleLogo = async (created, id) => {
    toast.loading(`Designing title logo for "${created.name}"…`, { id });
    try {
      const { series: updated } = await generateSeriesTitleLogo(created.id, undefined, { silent: true });
      updateSeries((prev) => (prev || []).map((s) => (s.id === updated.id ? updated : s)), { reconcilePending: true });
      toast.success(`Title logo designed for "${created.name}"`, { id });
    } catch {
      toast.error(`Could not design the title logo for "${created.name}". You can design it from the series page.`, { id });
    }
  };

  // Carry the in-progress create-form selection into the Importer deep-link:
  // the universe by id (an existing record) and the typed series name (no id
  // yet — it's being created). The importer resolves these into its match-or-
  // create autocomplete so the user doesn't have to retype them.
  const importerHref = useMemo(
    () => buildImporterLink({ universeId: form.universeId, seriesName: form.name }),
    [form.universeId, form.name],
  );

  // Inline delete confirm: the trash button arms the row (one at a time) and an
  // explicit Delete?/Cancel row fires it. Avoids window.confirm (banned per
  // AGENTS.md) and the non-discoverable two-click-arm pattern.
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const handleDelete = (s) => confirmDelete(() => {
    const index = series.findIndex((item) => item.id === s.id);
    const remove = (prev) => (prev || []).filter((x) => x.id !== s.id);
    updateSeries(remove, { reconcilePending: true });
    return deletePipelineSeries(s.id, { silent: true }).then(() => {
      updateSeries(remove, { reconcilePending: true });
    }).catch((err) => {
      toast.error(err.message || 'Delete failed');
      updateSeries((prev) => prev.some((item) => item.id === s.id)
        ? prev
        : prev.toSpliced(index, 0, s), { reconcilePending: true });
    });
  });

  if (tool && series !== null) {
    // Series summaries are ordered by most recently updated.
    const target = series[0]
      ? `/pipeline/series/${encodeURIComponent(series[0].id)}/${tool}`
      : '/pipeline';
    return <Navigate to={target} replace />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={WorkflowIcon}
        title="Series Pipeline"
        subtitle="Each series carries a shared bible — logline, premise, characters, style, optional World — that every issue/episode below inherits into its stage prompts. Pipeline runs an idea seed through prose → comic script + teleplay (text), and hands off to image gen / Creative Director for the visual stages."
        actions={(
          <div className="flex items-center gap-2">
            <Link
              to="/importer"
              className="port-btn port-btn-secondary"
              title="Reverse-engineer an existing manuscript, novel, screenplay, or comic script into a series"
            >
              <FileInput size={16} aria-hidden="true" />
              Import
            </Link>
            <button
              type="button"
              onClick={() => setShowForm((v) => !v)}
              className="port-btn port-btn-primary"
            >
              <Plus size={16} aria-hidden="true" />
              New Series
            </button>
          </div>
        )}
      />
      <div className="flex-1 min-h-0 overflow-auto p-4">

      {showForm && (
        <form onSubmit={handleCreate} className="mb-6 p-4 bg-port-card border border-port-border rounded-lg space-y-3">
          <div className="flex items-start gap-2 text-xs text-gray-400 bg-port-bg border border-port-border rounded p-2.5">
            <FileInput size={14} className="mt-0.5 flex-shrink-0 text-port-accent" aria-hidden="true" />
            <span>
              Already have a manuscript, novel, screenplay, or comic script?{' '}
              <Link to={importerHref} className="text-port-accent hover:underline">
                Import it instead
              </Link>{' '}
              — the importer extracts canon, the arc, and an issue split for you.
              {(form.universeId || form.name.trim())
                ? ' Your current universe / series selection carries over.'
                : ''}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_240px] gap-3">
            <div>
              <label htmlFor="series-name" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
                Name
              </label>
              <input
                id="series-name"
                type="text"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder="Salt Run"
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
                maxLength={200}
                autoFocus
              />
            </div>
            <div>
              <label htmlFor="series-world" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
                <span className="inline-flex items-center gap-1"><Globe2 size={12} /> Universe (required)</span>
              </label>
              <select
                id="series-world"
                value={form.universeId}
                onChange={(e) => handleWorldChange(e.target.value)}
                required
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
              >
                <option value="">— Pick a universe —</option>
                {(universes || []).map((w) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
              {universesError ? (
                <ListLoadError what="universes" error={universesError} onRetry={retryUniverses} className="mt-1" />
              ) : (
                <p className="text-[11px] text-gray-500 mt-1">
                  {universesLoading
                    ? 'Loading universes…'
                    : form.universeId
                      ? 'Logline / premise / style notes pulled from the universe — edit below.'
                      : universes.length === 0
                        ? 'No universes yet. Create one under Create → Universes before creating a series.'
                        : 'Series carry style + canon from their universe — pick one to continue.'}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            <button
              type="button"
              onClick={handleGenerate}
              disabled={generating || !form.universeId}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-port-accent/50 bg-port-accent/10 text-port-accent hover:bg-port-accent/20 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
              title={!form.universeId
                ? 'Pick a universe first — the generator uses it as seed material'
                : 'Invent a fresh series (name, logline, premise, story shape) from this universe'}
            >
              {generating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} aria-hidden="true" />}
              {generating ? 'Generating…' : 'Generate with AI'}
            </button>
            <span className="text-[11px] text-gray-500">
              Invents several distinct stories set in the chosen universe under an anti-generic banlist — pick one to pre-fill the form. Edit anything before creating.
            </span>
          </div>
          {candidates.length > 0 && (
            <div className="space-y-2">
              <p className="text-[11px] uppercase tracking-wider text-gray-500">
                {candidates.length} concepts — pick one to continue (you can switch without regenerating)
              </p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {candidates.map((c, i) => {
                  const selected = pickedConcept === i;
                  return (
                    <button
                      type="button"
                      key={`${c.name}-${i}`}
                      onClick={() => applyCandidate(i)}
                      aria-pressed={selected}
                      className={`text-left p-3 rounded-lg border transition-colors ${
                        selected
                          ? 'border-port-accent bg-port-accent/10'
                          : 'border-port-border bg-port-bg hover:border-port-accent/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span className="text-sm font-semibold text-white truncate">{c.name || 'Untitled'}</span>
                        {selected && <span className="text-[10px] text-port-accent font-medium flex-shrink-0">✓ picked</span>}
                      </div>
                      {c.logline && <p className="text-xs text-gray-300 mb-1 line-clamp-2">{c.logline}</p>}
                      {c.hook && <p className="text-[11px] text-gray-400 italic line-clamp-2">Hook: {c.hook}</p>}
                      {(c.conflictEngine || c.theme) && (
                        <p className="text-[11px] text-gray-500 mt-1 line-clamp-2">
                          {c.conflictEngine ? `Engine: ${c.conflictEngine}` : ''}
                          {c.conflictEngine && c.theme ? ' · ' : ''}
                          {c.theme ? `Theme: ${c.theme}` : ''}
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_240px] gap-3">
            <div>
              <label htmlFor="series-logline" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
                Logline
              </label>
              <input
                id="series-logline"
                type="text"
                value={form.logline}
                onChange={(e) => setForm((f) => ({ ...f, logline: e.target.value }))}
                placeholder="A foundry city goes silent — and the only survivor is a child."
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
                maxLength={WORLD_LOGLINE_MAX}
              />
            </div>
            <div>
              <label htmlFor="series-author" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
                Author (cover byline)
              </label>
              <AuthorPicker
                id="series-author"
                value={form.authorId}
                byline={form.author}
                onChange={(authorId, name) => setForm((f) => ({ ...f, authorId: authorId || '', author: name }))}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_180px] gap-3 items-start">
            <ArcShapePicker
              value={form.shape}
              onChange={(shape) => setForm((f) => ({ ...f, shape }))}
            />
            <div>
              <label htmlFor="series-issue-count" className="block text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">
                Story size (issues / episodes)
              </label>
              <input
                id="series-issue-count"
                type="number"
                value={form.issueCountTarget}
                onChange={(e) => setForm((f) => ({ ...f, issueCountTarget: e.target.value }))}
                placeholder="e.g. 12"
                min={0}
                max={999}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
              />
              <p className="text-[11px] text-gray-500 mt-1">
                Target count across the whole arc — guides issue/episode planning.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor="series-premise" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
                Premise
              </label>
              <LimitedTextarea
                id="series-premise"
                value={form.premise}
                onChange={(e) => setForm((f) => ({ ...f, premise: e.target.value }))}
                placeholder="Elevator pitch — setting, central conflict, stakes, tone."
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
                rows={5}
                limit={WORLD_PREMISE_MAX}
              />
            </div>
            <div>
              <label htmlFor="series-style-notes" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">
                Style notes
              </label>
              <LimitedTextarea
                id="series-style-notes"
                value={form.styleNotes}
                onChange={(e) => setForm((f) => ({ ...f, styleNotes: e.target.value }))}
                placeholder="Visual / tonal references, mood, pacing, voice."
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
                rows={5}
                limit={WORLD_STYLE_NOTES_MAX}
              />
            </div>
          </div>
          <MoodBoardReferenceStrip storageKey="pipeline-series" />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={creating || loadingUniverse || !form.universeId || !form.name.trim() || overLimit}
              className="port-btn port-btn-primary"
              title={loadingUniverse ? 'Loading universe fields…' : !form.universeId ? 'Pick a universe to create the series' : undefined}
            >
              {creating ? <Loader2 size={14} className="animate-spin" /> : null}
              Create
            </button>
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-3 py-2 rounded-lg text-gray-400 hover:text-white text-sm"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {seriesResource.error && (
        <ListLoadError what="series" error={seriesResource.error} onRetry={seriesResource.refetch} className="mb-3" />
      )}
      {seriesResource.loading ? (
        <PageSkeleton header="none" label="Loading series" cards={3} sidebar={false} />
      ) : series === null ? null : series.length === 0 ? (
        <EmptyState
          icon={WorkflowIcon}
          message="No series yet. Create or import a series to use the series tools."
          actionLabel="Create a series"
          onAction={() => setShowForm(true)}
        />
      ) : (
        <ul className="space-y-2">
          {series.map((s) => {
            const shapeDef = s.arc?.shape ? getStoryShape(s.arc.shape) : null;
            const loomCount = loomCounts.get(s.id) || 0;
            return (
            <li key={s.id} className="flex flex-col sm:flex-row sm:items-start gap-3 p-3 bg-port-card border border-port-border rounded-lg hover:border-port-accent/40 transition-colors">
              <Link to={`/pipeline/series/${s.id}`} className="flex-1 min-w-0 flex items-start gap-3">
                <ImageThumb imageRef={s.coverImage} FallbackIcon={BookOpen} sizeClass="w-12 h-[4.5rem]" />
                <div className="min-w-0 flex-1">
                  <div className="text-white font-medium flex items-center gap-2 flex-wrap">
                    <span>{s.name}</span>
                    {s.origin ? <OriginBadge origin={s.origin} compact /> : null}
                    {loomCount ? (
                      <span
                        className="inline-flex items-center gap-1 text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-port-bg border border-port-border text-gray-300"
                        title={`${loomCount} branching narrative${loomCount === 1 ? '' : 's'} linked to this series`}
                      >
                        <Waypoints size={10} aria-hidden="true" />
                        {loomCount} branching
                      </span>
                    ) : null}
                    {shapeDef ? (
                      <span
                        className="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-port-bg border border-port-accent/40 text-port-accent"
                        title={shapeDef.description}
                      >
                        <ArcShapeSparkline shape={shapeDef} width={40} height={14} />
                        {shapeDef.label}
                      </span>
                    ) : null}
                  </div>
                  {s.logline ? (
                    <div className="text-xs text-gray-500 mt-1 whitespace-pre-wrap break-words">{s.logline}</div>
                  ) : (
                    <div className="text-xs text-gray-600 italic mt-1">No logline yet</div>
                  )}
                  {s.issueCountTarget ? (
                    <div className="text-xs text-gray-600 mt-1">
                      Target {s.issueCountTarget} issues / episodes
                    </div>
                  ) : null}
                </div>
              </Link>
              {/* Actions wrap to their own row under sm so the logline gets the full card width */}
              <div className="flex items-center gap-1 flex-wrap shrink-0">
                <SyncBadge
                  status={syncBadgeStatus(sync, s.id)}
                  configuredPeerCount={sync.configuredPeerCount}
                  reportedPeerCount={sync.byPeer?.get(s.id)?.length}
                  onClick={() => navigate(`/pipeline/series/${encodeURIComponent(s.id)}/sync`)}
                />
                <ShareToButton kind="series" ids={[s.id]} compact />
                <SyncToPeerButton recordKind="series" recordId={s.id} compact />
                {isConfirming(s.id) ? (
                  <ConfirmButtonPair
                    prompt="Delete?"
                    ariaLabel={`Confirm delete series ${s.name}`}
                    onConfirm={() => handleDelete(s)}
                    onCancel={cancelDelete}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => requestDelete(s.id)}
                    className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-gray-500 hover:text-port-error"
                    aria-label={`Delete series ${s.name}`}
                    title="Delete series"
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </div>
            </li>
            );
          })}
        </ul>
      )}
      {loomsResource.state === 'error' ? (
        <ListLoadError what="branching narrative badges" error={loomsResource.error} onRetry={loomsResource.retry} className="mt-3" />
      ) : null}
      </div>
    </div>
  );
}
