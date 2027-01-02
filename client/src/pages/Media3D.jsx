import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from '../lib/router/index.js';
import { Boxes, CheckCircle2, AlertTriangle, Loader2, ImagePlus, Sparkles, Settings2, ChevronDown, Plus } from '../components/icons';
import EmptyState from '../components/EmptyState';
import BrailleSpinner from '../components/BrailleSpinner';
import { cancelImageTo3dModel, createImageTo3dModel, getImageTo3dModel, listImageTo3dModelSummaries } from '../services/apiImageTo3d.js';
import useLiveModelList from '../hooks/useLiveModelList';
import { listBlenderModelSummaries } from '../services/apiBlenderModels.js';
import { getWorldModelUses } from '../services/apiWorldBuilder.js';
import { blenderModelStatusMeta } from '../lib/blenderModels.js';
import NewBlenderModelForm from '../components/blenderModels/NewBlenderModelForm.jsx';
import ListLoadError from '../components/ui/ListLoadError';
import Pill from '../components/ui/Pill';
import SearchField from '../components/ui/SearchField';
import StopRunButton from '../components/media/StopRunButton';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';
import { useSocketResource } from '../hooks/useSocketResource';
import { useModelLifecycle } from '../hooks/useModelLifecycle';
import { useImageTo3dTargets } from '../hooks/useImageTo3dTargets';
import useMounted from '../hooks/useMounted';
import { nameFromImageFilename, timeAgo } from '../lib/formatters';
import GalleryImagePicker from '../components/imageGen/GalleryImagePicker';
import { lazyWithReload } from '../lib/lazyWithReload';

const GlbViewer = lazyWithReload(() => import('../components/media/GlbViewer'));
import Image3dHfAccessNotice from '../components/media/Image3dHfAccessNotice';
import { useHfTokenStatus } from '../hooks/useHfTokenStatus';
import useUrlParams from '../hooks/useUrlParams';
import MediaImage from '../components/MediaImage';
import { imageTo3dStatusMeta } from '../components/media/imageTo3dStatus';
import ImageTo3dRenderOptions from '../components/media/ImageTo3dRenderOptions';
import { renderOptionsBody, SUBJECT_SCALE_DEFAULT } from '../lib/imageTo3dRenderOptions';
import { isTargetReady, unavailableReasonLabel } from '../lib/imageTo3dReasons';
import { getNavPageForPath } from '../../../server/lib/navManifest.js';

const BLENDER_EVENTS = ['blender-model:changed'];
const WORLD_EVENTS = ['world-project:changed'];
const fetchImageTo3dRecords = async () => {
  const data = await listImageTo3dModelSummaries({ silent: true });
  if (!Array.isArray(data)) throw new Error('Invalid model list');
  return data;
};

