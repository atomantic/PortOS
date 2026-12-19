import { CREATIVE_DIRECTOR_GOAL_MAX } from '../lib/creativeDirectorPlan.js';
import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import { summarizeCreativeDirectorProject } from '../../../server/lib/creative/creativeDirectorProjectSummary.js';
import { ASPECT_RATIOS, QUALITIES } from '../../../server/lib/creative/creativeDirectorPresets.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from '../lib/router/index.js';
import { Plus, Film, Trash2, Play, Pause, FlaskConical, Sparkles, Wand2, SlidersHorizontal } from '../components/icons';
import toast from '../components/ui/Toast';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import OverflowMenu from '../components/ui/OverflowMenu';
import {
  listCreativeDirectorProjects,
  createCreativeDirectorProject,
  createSmokeTestCreativeDirectorProject,
  deleteCreativeDirectorProject,
  startCreativeDirectorProject,
  pauseCreativeDirectorProject,
} from '../services/apiCreativeDirector.js';
import { listCatalogIngredientsByIds } from '../services/apiCatalog.js';
import { listVideoModels } from '../services/apiImageVideo.js';
import ModelSelect from '../components/ModelSelect';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import useListResource from '../hooks/useListResource';
import { useSocketEvent } from '../hooks/useSocketEvent';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import Drawer from '../components/Drawer';
import DirectiveComposer from '../components/creative-director/DirectiveComposer.jsx';
import CreativeDirectorModelsDrawer from '../components/creative-director/CreativeDirectorModelsDrawer.jsx';
import VideoDraftDrawer from '../components/creative-director/VideoDraftDrawer.jsx';
import ProjectLibrary from '../components/creative-director/ProjectLibrary.jsx';
import ProjectPreview from '../components/creative-director/ProjectPreview.jsx';
import { describeCreativeDirectorStatus } from '../lib/creativeDirectorStatus.js';
import { useSingleFlight } from '../hooks/useSingleFlight';

const STYLE_LIMIT = 5000;
const STORY_LIMIT = 10000;


const STATUS_COLORS = {
  draft: 'bg-port-border text-port-text',
  planning: 'bg-port-accent/30 text-port-accent',
  rendering: 'bg-port-accent/30 text-port-accent',
  stitching: 'bg-port-warning/30 text-port-warning',
  complete: 'bg-port-success/30 text-port-success',
  paused: 'bg-port-warning/30 text-port-warning',
  failed: 'bg-port-error/30 text-port-error',
};

const EMPTY_DIRECTIVE = { goal: '', deliverables: [], constraints: { universeId: null, seriesId: null, budgetCap: null } };

const fetchVideoModels = () => listVideoModels({ silent: true });
const fetchProjectList = () => listCreativeDirectorProjects({ view: 'summary', silent: true });

