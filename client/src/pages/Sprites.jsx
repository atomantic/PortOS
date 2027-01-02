import { Suspense, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import { PersonStanding, LayoutGrid, Images, Scissors, Film } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import EmptyState from '../components/EmptyState';
import ListLoadError from '../components/ui/ListLoadError.jsx';
import toast from '../components/ui/Toast';
import { lazyWithReload } from '../lib/lazyWithReload';
import useListResource from '../hooks/useListResource.js';
import {
  listSpriteRecords, getSpriteRecord,
  generateSpriteWalk, generateSpriteTrack, generateSpriteReference, listSpriteThumbnails,
  listSpriteAnimationProviders,
} from '../services/apiSprites.js';
import { getSettings } from '../services/apiSystem.js';
import { deriveAvailableBackends, renderPinLadder } from '../lib/imageGenBackends.js';
import { GROK_VIDEO_DEFAULT_DURATION } from '../lib/grokVideoClip.js';
import {
  correctionPromptPayload, anchorCorrectionKey, walkCorrectionKey,
  AMBIENT_REFERENCE_CORRECTION_KEY,
} from '../components/sprites/CorrectionNote.jsx';

import ReferenceWorkflow from '../components/sprites/ReferenceWorkflow.jsx';
import WalkWorkflow from '../components/sprites/WalkWorkflow.jsx';
import TrackWorkflow from '../components/sprites/TrackWorkflow.jsx';
import SpriteCatalog from '../components/sprites/SpriteCatalog.jsx';
import SpriteDetailHeader from '../components/sprites/SpriteDetailHeader.jsx';
import ImportPanel from '../components/sprites/ImportPanel.jsx';
import NewSpritePanel from '../components/sprites/NewSpritePanel.jsx';
import SpriteSearch from '../components/sprites/SpriteSearch.jsx';
import TabPills, { TabPanel } from '../components/ui/TabPills.jsx';
import useDrawerTab from '../hooks/useDrawerTab.js';
import { useSocketResource } from '../hooks/useSocketResource.js';
import { useSpritePendingRenders } from '../hooks/useSpritePendingRenders.js';
import { buildCollectionActions } from '../lib/spriteCollectionActions.js';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';
import useRecordTitle from '../hooks/useRecordTitle.js';

// Secondary detail tools stay out of the `/sprites` library catalog chunk until
// a user opens Loop Trimmer, Animation Types, ambient/publish, or asset cards.
const AmbientWorkflow = lazyWithReload(() => import('../components/sprites/AmbientWorkflow.jsx'));
const AnimationTypesDrawer = lazyWithReload(() => import('../components/sprites/AnimationTypesDrawer.jsx'));
const LoopTrimmer = lazyWithReload(() => import('../components/sprites/LoopTrimmer.jsx'));
const PublishWorkflow = lazyWithReload(() => import('../components/sprites/PublishWorkflow.jsx'));
const AssetCollection = lazyWithReload(() => import('../components/sprites/AssetCollection.jsx'));

// Sprite Manager: library over imported production sprites — characters
// (reference sets, walk strips, runtime atlases) and props atlas families —
// plus the source-tree importer (#2895), the phase-2 reference workflow
// (create a character, generate + freeze the main reference, derive + lock
// the 8 directional anchors — #2896), and the phase-3 walk workflow (one
// grok i2v clip per anchor, deterministic packaging, per-direction approval
// into the finalized walk set — #2897). Publish lands in phase 4.

const SPRITE_EVENTS = ['sprites:changed'];
const isActiveSpriteRun = (run) => run?.status === 'rendering' || run?.status === 'postprocessing';

const loadSpriteRecords = () => listSpriteRecords({ silent: true, view: 'summary' });
const loadAnimationProviders = async () => {
  const res = await listSpriteAnimationProviders({ silent: true });
  return Array.isArray(res?.providers) ? res.providers : [];
};
const loadImageBackends = async () => {
  const settings = await getSettings({ silent: true });
  return deriveAvailableBackends(settings, { excludeExternal: true });
};

export default function Sprites() {
  const { id } = useParams();
  const navigate = useNavigate();
  const spriteResource = useListResource(loadSpriteRecords);
  const {
    items: records, state: recordsState, error: recordsError, retry: retryRecords, setItems: setRecords,
  } = spriteResource;
  const {
    data: detail, error: detailError, refetch: refreshDetail, updateData: setDetail,
  } = useSocketResource(
    () => id ? getSpriteRecord(id, { silent: true }) : Promise.resolve(null),
    { events: SPRITE_EVENTS, resourceKey: id, matchesEvent: payload => Boolean(id) && payload?.recordId === id },
  );
  const detailState = detailError
    ? ([400, 404].includes(detailError.status) ? 'missing' : 'error')
    : detail ? 'loaded' : 'loading';
  // `detail` trails the route by one refetch, so only a record for THIS id names the page.
  useRecordTitle(detail?.record && detail.record.id === id ? detail.record.name : undefined);
  // Catalog card thumbnails: id → record-relative locked main-reference path.
  // Only characters with a frozen main reference have one; everything else
  // falls back to its group icon.
  const [thumbs, setThumbs] = useState(() => new Map());
  const goto = useCallback((rid) => navigate(`/sprites/${rid}`), [navigate]);

  const refresh = useCallback(() => {
    retryRecords();
  }, [retryRecords]);

  // Catalog thumbnails are only shown on the Library view (`!id`), and
  // listSpriteThumbnails is an O(records) disk scan — so fetch them when the
  // catalog is on screen, NOT from refresh() (which rides walk/reference render
  // refreshes on the detail page). Best-effort: a failed fetch just falls back to
  // icon placeholders. Re-runs whenever we return to the catalog, so a main
  // reference locked (or an asset added) on a detail page shows on the way back.
  useEffect(() => {
    if (id) return undefined;
    let stale = false;
    listSpriteThumbnails({ silent: true })
      .then((thumbList) => { if (!stale) setThumbs(new Map((thumbList || []).map((t) => [t.id, t.path]))); })
      .catch(() => {});
    return () => { stale = true; };
  }, [id]);

  // `/sprites` now lands on the Library catalog (the user's ask — no more
  // auto-opening the most recent sprite). Records are reached by picking a card
  // or the header search, both of which navigate to `/sprites/:id`.

  // Reactive list updates for record CRUD from the catalog — rename patches the
  // matching row (and the open detail, if it's the same record) in place;
  // delete drops it. No full refetch (project convention). The stale thumbs
  // entry needs no pruning — a deleted record is filtered out of `records`, so
  // no card renders for it and its thumbnail is never read again.
  const onRecordRenamed = useCallback((updated) => {
    setRecords((prev) => (prev || []).map((r) => (r.id === updated.id ? { ...r, ...updated } : r)));
    setDetail((prev) => (prev?.record?.id === updated.id
      ? { ...prev, record: { ...prev.record, ...updated } }
      : prev));
  }, [setDetail]);
  const onRecordDeleted = useCallback((deletedId) => {
    setRecords((prev) => (prev || []).filter((r) => r.id !== deletedId));
    toast.success('Sprite deleted');
    // Deleting the sprite you're viewing drops you back to the catalog.
    if (id === deletedId) navigate('/sprites');
  }, [id, navigate]);

  const onWorkflowChanged = useCallback(() => {
    refresh();
    return refreshDetail();
  }, [refresh, refreshDetail]);

  // In-flight render tracking is owned HERE rather than inside each workflow
  // (#2931): the asset collection's Regenerate buttons fire the same two
  // endpoints the workflows do, so they must share one map — two hook
  // instances would each rehydrate independently and let a Regenerate in the
  // collection leave the workflow's Generate button enabled (a second paid
  // render for the same direction). Hooks can't be conditional, so both run
  // for every record and no-op on a null/props record.
  const walkRenders = useSpritePendingRenders({
    recordId: id || null,
    kind: 'video',
    tagKey: 'spriteWalk',
    tagField: 'direction',
    failMessage: (direction, job) => `Walk render failed for ${direction}: ${job?.error || 'see media jobs'}`,
  });
  const referenceRenders = useSpritePendingRenders({
    recordId: id || null,
    kind: 'image',
    tagKey: 'spriteRef',
    tagField: 'target',
  });

  // Correction guidance for EVERY regeneration surface is page-owned (#2964,
  // extended to the main reference and every animation track's surfaces by
  // #3134) so a workflow panel and the asset-collection Regenerate button
  // read/write ONE source: a correction typed on either surface applies to the
  // other AND rides along as `correctionPrompt` on whichever re-roll fires.
  // Keys are namespaced PER SURFACE by `lib/spriteCorrections.js` — anchors keep
  // the bare direction, everything else prefixes — so an anchor's still-image
  // note can't leak into that direction's walk video. Every key is identical
  // across characters, so reset on record switch to keep a leftover note from
  // bleeding into the next sprite (the reset ReferenceWorkflow used to own
  // before the state was lifted).
  const [corrections, setCorrections] = useState({});
  useEffect(() => { setCorrections({}); }, [id]);

  // Workspace tab (Library / Loop Trimmer) and the run the trimmer is open for
  // live in the URL (#2933) so the active workspace is deep-linkable
  // (`?spriteTab=trimmer&run=<runId>`) — the same "URL is the source of truth
  // for what's open" rule the rest of the app follows. Switching records via
  // navigate() drops the search entirely, resetting the tab to Library.
  const [searchParams, setSearchParams] = useSearchParams();
  const [spriteTab, setSpriteTab] = useDrawerTab('spriteTab', 'library', ['library', 'trimmer']);
  const trimRunParam = searchParams.get('run');
  // The animation-types drawer (#3153) is library-wide, not per-record, so its
  // open state lives in its own search param — deep-linkable per the "URL is the
  // source of truth for what's open" rule, and independent of `spriteTab`/`run`.
  const animationTypesOpen = searchParams.get('animationTypes') === '1';
  const setAnimationTypesOpen = useCallback((next) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next) params.set('animationTypes', '1');
      else params.delete('animationTypes');
      return params;
    });
  }, [setSearchParams]);
  // Same deal for the "New Sprite" modal — library-wide, and now openable from
  // two places (the header button and the empty-library call to action), so its
  // open state belongs in the URL rather than inside the panel.
  const newSpriteOpen = searchParams.get('newSprite') === '1';
  const setNewSpriteOpen = useCallback((next) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next) params.set('newSprite', '1');
      else params.delete('newSprite');
      return params;
    });
  }, [setSearchParams]);
  // Open the trimmer deep-linked to a run. `replace` keeps an in-trimmer source
  // switch out of history; the default push lets Back return to the Library.
  const openTrimmer = useCallback((runId, { replace = false } = {}) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('spriteTab', 'trimmer');
      if (runId) next.set('run', runId); else next.delete('run');
      return next;
    }, replace ? { replace: true } : undefined);
  }, [setSearchParams]);

  // Clip length is a per-render choice (how much source footage grok gives the
  // packer) and stays page state so a Regenerate fired from an asset card honors
  // what the user picked in the walk panel. Frame count + preview fps are NOT
  // sent at all: they are pinned per walk SET on the server (#2985), and an
  // omitted geometry adopts that target. Echoing the client's copy back would
  // only add a staleness window — `detail` trails the server by one refetch, so
  // a render fired right after a target change would 409 against a value the UI
  // is no longer showing.
  const [duration, setDuration] = useState(GROK_VIDEO_DEFAULT_DURATION);

  // WHICH engine renders the clip (#4876) — the cloud grok lane or the local
  // MiniMax H3 one. Page state for the same reason `duration` is: a Regenerate
  // fired from an asset card must use the lane the user picked in the walk
  // panel, not a second copy that drifted from it.
  const animProvidersResource = useListResource(loadAnimationProviders);
  const {
    items: animationProviders, error: animProvidersError, retry: retryAnimProviders,
  } = animProvidersResource;
  const [animationProvider, setAnimationProvider] = useState('grok');

  // Image-backend availability + the selected backend `mode` are page-owned
  // (#2938): both ReferenceWorkflow's picker and the asset collection's anchor
  // Regenerate must read ONE mode, or a card re-roll would use a different
  // backend than the one the user picked in the workflow.
  const imageBackendsResource = useListResource(loadImageBackends);
  const {
    items: imageBackends, state: imageBackendsState, error: imageBackendsError, retry: retryImageBackends,
  } = imageBackendsResource;
  const [imageMode, setImageMode] = useState('');

  useEffect(() => {
    if (imageBackendsState === 'ready' && imageBackends.length > 0) {
      setImageMode((m) => m || imageBackends[0]?.id || '');
    }
  }, [imageBackendsState, imageBackends]);
  const hasImageBackend = Array.isArray(imageBackends) && imageBackends.length > 0;

  // Seed the page-owned backend picker from an opened record's persisted
  // render pin (#3231 Phase 3) — but only when that backend is actually
  // available, so a pinned-but-since-disabled backend degrades to the server
  // ladder's graceful fallback instead of being sent as an explicit (and
  // erroring) body.mode. Unpinned records keep the current page mode.
  // `imageBackends || []` rather than `imageBackends`: `renderPinLadder` reads
  // `null` as "availability unknown, don't gate", but this seat is a one-way
  // seed into page state — a pin applied before the backend list lands would
  // stick even if that backend turns out to be disabled. The effect re-runs
  // once `imageBackends` loads, so gating on the loaded list loses nothing.
  const detailPinMode = detail?.record?.imageMode || '';
  const detailRecordId = detail?.record?.id || '';
  const seedPinMode = useMemo(
    () => renderPinLadder([{ imageMode: detailPinMode }], imageBackends || []).mode,
    [detailPinMode, imageBackends],
  );
  useEffect(() => {
    if (seedPinMode) setImageMode(seedPinMode);
  }, [seedPinMode, detailRecordId]);

  // Run ids the walk selection has approved. An approved run's strip/frames
  // never move on disk (approval is recorded in the selection, not the path),
  // so the pure path classifier still reads them as `candidate` — the asset
  // collection promotes them to `approved` for their badge from this set.
  const approvedRunIds = useMemo(() => {
    const set = new Set();
    const collect = (dirs) => {
      for (const d of Object.values(dirs || {})) {
        if (d?.status === 'approved' && d.runId) set.add(d.runId);
      }
    };
    collect(detail?.walk?.selection?.directions);
    collect(detail?.walk?.walkSet?.directions);
    // Every non-walk track's approvals, keyed by track id (#3136) — so a
    // user-defined track's approved runs badge correctly with nothing added here.
    for (const state of Object.values(detail?.tracks || {})) {
      collect(state?.selection?.directions);
      collect(state?.set?.directions);
    }
    return set;
  }, [detail]);

  // Both generators share the reserve → submit → resolve/cancel dance; only
  // the endpoint, its args, and the fail message differ. The hook's setters
  // are stable identities, so depending on THEM (not the whole render-tracking
  // object, which is a fresh literal each render) keeps the memoized action
  // closures below from rebuilding every render.
  const { beginSubmit: walkBegin, resolveSubmit: walkResolve, cancelSubmit: walkCancel } = walkRenders;
  const { beginSubmit: refBegin, resolveSubmit: refResolve, cancelSubmit: refCancel } = referenceRenders;
  // Since the render-tracking hook is now page-owned and survives a record
  // switch (it clears its map on switch), a submit started for record A that
  // resolves AFTER navigating to B would otherwise land A's jobId in B's map
  // (a spurious "Rendering…" on a direction B isn't rendering). Capture the
  // record the submit belongs to and skip resolve/cancel if we've moved on —
  // the switch already wiped A's sentinel, so there's nothing to clean up.
  const idRef = useRef(id);
  useEffect(() => { idRef.current = id; }, [id]);
  const submitRender = useCallback(async (begin, resolve, cancel, key, call, failMessage, onSuccess) => {
    const startId = idRef.current;
    begin(key);
    try {
      // Anchor renders go through the media-job queue (jobId); the walk render
      // is an observable grok-tui run (runId, no media job). Either reserves
      // the key so a double-submit can't fire two paid renders.
      const result = await call();
      if (idRef.current === startId) { resolve(key, result?.jobId || result?.runId); onSuccess?.(); }
    } catch (err) {
      if (idRef.current === startId) cancel(key);
      toast.error(err?.message || failMessage);
    }
  }, []);

  // The direction's walk-scoped correction (#3134) rides along, read from the
  // SAME page-owned map both WalkWorkflow's card and the asset-collection walk
  // card write — so a note typed on either surface applies to whichever
  // Generate the user clicks. The key is walk-namespaced, so an anchor
  // (still-image) note can never leak into the video prompt.
  const generateWalk = useCallback((direction, { returnToIdleAnchor = false } = {}) => submitRender(
    walkBegin, walkResolve, walkCancel, direction,
    () => generateSpriteWalk(id, {
      direction,
      duration,
      provider: animationProvider,
      ...(animationProvider === 'local' ? { returnToIdleAnchor } : {}),
      ...correctionPromptPayload(corrections, walkCorrectionKey(direction), { verbatim: animationProvider === 'local' }),
    }, { silent: true }),
    `Failed to queue ${direction} walk`,
    // Refetch immediately so the server's 'rendering' run lands before the
    // job reconciliation evicts the optimistic key — otherwise the Generate
    // button briefly re-enables and a second click would 409 the in-flight
    // render. The server guard is the real backstop; this closes the UI gap.
    onWorkflowChanged,
  ), [id, duration, animationProvider, corrections, walkBegin, walkResolve, walkCancel, submitRender, onWorkflowChanged]);

  // ONE submit path for every non-walk track (#3136) — the track id is a
  // parameter, so a user-defined track needs no new handler here.
  //
  // Kept separate from `generateWalk` for the same reason the scanner clone was:
  // each track has its own server-side in-flight guard and its own finalized set,
  // so a track render must not occupy the walk direction's optimistic
  // reservation (both can legitimately be authored at once), and each owns its
  // short default source clip rather than inheriting the walk duration picker.
  // The immediate refetch persists the observable TUI run for review.
  // The caller supplies both the request `direction` (present only for a
  // directional track) and the `correctionKey` for the card that was clicked —
  // TrackWorkflow already holds the definition and the facing, so deciding both
  // there keeps this handler dependency-light and therefore stable across the 4s
  // detail refresh, which replaces `detail` wholesale and would otherwise churn
  // every memoized track section.
  const generateTrack = useCallback(async (trackId, { direction, correctionKey, returnToIdleAnchor = false }) => {
    try {
      await generateSpriteTrack(id, trackId, {
        ...(direction ? { direction } : {}),
        provider: animationProvider,
        ...(animationProvider === 'local' ? { returnToIdleAnchor } : {}),
        ...correctionPromptPayload(corrections, correctionKey, { verbatim: animationProvider === 'local' }),
      }, { silent: true });
      onWorkflowChanged();
    } catch (err) {
      toast.error(err?.message || `Failed to queue the ${trackId} render`);
    }
  }, [id, animationProvider, corrections, onWorkflowChanged]);

  // The ambient main takes BOTH inputs: `designPrompt` replaces the design
  // outright, while the correction (#3134) keeps it and fixes one thing about
  // the last render.
  const generateAmbientReference = useCallback((designPrompt) => submitRender(
    refBegin, refResolve, refCancel, 'main',
    () => generateSpriteReference(id, {
      target: 'main', designPrompt,
      ...(imageMode ? { mode: imageMode } : {}),
      ...correctionPromptPayload(corrections, AMBIENT_REFERENCE_CORRECTION_KEY),
    }, { silent: true }),
    'Failed to queue ambient reference',
    onWorkflowChanged,
  ), [id, imageMode, corrections, refBegin, refResolve, refCancel, submitRender, onWorkflowChanged]);

  // One section per non-walk track this record's kind carries (#3136), rendered
  // in registry order from the server's keyed `tracks` payload. The list is DATA,
  // so a user-defined track appears here without a page edit — which is the
  // client-side half of "an animation type is a row, not a code path". Keyed by
  // track id so switching records can't carry one track's card state into
  // another's.
  const trackSections = useMemo(() => Object.entries(detail?.tracks || {}).map(([trackId, state]) => (
    <TrackWorkflow
      key={trackId}
      record={detail.record}
      reference={detail.reference}
      state={state}
      onGenerate={generateTrack}
      onChanged={onWorkflowChanged}
      corrections={corrections}
      onCorrectionChange={setCorrections}
      providers={animationProviders}
      provider={animationProvider}
      onProviderChange={setAnimationProvider}
      providersError={animProvidersError}
      onRetryProviders={retryAnimProviders}
    />
  )), [
    detail?.tracks, detail?.record, detail?.reference, generateTrack, onWorkflowChanged, corrections,
    animationProviders, animationProvider, animProvidersError, retryAnimProviders,
  ]);


  // `mode` is the workflow-selected backend, threaded from the asset card via
  // buildCollectionActions (#2938) so a re-roll uses the same backend the
  // Reference workflow would, not the server default. Falls back to the
  // page-level selection when a caller omits it. The direction's shared
  // correction (#2964) rides along as `correctionPrompt` via the same
  // `correctionPromptPayload` fragment the ReferenceWorkflow anchor re-roll
  // uses, so the asset-card re-roll sends byte-identical guidance.
  const generateAnchor = useCallback((direction, mode) => submitRender(
    refBegin, refResolve, refCancel, direction,
    () => generateSpriteReference(id, {
      target: direction,
      ...((mode || imageMode) ? { mode: mode || imageMode } : {}),
      ...correctionPromptPayload(corrections, anchorCorrectionKey(direction)),
    }, { silent: true }),
    `Failed to queue ${direction} render`,
  ), [id, imageMode, corrections, refBegin, refResolve, refCancel, submitRender]);

  const collectionActions = useMemo(() => {
    if (detail?.record?.kind !== 'character') return null;
    return buildCollectionActions({
      detail,
      walkPending: walkRenders.pendingJobs,
      referencePending: referenceRenders.pendingJobs,
      generateWalk,
      generateAnchor,
      hasBackend: hasImageBackend,
      mode: imageMode,
      // "Edit in Loop Trimmer" from an asset card now switches to the trimmer
      // workspace deep-linked to the run, instead of scrolling to an inline panel.
      onRequestTrim: (runId) => openTrimmer(runId),
    });
  }, [detail, walkRenders.pendingJobs, referenceRenders.pendingJobs, generateWalk, generateAnchor, hasImageBackend, imageMode, openTrimmer]);

  const currentDetail = detail?.record?.id === id ? detail : null;
  const hasActiveRender = Boolean(id) && (
    Object.keys(referenceRenders.pendingJobs).length > 0
    || Object.keys(walkRenders.pendingJobs).length > 0
    || (currentDetail?.walk?.runs || []).some(isActiveSpriteRun)
    || Object.values(currentDetail?.tracks || {}).some((track) => (track?.runs || []).some(isActiveSpriteRun))
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Library-wide controls sit in the title bar: a "Library" link back to
          the catalog (only while a sprite is open), search, and the
          create/import actions — no left sidebar, so the catalog/detail pane
          below runs full width. */}
      <PageHeader
        icon={PersonStanding}
        title="Sprite Manager"
        actions={(
          <>
            {hasActiveRender && <RenderPracticeOffer />}
            {id && (
              <button
                type="button"
                onClick={() => navigate('/sprites')}
                className="flex items-center gap-2 px-3 py-1.5 bg-port-card border border-port-border hover:border-port-accent text-gray-300 rounded text-sm"
              >
                <LayoutGrid className="w-4 h-4" /> Library
              </button>
            )}
            {records?.length > 0 && <SpriteSearch records={records} onSelect={goto} />}
            {/* Library-wide, so it sits beside create/import and is reachable from
                the bare /sprites catalog as well as an open record. */}
            <button
              type="button"
              onClick={() => setAnimationTypesOpen(true)}
              className="flex items-center gap-2 px-3 py-1.5 bg-port-card border border-port-border hover:border-port-accent text-gray-300 rounded text-sm"
            >
              <Film className="w-4 h-4" /> Animation types
            </button>
            <NewSpritePanel
              open={newSpriteOpen}
              showTrigger={!(recordsState === 'ready' && records.length === 0)}
              onOpenChange={setNewSpriteOpen}
              onCreated={(record) => { refresh(); navigate(`/sprites/${record.id}`); }}
            />
            {/* Re-import while a sprite is open must refresh the open detail too,
                not just the library list. */}
            <ImportPanel onImported={() => { refresh(); if (id) refreshDetail(); }} />
          </>
        )}
      />
      <div className="flex-1 min-h-0 overflow-auto p-4">
      <div>
        <section className="min-w-0">
          {!id ? (
            // The bare /sprites route IS the Library catalog now.
            recordsState === 'loading' ? (
              <PageSkeleton
                header="none"
                label="Loading sprite library"
                layout="grid"
                cards={10}
                gridColsClass="grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
              />
            ) : recordsState === 'error' ? (
              <ListLoadError what="sprites" error={recordsError} onRetry={retryRecords} />
            ) : records.length === 0 ? (
              <EmptyState
                icon={PersonStanding}
                title="No sprites yet"
                message="Create a character or props sprite here, or import a production set from a sprite-pipeline checkout."
                actionLabel="Create your first sprite"
                onAction={() => setNewSpriteOpen(true)}
              />
            ) : (
              <SpriteCatalog
                records={records}
                thumbs={thumbs}
                onOpen={goto}
                onRenamed={onRecordRenamed}
                onDeleted={onRecordDeleted}
              />
            )
          ) : detailState === 'missing' ? (
            <div className="text-sm text-gray-400">
              Sprite not found.{' '}
              <button onClick={() => navigate('/sprites')} className="text-port-accent hover:underline">Back to the library</button>
            </div>
          ) : detailState === 'error' ? (
            <div className="text-sm text-gray-400">
              Failed to load this sprite.{' '}
              <button onClick={() => refreshDetail()} className="text-port-accent hover:underline">Retry</button>
            </div>
          ) : !detail ? (
            <PageSkeleton header="none" label="Loading sprite" cards={3} sidebar={false} />
          ) : (
            <div className="space-y-4">
              <SpriteDetailHeader
                record={detail.record}
                onRenamed={onRecordRenamed}
                onDeleted={onRecordDeleted}
              />
              {/* Assets / Loop Trimmer workspaces (#2933). The trimmer is
                  character-only (it trims packaged walk runs), so non-character
                  records skip the tab bar and always show their asset library.
                  The tab id stays 'library' so existing `?spriteTab=library`
                  deep links keep working; only its label reads "Assets" now
                  that "Library" means the top-level catalog. */}
              {detail.record.kind === 'character' && (
                <TabPills
                  variant="pills"
                  size="sm"
                  ariaLabel="Sprite workspace"
                  controlsIdPrefix="sprite-panel"
                  tabs={[
                    { id: 'library', label: 'Assets', icon: Images },
                    { id: 'trimmer', label: 'Loop Trimmer', icon: Scissors },
                  ]}
                  activeTab={spriteTab}
                  onChange={setSpriteTab}
                />
              )}
              <TabPanel prefix="sprite-panel" tabId={detail.record.kind === 'character' ? spriteTab : null} className="space-y-4">
              {detail.record.kind === 'character' && spriteTab === 'trimmer' ? (
                <Suspense fallback={<PageSkeleton layout="cards" label="Loading loop trimmer" cards={1} />}>
                  <LoopTrimmer
                    record={detail.record}
                    walk={detail.walk}
                    assets={detail.assets}
                    runId={trimRunParam}
                    onSelectRun={(runId) => openTrimmer(runId, { replace: true })}
                    onSaved={onWorkflowChanged}
                  />
                </Suspense>
              ) : (
                <>
                  {detail.record.kind === 'character' && (
                    <>
                      {/* Keyed by record so local state and in-flight submit guards
                          never bleed across character switches. */}
                      <ReferenceWorkflow
                        key={detail.record.id}
                        record={detail.record}
                        reference={detail.reference}
                        renders={referenceRenders}
                        corrections={corrections}
                        onCorrectionChange={setCorrections}
                        backends={imageBackends}
                        trackDefinitions={detail.trackDefinitions}
                        mode={imageMode}
                        onModeChange={setImageMode}
                        onChanged={onWorkflowChanged}
                        onForked={(rec) => { refresh(); navigate(`/sprites/${rec.id}`); }}
                        backendsError={imageBackendsError}
                        onRetryBackends={retryImageBackends}
                      />
                      <WalkWorkflow
                        key={detail.record.id}
                        record={detail.record}
                        reference={detail.reference}
                        walk={detail.walk}
                        renders={walkRenders}
                        duration={duration}
                        onDurationChange={setDuration}
                        providers={animationProviders}
                        provider={animationProvider}
                        onProviderChange={setAnimationProvider}
                        onGenerate={generateWalk}
                        onOpenTrimmer={openTrimmer}
                        onChanged={onWorkflowChanged}
                        corrections={corrections}
                        onCorrectionChange={setCorrections}
                        providersError={animProvidersError}
                        onRetryProviders={retryAnimProviders}
                      />
                      {trackSections}
                      {/* Keyed by record so form state and an armed publish/overwrite
                          confirmation never survive switching characters. */}
                      <Suspense fallback={<PageSkeleton layout="cards" label="Loading publish workflow" cards={1} />}>
                        <PublishWorkflow
                          key={detail.record.id}
                          record={detail.record}
                          walk={detail.walk}
                          tracks={detail.tracks}
                          trackDefinitions={detail.trackDefinitions}
                          atlas={detail.atlas}
                          onChanged={onWorkflowChanged}
                        />
                      </Suspense>
                    </>
                  )}
                  {detail.record.kind !== 'character' && (
                    <>
                      <Suspense fallback={<PageSkeleton layout="cards" label="Loading ambient workflow" cards={1} />}>
                        <AmbientWorkflow
                          record={detail.record}
                          reference={detail.reference}
                          renders={referenceRenders}
                          hasBackend={hasImageBackend}
                          mode={imageMode}
                          onGenerateReference={generateAmbientReference}
                          onChanged={onWorkflowChanged}
                          corrections={corrections}
                          onCorrectionChange={setCorrections}
                        />
                      </Suspense>
                      {trackSections}
                      <Suspense fallback={<PageSkeleton layout="cards" label="Loading publish workflow" cards={1} />}>
                        <PublishWorkflow
                          key={detail.record.id}
                          record={detail.record}
                          walk={detail.walk}
                          tracks={detail.tracks}
                          trackDefinitions={detail.trackDefinitions}
                          atlas={detail.atlas}
                          onChanged={onWorkflowChanged}
                        />
                      </Suspense>
                    </>
                  )}
                  {detail.assets.length === 0 ? (
                    <p className="text-sm text-gray-500">No assets on disk for this record.</p>
                  ) : (
                    <Suspense fallback={<PageSkeleton layout="cards" label="Loading sprite assets" cards={2} />}>
                      <AssetCollection
                        recordId={detail.record.id}
                        assets={detail.assets}
                        actions={collectionActions}
                        approvedRunIds={approvedRunIds}
                        corrections={corrections}
                        onCorrectionChange={setCorrections}
                        onDeleted={onWorkflowChanged}
                      />
                    </Suspense>
                  )}
                </>
              )}
              </TabPanel>
            </div>
          )}
        </section>
      </div>
      </div>
      {/* Rendered last so the slide-in panel layers over the catalog/detail pane.
          A newly-authored type only reaches an OPEN record's workflow list on the
          next detail fetch — so refetch when the drawer reports a change, and skip
          the (recursive-readdir) detail fetch entirely on a peek-and-close. */}
      {animationTypesOpen && (
        <Suspense fallback={null}>
          <AnimationTypesDrawer
            open={animationTypesOpen}
            onClose={(changed) => {
              setAnimationTypesOpen(false);
              if (changed && id) refreshDetail();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