export default function Media3D() {
  const [searchParams, updateParams] = useUrlParams();
  // URL is the source of truth for what's open: the source image, the chosen
  // target, and (once the runner lands #2952) the generated mesh to preview.
  const imageFromRoute = searchParams.get('image') || '';
  const targetFromRoute = searchParams.get('target') || '';
  const glbFromRoute = searchParams.get('glb') || '';

  // Blender models share the library. `?new=blender` opens the create form.
  const creatingBlender = searchParams.get('new') === 'blender';
  const blender = useSocketResource(({ signal }) => listBlenderModelSummaries({ silent: true, signal }), { events: BLENDER_EVENTS });
  // Which World Builder worlds use each Blender model (#25624), shown under its tile.
  const worldUses = useSocketResource(({ signal }) => getWorldModelUses({ silent: true, signal }), { events: WORLD_EVENTS });
  const openBlenderForm = () => updateParams({ new: 'blender' });

  const { targets, loading, error, reload: reloadTargets } = useImageTo3dTargets();
  const [pickerOpen, setPickerOpen] = useState(false);
  // Render lifecycle: a create kicks off an on-device render; model events
  // refresh the record until it lands (ready → preview) or fails
  // (error → surfaced inline, where the runner's actionable HF-auth message shows).
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState(null);
  const [genPercent, setGenPercent] = useState(null);
  const [modelId, setModelId] = useState(null);
  // Per-run sampler knobs (see ImageTo3dRenderOptions for the value conventions).
  const [steps, setSteps] = useState('');
  const [seed, setSeed] = useState('');
  const [keyBackground, setKeyBackground] = useState(false);
  const [detail, setDetail] = useState('auto');
  const [alphaMode, setAlphaMode] = useState('');
  const [normalMap, setNormalMap] = useState(false);
  const [subjectScale, setSubjectScale] = useState(SUBJECT_SCALE_DEFAULT);
  const [optionsOpen, setOptionsOpen] = useState(() => (
    window.matchMedia?.('(min-width: 1024px)').matches ?? false
  ));
  // Existing image-to-3D records so the page doubles as a library; each links to its
  // `/3d/:id` detail view. Kept live: one read per `image-to-3d:changed` row.
  const imageLibrary = useLiveModelList({ list: fetchImageTo3dRecords, read: getImageTo3dModel, event: 'image-to-3d:changed' });
  const records = imageLibrary.items;
  const recordsLoading = imageLibrary.state === 'loading' && records.length === 0;
  const recordsError = imageLibrary.state === 'error';
  const loadRecords = imageLibrary.retry;
  // Central HF-token status (stored / env / cli) for the gated-model notice. `present`
  // is tri-state — see useHfTokenStatus; `null` means unknown, not absent.
  const { present: hfTokenPresent, source: hfTokenSource, refresh: refreshHfToken } = useHfTokenStatus();
  const mountedRef = useMounted(); // gate setState after the create awaits

  // Fold a created/updated record into the library (we already hold the fresh row).
  const patchRecord = useCallback((record) => {
    if (!mountedRef.current) return;
    imageLibrary.upsert(record);
  }, [mountedRef, imageLibrary.upsert]);

  useEffect(() => {
    const desktopOptions = window.matchMedia?.('(min-width: 1024px)');
    if (!desktopOptions) return undefined;
    const syncOptionsToViewport = () => setOptionsOpen(desktopOptions.matches);
    syncOptionsToViewport();
    desktopOptions.addEventListener('change', syncOptionsToViewport);
    return () => desktopOptions.removeEventListener('change', syncOptionsToViewport);
  }, []);

  const selectedImage = useMemo(
    () => (imageFromRoute
      ? { filename: imageFromRoute, previewUrl: `/data/images/${encodeURIComponent(imageFromRoute)}` }
      : null),
    [imageFromRoute],
  );

  // The active target: an explicit `?target=` when it matches a known target,
  // else the first generation-ready one, else the first registered.
  const selectedTarget = useMemo(() => {
    if (!targets.length) return null;
    return targets.find((t) => t.id === targetFromRoute)
      || targets.find(isTargetReady)
      || targets[0];
  }, [targets, targetFromRoute]);

  // Keep the URL honest: if a bare `/3d` resolved a default target, reflect
  // it so the selection is shareable/reload-safe (URL as source of truth).
  // `updateParams` reads the freshest params off a ref and is referentially
  // stable, so this effect depends only on the resolved target — not on every
  // unrelated `?image=`/`?glb=` change.
  useEffect(() => {
    if (!selectedTarget || targetFromRoute === selectedTarget.id) return;
    updateParams({ target: selectedTarget.id }, { replace: true });
  }, [selectedTarget, targetFromRoute, updateParams]);

  const handlePick = (item) => { updateParams({ image: item.filename }); setPickerOpen(false); };

  const { data: activeModel, error: modelError, loading: modelLoading } = useModelLifecycle(modelId, getImageTo3dModel);
  useEffect(() => {
    if (!modelId || modelLoading) return;
    if (modelError) {
      setGenError(modelError.message || 'Could not refresh the render. Reconnect or return to this tab to retry.');
      return;
    }
    if (!activeModel) {
      setGenError('This 3D model no longer exists.');
      setGenerating(false);
      return;
    }
    const latest = activeModel.runs?.at(-1);
    if (Number.isFinite(latest?.percent)) setGenPercent(latest.percent);
    patchRecord(activeModel);
    setGenError(null);
    if (activeModel.status === 'ready' && activeModel.assetPath) {
      setGenPercent(100); updateParams({ glb: activeModel.assetPath }); setGenerating(false);
    } else if (activeModel.status === 'failed' || activeModel.status === 'canceled') {
      setGenError(activeModel.error || 'The render did not finish.'); setGenerating(false);
    }
  }, [activeModel, modelError, modelLoading, modelId, patchRecord, updateParams]);

  // Set while this page's build is queued behind another job.
  const genWaitingFor = generating && activeModel?.status === 'generating' ? activeModel.waitingFor || null : null;

  const handleGenerate = useCallback(async () => {
    if (!selectedImage || !selectedTarget) return;
    setGenError(null); setGenPercent(null); setModelId(null); setGenerating(true);
    updateParams({ glb: '' }); // clear any previously-previewed mesh
    const created = await createImageTo3dModel(
      {
        name: nameFromImageFilename(selectedImage.filename),
        filename: selectedImage.filename,
        target: selectedTarget.id,
        ...renderOptionsBody({
          steps, seed, keyBackground, detail, alphaMode, normalMap, subjectScale,
        }),
      },
      { silent: true },
    ).catch((err) => {
      if (mountedRef.current) { setGenError(err?.message || 'Could not start the render.'); setGenerating(false); }
      return null;
    });
    if (created && mountedRef.current) { setModelId(created.id); patchRecord(created); }
  }, [selectedImage, selectedTarget, steps, seed, keyBackground, detail, alphaMode, normalMap,
    subjectScale, updateParams, mountedRef, patchRecord]);

  // Why the Generate action is blocked, or null when it's ready to run. The runner
  // (POST create → on-device render → landed .glb) is wired, so the terminal state
  // is "ready", not a placeholder.
  const generateGatedReason = (() => {
    if (!selectedImage) return 'Pick a source image to continue.';
    if (!selectedTarget) {
      if (loading) return 'Loading models…';
      return error || 'No image-to-3D model is registered.';
    }
    if (!selectedTarget.available) return unavailableReasonLabel(selectedTarget.unavailableReason, 'This model can’t run on this host.');
    if (selectedTarget.installed === false) {
      return selectedTarget.installBlockedReason
        || `Install ${selectedTarget.label} from ${getNavPageForPath('/models/3d')?.breadcrumb || 'its management page'} before generating.`;
    }
    return null;
  })();

  // Keep the last known runtime summary visible if a refresh fails.
  const runtimeSummary = (() => {
    if (loading) return 'Checking which image-to-3D runtimes are installed…';
    if (!targets.length) return error ? null : 'No image-to-3D models are registered.';
    return `${targets.filter(isTargetReady).length} of ${targets.length} ready on this host.`;
  })();

  // Every tile of the library, newest first; a Blender model has no picture of its own.
  const library = useMemo(() => [
    ...records.map((record) => ({
      key: record.id, to: `/3d/${record.id}`, name: record.name, updatedAt: record.updatedAt, status: imageTo3dStatusMeta(record.status, record.waitingFor),
      image: record.sourceImage?.path || null, ready: record.status === 'ready', generating: record.status === 'generating',
    })),
    ...(blender.data?.models || []).map((model) => ({
      key: model.id, to: `/3d/blender/${model.id}`, name: model.name, updatedAt: model.updatedAt, status: blenderModelStatusMeta(model.status),
      image: null, ready: model.status === 'published', blender: true,
      worlds: [...new Map((worldUses.data?.[model.id] || []).map((world) => [world.id, world])).values()],
    })),
  ].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))), [records, blender.data, worldUses.data]);
  // The grid holds every record, so a name search filters the loaded rows.
  const nameQuery = searchParams.get('q') || '';
  const shown = nameQuery.trim()
    ? library.filter((item) => String(item.name || '').toLowerCase().includes(nameQuery.trim().toLowerCase()))
    : library;

  const gatedHfModels = selectedTarget?.available ? selectedTarget.gatedRepos : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-3">
        <p className="hidden text-sm text-gray-400 sm:block">
          Turn a rendered image into a 3D mesh. Pick a source image and model, then render on-device. Or build one from Blender Python.
        </p>
        <button type="button" onClick={openBlenderForm} disabled={creatingBlender}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-port-border px-3 py-1.5 text-sm hover:border-port-accent disabled:opacity-50 pointer-fine:sm:min-h-0">
          <Plus className="h-4 w-4" aria-hidden="true" /> New Blender model
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-auto p-4">
        {creatingBlender && <NewBlenderModelForm tool={blender.data?.tool} onToolReady={blender.refetch} onCancel={() => updateParams({ new: '' })} />}

        {/* Generation workspace — source image + target selection → on-device render. */}
        <section className="mb-6 grid gap-4 rounded-xl border border-port-border bg-port-card p-4 sm:grid-cols-[200px_1fr]">
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="group relative aspect-square overflow-hidden rounded-lg border border-dashed border-port-border bg-port-bg hover:border-port-accent"
          >
            {selectedImage ? (
              <MediaImage
                src={selectedImage.previewUrl}
                alt="Selected source image"
                className="h-full w-full object-cover"
              />
            ) : (
              <span className="flex h-full flex-col items-center justify-center gap-2 text-sm text-gray-500 group-hover:text-port-accent">
                <ImagePlus className="h-7 w-7" /> Pick source image
              </span>
            )}
            {selectedImage && (
              <span className="port-media-overlay-strong absolute inset-x-2 bottom-2 rounded px-2 py-1 text-center text-xs font-medium">
                Change image
              </span>
            )}
          </button>

          <div className="flex flex-col gap-3">
            <div>
              <span className="mb-1 block text-xs text-gray-400">Model</span>
              {error && !loading && <ListLoadError what="image-to-3D models" error={{ message: error }} onRetry={reloadTargets} />}
              {loading && targets.length === 0 ? (
                <span className="text-xs text-gray-500">Loading models…</span>
              ) : targets.length === 0 ? !error && (
                <span className="text-xs text-gray-500">No image-to-3D models registered.</span>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {targets.map((t) => {
                    const active = selectedTarget?.id === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => updateParams({ target: t.id })}
                        aria-pressed={active}
                        className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded-lg border px-3 py-1.5 text-xs ${active
                          ? 'border-port-accent bg-port-accent/10 text-port-text'
                          : 'border-port-border bg-port-bg text-gray-300 hover:border-port-accent'}`}
                      >
                        {t.label}
                        {isTargetReady(t) && <CheckCircle2 className="ml-1.5 inline h-3 w-3 text-port-success" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex flex-col items-start gap-2">
              <button
                type="button"
                onClick={handleGenerate}
                disabled={!!generateGatedReason || generating}
                title={generateGatedReason || undefined}
                className="port-btn port-btn-primary gap-2"
              >
                {generating
                  ? <><Loader2 className="h-4 w-4 animate-spin" /> {genWaitingFor ? 'Waiting…' : `Generating${Number.isFinite(genPercent) ? ` ${Math.round(genPercent)}%` : '…'}`}</>
                  : <><Sparkles className="h-4 w-4" /> Generate 3D</>}
              </button>
              {genError ? (
                <p role="alert" className="flex items-start gap-1.5 text-xs text-port-error">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {genError}
                </p>
              ) : (
                <div className="flex w-full flex-wrap items-center gap-x-2">
                  <p role={genWaitingFor ? 'status' : undefined} className="text-xs text-gray-500">
                    {genWaitingFor || (generating ? 'Rendering on-device — this takes a few minutes.' : (generateGatedReason || 'Ready to render on-device.'))}
                  </p>
                  {generating && <RenderPracticeOffer />}
                </div>
              )}
            </div>

            {gatedHfModels?.length > 0 && (
              <Image3dHfAccessNotice
                models={gatedHfModels}
                tokenPresent={hfTokenPresent}
                tokenSource={hfTokenSource}
                onSaved={refreshHfToken}
              />
            )}

            <details
              open={optionsOpen}
              onToggle={(event) => setOptionsOpen(event.currentTarget.open)}
              className="group min-w-0"
            >
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between rounded-lg border border-port-border px-3 py-2 text-sm font-medium text-gray-300 hover:bg-port-border/30 lg:hidden">
                Render options
                <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" aria-hidden="true" />
              </summary>
              <div className="mt-3 min-w-0 lg:mt-0">
                <ImageTo3dRenderOptions
                  stepsSupported={selectedTarget?.supportsRenderOptions?.steps !== false}
                  detailSupported={selectedTarget?.supportsRenderOptions?.detail !== false}
                  alphaModeSupported={selectedTarget?.supportsRenderOptions?.alphaMode !== false}
                  detail={detail}
                  onDetailChange={setDetail}
                  alphaMode={alphaMode}
                  onAlphaModeChange={setAlphaMode}
                  normalMapSupported={selectedTarget?.supportsRenderOptions?.normalMap !== false}
                  normalMap={normalMap}
                  onNormalMapChange={setNormalMap}
                  steps={steps}
                  onStepsChange={setSteps}
                  seed={seed}
                  onSeedChange={setSeed}
                  keyBackground={keyBackground}
                  onKeyBackgroundChange={setKeyBackground}
                  subjectScale={subjectScale}
                  onSubjectScaleChange={setSubjectScale}
                  sourcePreviewUrl={selectedImage?.previewUrl || null}
                  disabled={generating}
                />
              </div>
            </details>
          </div>
        </section>

        {/* Generated-mesh preview. Driven by `?glb=` so a finished render is a
            shareable, reload-safe deep link; empty until one lands. */}
        {glbFromRoute && (
          <section className="mb-6">
            <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-400">Mesh preview</h2>
            <Suspense fallback={<BrailleSpinner text="Loading 3D viewer" />}>
              <GlbViewer src={glbFromRoute} />
            </Suspense>
          </section>
        )}

        {/* Library of existing renders — each opens its `/3d/:id` detail
            view (GLB viewer + download). URL is the source of truth for what's
            open, so every card is a deep link. */}
        <section className="mb-6">
            <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-400">Your 3D models</h2>
            {blender.error && <ListLoadError className="mb-2" what="your Blender models" error={blender.error} onRetry={blender.refetch} />}
            {recordsLoading || blender.loading ? (
              <p role="status" className="py-4 text-sm text-gray-400">Loading your 3D models…</p>
            ) : recordsError && library.length === 0 ? (
              <EmptyState
                icon={AlertTriangle}
                headingLevel={3}
                title="Could not load your 3D models"
                message="Retry to load your model collection."
                actionLabel="Retry loading models"
                onAction={loadRecords}
              />
            ) : library.length === 0 && blender.error ? null : library.length === 0 ? (
              <div className="rounded-xl border border-port-border bg-port-card">
                <EmptyState
                  icon={Boxes}
                  headingLevel={3}
                  title="No 3D models yet"
                  message="Your generated models will appear here. Select a source image above and click Generate 3D to create your first model."
                  actionLabel="Select a source image"
                  onAction={() => setPickerOpen(true)}
                />
              </div>
            ) : (
              <>
              {recordsError && <ListLoadError className="mb-2" what="your image-to-3D models" onRetry={loadRecords} />}
              <SearchField label="Search 3D models" placeholder="Search by name…" value={nameQuery}
                onChange={(q) => updateParams({ q }, { replace: true })} results={shown.length} className="mb-3 sm:max-w-xs" />
              {shown.length === 0 && <p className="py-4 text-sm text-gray-400">No 3D models match “{nameQuery}”.</p>}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {shown.map((item) => (
                  <div key={item.key} className="relative">
                    <Link
                      to={item.to}
                      className="group block overflow-hidden rounded-lg border border-port-border bg-port-card hover:border-port-accent"
                    >
                      <div className="relative flex aspect-square items-center justify-center bg-port-bg">
                        {item.image && (
                          <MediaImage
                            thumbnail
                            src={item.image}
                            alt={item.name || 'Source image'}
                            className="h-full w-full object-cover opacity-90 group-hover:opacity-100"
                          />
                        )}
                        {item.blender && <Boxes className="h-10 w-10 text-gray-600" aria-hidden="true" />}
                        {item.blender && <Pill size="xs" tone="accent" className="absolute left-1.5 top-1.5">Blender</Pill>}
                        {item.ready && (
                          <span className="port-media-overlay-strong absolute right-1.5 top-1.5 rounded p-1 text-port-success">
                            <Boxes className="h-3.5 w-3.5" />
                          </span>
                        )}
                      </div>
                      <div className="p-2">
                        <p className="truncate text-xs font-medium text-white" title={item.name}>{item.name || 'Untitled'}</p>
                        <div className="mt-0.5 flex items-center justify-between gap-1">
                          <span className={`text-[11px] ${item.status.className}`}>{item.status.label}</span>
                          <span className="text-[11px] text-gray-500">{timeAgo(item.updatedAt)}</span>
                        </div>
                      </div>
                    </Link>
                    {item.worlds?.length > 0 && (
                      <p className="mt-1 truncate text-[11px] text-gray-500">
                        In {item.worlds.map((world, index) => (
                          <span key={world.id}>{index > 0 && ', '}<Link to={`/world-builder/${encodeURIComponent(world.id)}`} className="text-port-accent hover:underline">{world.name}</Link></span>
                        ))}
                      </p>
                    )}
                    {item.generating && (
                      <StopRunButton
                        onStop={() => cancelImageTo3dModel(item.key, { silent: true })}
                        className="port-media-overlay-strong absolute bottom-12 right-1.5"
                      />
                    )}
                  </div>
                ))}
              </div>
              </>
            )}
        </section>

        {/* Install/repair lives under Models → 3D — these are on-device runtimes, not
            renders — so the generate flow just names the state and links there (#4728). */}
        <section className="rounded-xl border border-port-border bg-port-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white">Runtimes</h2>
              {runtimeSummary && <p className="mt-1 text-xs text-gray-400">{runtimeSummary}</p>}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Link
                to="/models/3d"
                className="inline-flex items-center gap-1.5 rounded-md border border-port-border px-3 py-1.5 text-xs text-gray-300 hover:border-port-accent hover:text-white"
              >
                <Settings2 className="h-3.5 w-3.5" /> Manage runtimes
              </Link>
            </div>
          </div>
        </section>

        {/* Searchable render-history picker (reused from Image Gen). Selecting an
            image drives `?image=` so the choice is deep-linkable. */}
        <GalleryImagePicker open={pickerOpen} onClose={() => setPickerOpen(false)} onSelect={handlePick} allowUpload />
      </div>
    </div>
  );
}