export default function CreativeDirector() {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { items: projects, setItems: setProjects, state: projectsState, error: projectsError, retry: retryProjects } = useListResource(fetchProjectList, { retainOnRetry: true });
  useSocketEvent('creative-director:project:changed', retryProjects, { reconcile: retryProjects });
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const loading = projectsState === 'loading';
  const [showForm, setShowForm] = useState(false);
  const videoDraftOpen = searchParams.get('new') === 'video';
  const setVideoDraftOpen = open => setSearchParams(prev => {
    const next = new URLSearchParams(prev);
    if (open) next.set('new', 'video'); else next.delete('new');
    return next;
  }, { replace: true });
  const { items: models, state: modelsState, error: modelsError, retry: retryModels } = useListResource(fetchVideoModels);
  // Directive composer (CDO Phase 4, #2186) — deep-linkable drawer (`?new=directive`)
  // that creates a studio production project seeded with a directive. State is
  // hoisted here (above the Drawer body) per the Drawer state-hoisting rule.
  const directiveOpen = searchParams.get('new') === 'directive';
  const modelsOpen = searchParams.get('models') === '1';
  const [directiveName, setDirectiveName] = useState('');
  const [directiveDraft, setDirectiveDraft] = useState(EMPTY_DIRECTIVE);
  const [creatingDirective, setCreatingDirective] = useState(false);
  // Catalog "Remix into… → Creative Director" handoff (#1808). The ingredient
  // ids arrive in the generic `location.state.remix.ingredientIds`; we hydrate
  // them for the chip list and forward the ids on create so the server folds
  // them into the project cast + links catalog_ingredient_refs.
  const [remixIds, setRemixIds] = useState([]);
  const fetchRemixIngredients = useCallback(() => listCatalogIngredientsByIds(remixIds, { silent: true }), [remixIds]);
  // Video drafts manage their own editable Sources list.
  const needsRemixRead = remixIds.length > 0 && !videoDraftOpen;
  const remix = useListResource(fetchRemixIngredients, { enabled: needsRemixRead });
  const remixPending = needsRemixRead && remix.state === 'loading';
  const remixIngredients = remix.state === 'ready' && needsRemixRead
    ? remix.items.filter(({ id }) => remixIds.includes(id))
    : [];
  const preferredModelId = models.find((model) => !model.deprecated)?.id ?? models[0]?.id ?? '';
  // The smoke test renders three real video clips, so it is NOT a header button
  // (#3287): it lives in the "…" menu beside Model defaults and routes through
  // an inline confirm, so a stray tap can never spend render budget.
  const [confirmingSmokeTest, setConfirmingSmokeTest] = useState(false);
  const [startingSmokeTest, setStartingSmokeTest] = useState(false);
  const smokeMenuTriggerRef = useRef(null);
  const [form, setForm] = useState({
    name: '',
    aspectRatio: '16:9',
    quality: 'standard',
    modelId: '',
    targetDurationSeconds: 60,
    styleSpec: '',
    userStory: '',
    startingImageFile: '',
    disableAudio: true,
  });

  // Consume each remix handoff, then clear the history state so a
  // refresh doesn't re-seed (mirrors Story Builder's prefill-consume pattern).
  // Auto-open the create form so the seeded ingredient chips are visible.
  useEffect(() => {
    const ids = location.state?.remix?.ingredientIds;
    if (!Array.isArray(ids) || ids.length === 0) return;
    const cleanIds = ids.filter(Boolean).slice(0, 50);
    if (cleanIds.length === 0) return;
    setRemixIds(cleanIds);
    if (!videoDraftOpen) setShowForm(true);
    // Clear the handoff state so a refresh doesn't re-seed (ids already captured).
    const nextSearch = new URLSearchParams(location.search);
    if (videoDraftOpen) nextSearch.set('new', 'video');
    navigate({ pathname: location.pathname, search: nextSearch.toString(), hash: location.hash }, { replace: true, state: {} });
  }, [location.key]);

  // Drop any pending remix handoff so abandoned ingredient ids can't leak into
  // a later, unrelated project created from this list page (#1808 review).
  const clearRemix = () => setRemixIds([]);

  const clearProjectFilters = () => setSearchParams(prev => {
    const next = new URLSearchParams(prev);
    ['q', 'status', 'sort'].forEach(key => next.delete(key));
    return next;
  }, { replace: true });

  const projectTextOverLimit = isTextOverLimit(form.styleSpec, STYLE_LIMIT) || isTextOverLimit(form.userStory, STORY_LIMIT);
  const handleCreate = useSingleFlight(async (e) => {
    e.preventDefault();
    if (modelsState !== 'ready' || remixPending || projectTextOverLimit) return;
    const modelId = form.modelId || preferredModelId;
    if (!modelId) { toast.error('No video model available'); return; }
    if (!form.name.trim()) { toast.error('Name is required'); return; }
    const catalogIngredientIds = remixIngredients.map(({ id }) => id);
    const payload = {
      name: form.name.trim(),
      aspectRatio: form.aspectRatio,
      quality: form.quality,
      modelId,
      targetDurationSeconds: Number(form.targetDurationSeconds),
      styleSpec: form.styleSpec,
      userStory: form.userStory || null,
      startingImageFile: form.startingImageFile || null,
      disableAudio: form.disableAudio,
      // Catalog remix handoff (#1808): the server resolves these into the
      // project cast + catalog_ingredient_refs.
      ...(catalogIngredientIds.length ? { catalogIngredientIds } : {}),
    };
    try {
      const created = await createCreativeDirectorProject(payload, { silent: true });
      setProjects((prev) => [summarizeCreativeDirectorProject(created), ...prev]);
      clearProjectFilters();
      setShowForm(false);
      setForm((f) => ({ ...f, name: '', styleSpec: '', userStory: '', startingImageFile: '' }));
      toast.success(`Created "${created.name}"`);
      // Land on the seeded project's overview when ingredients were remixed in
      // so the user sees the cast immediately; otherwise stay on the list.
      clearRemix();
      if (catalogIngredientIds.length) {
        navigate(`/creative-director/${created.id}/overview`);
      }
    } catch (err) {
      toast.error(err.message || 'Failed to create project');
    }
  });

  const openDirective = () => {
    setDirectiveName('');
    setDirectiveDraft(EMPTY_DIRECTIVE);
    setSearchParams((prev) => { const n = new URLSearchParams(prev); n.set('new', 'directive'); return n; }, { replace: true });
  };
  const closeDirective = () => {
    setSearchParams((prev) => { const n = new URLSearchParams(prev); n.delete('new'); return n; }, { replace: true });
  };

  // URL-driven so the CD-wide model defaults are deep-linkable, mirroring the
  // per-project drawer's `?models=1` on the detail page.
  const setModelsOpen = (open) => {
    setSearchParams((prev) => {
      const n = new URLSearchParams(prev);
      if (open) n.set('models', '1'); else n.delete('models');
      return n;
    }, { replace: true });
  };

  const handleCreateDirective = async () => {
    if (modelsState !== 'ready') return;
    if (!directiveName.trim()) { toast.error('Name is required'); return; }
    if (isTextOverLimit(directiveDraft.goal, CREATIVE_DIRECTOR_GOAL_MAX)) return;
    if (!directiveDraft.goal.trim()) { toast.error('Directive goal is required'); return; }
    const modelId = form.modelId || preferredModelId;
    if (!modelId) { toast.error('No video model available'); return; }
    setCreatingDirective(true);
    // A directive project still carries the base video params (the built-in video
    // production template uses them); the planner drives the rest from the brief.
    const created = await createCreativeDirectorProject({
      name: directiveName.trim(),
      aspectRatio: form.aspectRatio,
      quality: form.quality,
      modelId,
      targetDurationSeconds: Number(form.targetDurationSeconds) || 60,
      directive: {
        goal: directiveDraft.goal.trim(),
        deliverables: directiveDraft.deliverables || [],
        constraints: directiveDraft.constraints || {},
      },
    }, { silent: true }).catch((err) => { toast.error(err.message || 'Failed to create directive project'); return null; });
    setCreatingDirective(false);
    if (!created) return;
    setProjects((prev) => [summarizeCreativeDirectorProject(created), ...prev]);
    toast.success(`Created directive "${created.name}"`);
    closeDirective();
    navigate(`/creative-director/${created.id}/plan`);
  };

  // Keep this page's actions responsive while socket changes reconcile the list.
  const handleStart = async (id) => {
    try {
      await startCreativeDirectorProject(id, { silent: true });
      setProjects((prev) => prev.map((p) => p.id === id ? { ...p, status: p.hasTreatment ? 'rendering' : 'planning' } : p));
      toast.success('Pipeline started');
    } catch (err) {
      toast.error(err.message || 'Failed to start');
    }
  };

  const handlePause = async (id) => {
    try {
      await pauseCreativeDirectorProject(id, { silent: true });
      setProjects((prev) => prev.map((p) => p.id === id ? { ...p, status: 'paused' } : p));
      toast.success('Paused');
    } catch (err) {
      toast.error(err.message || 'Failed to pause');
    }
  };

  const handleDelete = async (id) => {
    try {
      await deleteCreativeDirectorProject(id, { silent: true });
      setProjects((prev) => prev.filter((p) => p.id !== id));
      toast.success('Deleted');
    } catch (err) {
      toast.error(err.message || 'Failed to delete');
    }
  };

  const handleSmokeTest = async () => {
    setConfirmingSmokeTest(false);
    setStartingSmokeTest(true);
    // Hand focus back to the "…" trigger before the confirm row unmounts, or a
    // keyboard user is stranded on <body> while the render kicks off.
    smokeMenuTriggerRef.current?.focus();
    const created = await createSmokeTestCreativeDirectorProject({ silent: true }).catch((e) => {
      toast.error(e?.message || 'Smoke test failed to start');
      return null;
    });
    setStartingSmokeTest(false);
    if (!created) return;
    toast.success('Test clip render started');
    setProjects((prev) => [summarizeCreativeDirectorProject(created), ...prev]);
    clearProjectFilters();
  };

  if (loading) {
    return (
      <PageSkeleton
        header="bar"
        label="Loading Creative Director projects"
        fullHeight
        padded
        showSubtitle
        titleWidthClass="w-56"
        layout="grid"
        gridColsClass="md:grid-cols-2 lg:grid-cols-3"
        cards={6}
        bodyClassName="p-6"
      />
    );
  }

  return (
    <div className="flex flex-col h-full">
      <PageHeader
        icon={Film}
        title="Creative Director"
        subtitle="Plan and produce videos and creative projects"
        actions={
          <>
            <button
              onClick={openDirective}
              className="flex items-center gap-2 bg-port-card border border-port-border hover:bg-port-card/60 text-port-text px-3 py-2 rounded text-sm"
              title="Compose a directive — the Creative Director plans and executes it across the creative suite"
            >
              <Wand2 className="w-4 h-4" />
              New directive
            </button>
            <button
              onClick={() => setModelsOpen(true)}
              className="flex items-center gap-2 bg-port-card border border-port-border hover:bg-port-card/60 text-port-text px-3 py-2 rounded text-sm"
              title="Pin the provider + model every Creative Director project uses by default"
            >
              <SlidersHorizontal className="w-4 h-4" />
              Model defaults
            </button>
            <OverflowMenu
              label="More Creative Director actions"
              triggerRef={smokeMenuTriggerRef}
              items={[
                {
                  id: 'smoke-test',
                  label: startingSmokeTest ? 'Starting…' : 'Render a 6s test clip',
                  icon: FlaskConical,
                  disabled: startingSmokeTest,
                  onSelect: () => setConfirmingSmokeTest(true),
                },
              ]}
            />
            <button onClick={() => { clearRemix(); setVideoDraftOpen(true); }} className="px-3 py-2 rounded bg-port-accent text-white text-sm">New video draft</button>
            <button
              onClick={() => { setShowForm((s) => !s); clearRemix(); }}
              className="flex items-center gap-2 bg-port-accent hover:bg-port-accent/80 text-white px-3 py-2 rounded text-sm"
            >
              <Plus className="w-4 h-4" />
              New project
            </button>
          </>
        }
      />

      {confirmingSmokeTest && (
        <InlineConfirmRow
          className="shrink-0"
          variant="separator"
          tone="warning"
          autoFocus
          question="Render a 6s test clip? This sends three 2-second scenes to your default video model and spends real render time."
          confirmText="Render test clip"
          confirmTitle="Create + start a deterministic 3-scene colored-ball project (auto-accept, no audio)"
          aria-label="Confirm rendering a 6 second Creative Director test clip"
          onConfirm={handleSmokeTest}
          onCancel={() => {
            setConfirmingSmokeTest(false);
            smokeMenuTriggerRef.current?.focus();
          }}
        />
      )}

      {showForm && (
        <form onSubmit={handleCreate} className="shrink-0 p-6 border-b border-port-border bg-port-card/40 space-y-3">
          {remixPending && <p role="status" className="text-xs text-port-text-muted">Loading remix ingredients…</p>}
          {needsRemixRead && remix.state === 'error' && (
            <>
              <ListLoadError what="remix ingredients" error={remix.error} onRetry={remix.retry} />
              <p role="status" className="text-xs text-port-text-muted">Creating now will leave the remix ingredients out of the project.</p>
            </>
          )}
          {remixIngredients.length > 0 && (
            <div className="rounded border border-port-accent/40 bg-port-accent/10 px-3 py-2">
              <div className="text-xs uppercase tracking-wide text-port-accent mb-1.5">
                Casting from {remixIngredients.length} catalog ingredient{remixIngredients.length === 1 ? '' : 's'}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {remixIngredients.map((ing) => (
                  <span
                    key={ing.id}
                    className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-port-bg border border-port-border text-gray-200"
                  >
                    <Sparkles className="w-3 h-3 text-port-accent" aria-hidden="true" />
                    {ing.name || '(untitled)'}
                  </span>
                ))}
              </div>
              <p className="text-xs text-port-text-muted mt-1.5">
                These become the project cast — the Creative Director grounds the treatment and per-scene casting on them.
              </p>
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label htmlFor="creative-director-name" className="block text-sm">
              <span className="text-port-text-muted">Name</span>
              <input
                id="creative-director-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="My Episode"
                className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
                maxLength={200}
              />
            </label>
            <div className="block text-sm">
              <label htmlFor="creative-director-model" className="text-port-text-muted">Model</label>
              <ModelSelect
                id="creative-director-model"
                models={models}
                value={form.modelId || preferredModelId}
                loading={modelsState === 'loading'}
                disabled={modelsState === 'error'}
                onChange={(e) => setForm({ ...form, modelId: e.target.value })}
                getLabel={(m) => m.name || m.id}
                className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
              />
              {modelsState === 'error' && <ListLoadError className="mt-1" what="video models" error={modelsError} onRetry={retryModels} />}
            </div>
            <label className="block text-sm">
              <span className="text-port-text-muted">Aspect ratio</span>
              <select
                value={form.aspectRatio}
                onChange={(e) => setForm({ ...form, aspectRatio: e.target.value })}
                className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
              >
                {ASPECT_RATIOS.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
            <label className="block text-sm">
              <span className="text-port-text-muted">Quality</span>
              <select
                value={form.quality}
                onChange={(e) => setForm({ ...form, quality: e.target.value })}
                className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
              >
                {QUALITIES.map((q) => <option key={q} value={q}>{q}</option>)}
              </select>
            </label>
            <label className="block text-sm">
              <span className="text-port-text-muted">Target duration (seconds, max 600)</span>
              <input
                type="number"
                min={5}
                max={600}
                value={form.targetDurationSeconds}
                onChange={(e) => setForm({ ...form, targetDurationSeconds: e.target.value })}
                className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
              />
            </label>
            <label className="block text-sm">
              <span className="text-port-text-muted">Starting image filename (optional)</span>
              <input
                value={form.startingImageFile}
                onChange={(e) => setForm({ ...form, startingImageFile: e.target.value })}
                placeholder="my-image.png (basename in /data/images)"
                className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
                maxLength={256}
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={form.disableAudio}
              onChange={(e) => setForm({ ...form, disableAudio: e.target.checked })}
              className="accent-port-accent"
            />
            <span className="text-port-text-muted">Disable audio</span>
          </label>
          <label className="block text-sm">
            <span className="text-port-text-muted">Style spec</span>
            <LimitedTextarea
              value={form.styleSpec}
              onChange={(e) => setForm({ ...form, styleSpec: e.target.value })}
              placeholder="Cinematic, painterly, warm color palette, slow camera dolly…"
              className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm h-24 font-mono"
              limit={STYLE_LIMIT}
            />
          </label>
          <label className="block text-sm">
            <span className="text-port-text-muted">User-supplied story (optional — leave blank to let the agent invent one)</span>
            <LimitedTextarea
              value={form.userStory}
              onChange={(e) => setForm({ ...form, userStory: e.target.value })}
              placeholder="Open on a foggy mountain. A traveler descends into the valley below…"
              className="w-full mt-1 bg-port-bg border border-port-border rounded px-2 py-1 text-sm h-24 font-mono"
              limit={STORY_LIMIT}
            />
          </label>
          <div className="flex gap-2">
            <button type="submit" disabled={modelsState !== 'ready' || remixPending || projectTextOverLimit} className="bg-port-accent hover:bg-port-accent/80 text-white px-3 py-1.5 rounded text-sm disabled:opacity-50">
              Create
            </button>
            <button type="button" onClick={() => { setShowForm(false); clearRemix(); }} className="bg-port-card border border-port-border px-3 py-1.5 rounded text-sm">
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="flex-1 overflow-auto p-6">
        {projectsState === 'error' && (
          <ListLoadError what="Creative Director projects" error={projectsError} onRetry={retryProjects} />
        )}
        {projectsState === 'ready' && projects.length === 0 && !showForm && (
          <div className="text-port-text-muted text-sm">
            No projects yet. <Link to="/creative-director?new=video" className="text-port-accent">Create a video draft</Link>.
          </div>
        )}
        {projectsState === 'ready' && (
        <ProjectLibrary projects={projects}>
          {(p, compact) => (
            <div key={p.id} className="bg-port-card border border-port-border rounded p-3 flex flex-col gap-2">
              {!compact && <ProjectPreview project={p} to={`/creative-director/${p.id}/overview`} />}
              <div className="flex items-start justify-between gap-2">
                <Link to={`/creative-director/${p.id}/overview`} aria-label={compact ? `Open ${p.name}` : undefined} className="flex-1 min-w-0">
                  <div className="font-medium truncate">{p.name}</div>
                  <div className="text-xs text-port-text-muted truncate">{p.id}</div>
                </Link>
                <span className={`text-xs px-2 py-0.5 rounded ${STATUS_COLORS[p.status] || ''}`}>{p.status}</span>
              </div>
              <div className="text-xs text-port-text-muted">
                {p.aspectRatio} • {p.quality} • {p.modelId} • {p.targetDurationSeconds}s target
              </div>
              <div className="text-xs text-port-text-muted">
                {p.sceneCount ? `${p.acceptedSceneCount}/${p.sceneCount} scenes accepted` : 'No treatment yet'}
              </div>
              <div className="flex gap-1 mt-1">
                {/* Video start needs the limits and config revision VideoExecutionPanel
                    collects, so the card points at the project instead of starting it. */}
                {p.workspace === 'video' && (
                  <span className="text-xs text-port-text-muted">
                    {describeCreativeDirectorStatus(p).headline}
                    {['draft', 'paused', 'failed'].includes(p.status) && ' · open the project to start'}
                  </span>
                )}
                {/* Pause is meaningful only when the agent could be in flight.
                    `draft` has nothing running yet, and the terminal states are
                    obviously inert — match the detail page's gating. */}
                {!['paused', 'complete', 'failed', 'draft'].includes(p.status) && (
                  <button onClick={() => handlePause(p.id)} className="flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-xs">
                    <Pause className="w-3 h-3" /> Pause
                  </button>
                )}
                {p.workspace !== 'video' && (p.status === 'paused' || p.status === 'draft' || p.status === 'failed') && (
                  <button onClick={() => handleStart(p.id)} className="flex items-center gap-1 px-2 py-1 bg-port-accent/30 text-port-accent rounded text-xs">
                    <Play className="w-3 h-3" /> Start
                  </button>
                )}
                {isConfirming(p.id) ? (
                  <ConfirmButtonPair
                    prompt="Delete project?"
                    ariaLabel={`Confirm delete project ${p.name}`}
                    confirmAriaLabel={`Delete project ${p.name}`}
                    onConfirm={() => confirmDelete(() => handleDelete(p.id))}
                    onCancel={cancelDelete}
                  />
                ) : (
                  <button type="button" onClick={() => requestDelete(p.id)} aria-label={`Delete project ${p.name}`} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 ml-auto flex items-center gap-1 px-2 py-1 bg-port-bg border border-port-border rounded text-xs hover:bg-port-error/20 hover:text-port-error">
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>
          )}
        </ProjectLibrary>
        )}
      </div>

      <Drawer
        open={directiveOpen}
        onClose={closeDirective}
        title="New directive"
        subtitle="A studio production the Creative Director plans and executes"
        size="lg"
        closeOnEsc={false}
        closeOnBackdrop={false}
      >
        <div className="mb-4">
          <label htmlFor="directive-project-name" className="block text-sm text-port-text-muted mb-1">Project name</label>
          <input
            id="directive-project-name"
            value={directiveName}
            onChange={(e) => setDirectiveName(e.target.value)}
            placeholder="Noir Anthology"
            maxLength={200}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm"
          />
        </div>
        <DirectiveComposer
          directive={directiveDraft}
          onChange={setDirectiveDraft}
          enabled={directiveOpen}
          idPrefix="new-directive"
          disabled={creatingDirective}
        />
        {modelsState === 'loading' && <p role="status" className="mt-3 text-xs text-port-text-muted">Loading video models…</p>}
        {modelsState === 'error' && <ListLoadError className="mt-3" what="video models" error={modelsError} onRetry={retryModels} />}
        <div className="flex gap-2 justify-end mt-5 pt-4 border-t border-port-border">
          <button onClick={closeDirective} className="px-3 py-1.5 rounded text-sm bg-port-bg border border-port-border">Cancel</button>
          <button
            onClick={handleCreateDirective}
            disabled={creatingDirective || modelsState !== 'ready' || !directiveName.trim() || !directiveDraft.goal.trim() || isTextOverLimit(directiveDraft.goal, CREATIVE_DIRECTOR_GOAL_MAX)}
            className="px-3 py-1.5 rounded text-sm bg-port-accent text-white disabled:opacity-50"
          >
            {creatingDirective ? 'Creating…' : 'Create directive'}
          </button>
        </div>
      </Drawer>

      <VideoDraftDrawer open={videoDraftOpen} onClose={() => { setVideoDraftOpen(false); clearRemix(); }} catalogIngredientIds={remixIds} onSaved={created => { setProjects(prev => [summarizeCreativeDirectorProject(created), ...prev]); navigate(`/creative-director/${created.id}/overview`); }} />
      <CreativeDirectorModelsDrawer
        scope="global"
        open={modelsOpen}
        onClose={() => setModelsOpen(false)}
      />
    </div>
  );
}
