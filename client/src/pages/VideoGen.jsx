import ShotContinuityLedger from '../components/continuity/ShotContinuityLedger.jsx';
import { continuityFields, continuityShotOf } from '../lib/continuityHandoff.js';
/**
 * Video Generation page (LTX models via mlx_video on macOS, diffusers on
 * Windows), with local, Grok, and federated render targets.
 *
 * Accepts a source image either via direct upload or via the
 * `?sourceImageFile=` query param so the Image Gen page can pipe a generation
 * straight into video.
 *
 * Modes (UI state, also forwarded to the backend as `mode`):
 *   - text:   pure text-to-video
 *   - image:  image-to-video (one source image, current I2V behavior)
 *   - fflf:   first frame + last frame (two images — backend support is
 *             experimental; mlx_video only supports a single conditioning
 *             frame, so when both are provided the last is ignored)
 *   - extend: pick a previous render → its last frame becomes the source
 *             image for a new image-to-video generation
 *   - a2v:    audio-to-video (uploaded WAV/MP3 drives the video's motion +
 *             audio track) — LTX, or MiniMax H3 Ref2VA with an image
 *   - ic-*:   IC-LoRA remix modes (issue #3100) — a reference clip drives the
 *             render through ICLoraPipeline with a per-mode IC-LoRA fused into
 *             Stage 1. Today: `ic-control` (structure/motion from a depth/pose/
 *             edge clip) and `ic-colorize` (color restored onto a B&W clip).
 *             dgrauet/ltx2 runtime only; the mode list comes from
 *             IC_LORA_MODES in lib/videoGenParams.js.
 *
 * Form state, the URL-param prefill paths, the mode/backend transitions, and
 * `buildGeneratePayload()` live in `useVideoGenForm` (issue #3291), which
 * returns one named group per concern. This page wires the fetched context
 * (status, model context, history, weights) and the run pipeline to the panels
 * in `components/videoGen/`, handing each panel only the groups it renders.
 * The durable server queue owns queued work; each render target drains
 * through its own lane.
 *
 * "Add to queue" submits immediately to the durable server queue. That is
 * important for mixed-target work: a Grok submission can start in its cloud
 * lane while a local render occupies the GPU lane, and a federated peer owns
 * the queue for the work it receives.
 */

import { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from '../lib/router/index.js';
import PageLoader from '../components/PageLoader';
import { lazyWithReload } from '../lib/lazyWithReload';
import MediaOptionsDisclosure from '../components/media/MediaOptionsDisclosure';
import MediaSettingsDrawer from '../components/settings/MediaSettingsDrawer';
import RuntimeInstallModal from '../components/install/RuntimeInstallModal';
import RenderStatusCard from '../components/videoGen/RenderStatusCard';
import VideoGenGallery from '../components/videoGen/VideoGenGallery';
import VideoGenStatusBar, { VideoGenActionBar } from '../components/videoGen/VideoGenStatusBar';
import { VideoGenBackendSwitch, VideoGenModeSwitch } from '../components/videoGen/VideoGenLaneSwitches';
import VideoGenFormNotices from '../components/videoGen/VideoGenFormNotices';
import VideoGenPromptField from '../components/videoGen/VideoGenPromptField';
import VideoGenPrimaryActions from '../components/videoGen/VideoGenPrimaryActions';
import VideoGenPromptStylePanel from '../components/videoGen/VideoGenPromptStylePanel';
import VideoGenSourceInputsPanel from '../components/videoGen/VideoGenSourceInputsPanel';
import VideoGenRenderSettingsPanel, { VideoGenAdvancedRenderSettings } from '../components/videoGen/VideoGenRenderSettingsPanel';
import VideoGenEpisodeDrawer from '../components/videoGen/VideoGenEpisodeDrawer';
import GalleryImagePicker from '../components/imageGen/GalleryImagePicker';
import MediaPreview from '../components/media/MediaPreview';
import VideoUpscaleDrawer from '../components/media/VideoUpscaleDrawer';
import MediaJobsQueue from '../components/media/MediaJobsQueue';
import toast from '../components/ui/Toast';
import { useVideoGenForm } from '../components/videoGen/useVideoGenForm.js';
import { useVideoGenServiceStatus } from '../hooks/useVideoGenServiceStatus.js';
import { useVideoGenEpisodeImport } from '../hooks/useVideoGenEpisodeImport.js';
import { useVideoGenHistory } from '../hooks/useVideoGenHistory.js';
import { useVideoGenRemixHandoff } from '../hooks/useVideoGenRemixHandoff.js';
import { useVideoGenRun } from '../hooks/useVideoGenRun.js';
import { useVideoGenByovRuntime } from '../hooks/useVideoGenByovRuntime.js';
import { useVideoGenWeightAssets } from '../hooks/useVideoGenWeightAssets.js';
import { useVideoGenSubmitGates } from '../hooks/useVideoGenSubmitGates.js';
import { useReactorContinuableClips } from '../hooks/useReactorContinuableClips.js';
import { useRunwayCatalog } from '../hooks/useRunwayCatalog.js';
import { useFederatedMediaTarget } from '../hooks/useFederatedMediaTarget';
import useMediaOptionsDisclosure from '../hooks/useMediaOptionsDisclosure';
import { useModelInputPreview } from '../hooks/useModelInputPreview';
import useListResource from '../hooks/useListResource';
import { generateVideo, listLorasFull, previewVideoPrompt } from '../services/apiImageVideo.js';
import { musicVideoFilingFields, musicVideoShotOf } from '../lib/musicVideoFiling';
import { filesOntoShot, filmFilingFields, filmShotOf } from '../lib/filmFiling';
import { buildHostedVideoDisclosure } from '../lib/hostedVideoDisclosure';
import { buildMediaOptionsSummary } from '../lib/mediaOptionsSummary';
import { defaultResolutionForModel } from '../lib/videoGenResolutions';

// Stable fetcher for useListResource — the hook re-runs on identity change.
const loadLoraLibrary = () => listLorasFull({ silent: true });
const RunwayCreative = lazyWithReload(() => import('./RunwayCreative'));

export default function VideoGen() {
  const [searchParams, setSearchParams] = useSearchParams();
  const episode = useVideoGenEpisodeImport({ searchParams, setSearchParams });
  const {
    status, statusLoading, refreshStatus, refreshGrokEnabled,
    modelContextRequest, modelContext, models, refreshModelContext, laneEnabled, lanesLoading,
    byovRuntimes, backendDisclosures, displaySleepOnRender,
  } = useVideoGenServiceStatus();
  const settingsOpen = searchParams.get('settings') === '1';
  const openSettings = () => setSearchParams(prev => { const n = new URLSearchParams(prev); n.set('settings', '1'); return n; }, { preserveScroll: true });
  const closeSettings = () => {
    setSearchParams(prev => { const n = new URLSearchParams(prev); n.delete('settings'); return n; }, { replace: true, stepBack: true });
    // The drawer hosts the Grok enable toggle plus the hosted providers' API
    // key fields — re-read both so the backend switch appears/disappears
    // without a reload.
    refreshGrokEnabled();
    // Hosted-lane flags ride the model context, not the python probe.
    refreshModelContext();
    refreshStatus();
  };

  const {
    open: optionsOpen,
    toggleOpen: toggleOptionsOpen,
    expandOptions,
  } = useMediaOptionsDisclosure('videoGen');

  // Installed LoRA library — the picker filters this to the current model's
  // video family. A failed read is shown as such, with Retry, never as an
  // empty library.
  const loraLibrary = useListResource(loadLoraLibrary);

  // Federated render target (#4348). Picking a peer replaces the local runtime
  // outright — the clip is rendered there and imported back — so it feeds the
  // payload builder rather than sitting beside it.
  const remoteTarget = useFederatedMediaTarget('video');
  // `null` = no per-render override yet — follow the install default
  // (settings.videoGen.displaySleep, server-reported so it can't drift from
  // the server's own opt-in read). Set once the user touches the checkbox.
  // Computed before the form hook call because it feeds buildGeneratePayload()
  // the same way `remoteSubmissionFields` does.
  const [displaySleepOverride, setDisplaySleepOverride] = useState(null);
  const displaySleepEnabled = displaySleepOverride ?? displaySleepOnRender;
  const form = useVideoGenForm({
    models, modelContext, availableLoras: loraLibrary.items,
    grokEnabled: laneEnabled.grok, falEnabled: laneEnabled.fal, reactorEnabled: laneEnabled.reactor,
    runwayEnabled: laneEnabled.runway, geminiEnabled: laneEnabled.gemini,
    higgsfieldEnabled: laneEnabled.higgsfield, googleEnabled: laneEnabled.google, vivixEnabled: laneEnabled.vivix,
    remoteSubmissionFields: remoteTarget.isRemote ? remoteTarget.submissionFields : null,
    displaySleepEnabled,
  });
  const {
    lane, prompt: promptFields, model, sampler, frames, keyframes, extend, audio, ic, references, actions,
    grok, fal, runway, higgsfield, google, vivix, reactor,
  } = form;
  const { mode, hostedLane } = lane;
  const { currentModel } = model;

  const selectMode = lane.handleModeChange;

  // Does an external provider API own this render? Its weights, sampler and
  // encoder are all on the far side of an HTTP call, so the local STAGE: ladder
  // (download weights → load model → encode → sample → mux) describes work this
  // machine never does and no marker ever lands on — which left the status card
  // pinned on "Loading model" for the whole render. The status card swaps in the
  // short submit / render / fetch ladder instead. A federated PEER is
  // deliberately excluded: it really does load the weights and run the sampler,
  // it just does so out of view.
  const rendersOffMachine = Boolean(hostedLane);
  const rendersOnThisMachine = !rendersOffMachine && !remoteTarget.isRemote;

  // Can THIS render put the display to sleep at all? The model says whether
  // its runtime needs the mitigation (mlx only); the other clauses rule out
  // backends the mitigation never applies to. UI-only: buildGeneratePayload()
  // decides independently (from currentModel alone) whether to attach the
  // choice, since its grok/fal/reactor/remote branches already return first.
  const canSleepDisplay = !!currentModel?.sleepsDisplayDuringRender
    && rendersOnThisMachine;
  const rendersSleepDisplay = canSleepDisplay && displaySleepEnabled;

  // Every gallery-image slot on this page (both frame panels, each multi-keyframe
  // row, each IC-LoRA reference row) opens the SAME GalleryImagePicker modal the
  // Image Gen i2i form uses — a searchable thumbnail grid over the whole gallery.
  // `null` = closed; otherwise `{ kind, index? }` records which slot the pick
  // lands in, since one modal serves every slot.
  const [galleryPicker, setGalleryPicker] = useState(null);
  const handleGalleryPick = (item) => {
    const filename = item?.filename;
    if (!filename || !galleryPicker) return;
    const { kind, index } = galleryPicker;
    if (kind === 'source') frames.pickSourceImage(filename);
    else if (kind === 'last') frames.pickLastImage(filename);
    else if (kind === 'keyframe') keyframes.updateKeyframe(index, { file: filename });
    else if (kind === 'icReference') ic.updateIcReferenceImage(index, filename);
    else if (kind === 'reference') references.updateReferenceImage(index, filename);
  };

  const history = useVideoGenHistory();
  const remix = useVideoGenRemixHandoff({
    searchParams, setSearchParams, models,
    applyRemix: actions.applyRemix, applyFinish: actions.applyFinish, historyState: history,
  });
  const run = useVideoGenRun({
    onCompleted: history.refreshHistory,
    onResumed: (job) => {
      actions.applyResumedParams(job.params || {});
      // The form hook doesn't own this page-level toggle — restore it directly
      // so a reload mid-render shows the choice that render is actually keeping.
      if (job.params?.displaySleep !== undefined) setDisplaySleepOverride(!!job.params.displaySleep);
    },
  });
  const byov = useVideoGenByovRuntime({ currentModel, byovRuntimes });
  const weights = useVideoGenWeightAssets({ lane, model, ic, references, catalogLoading: modelContextRequest.state === 'loading', rendersOffMachine });

  // The form's request plus the music video it is filed under, if one is picked.
  const continuity = continuityFields(searchParams);
  const shot = continuityShotOf(searchParams);
  const [continuityRevision, setContinuityRevision] = useState(0);
  const [houseRules, setHouseRules] = useState(true);
  const houseRulesRevision = useRef(0);
  const changeHouseRules = (value) => {
    houseRulesRevision.current += 1;
    setHouseRules(value);
  };
  // A filing override belongs to the submitted draft. Reset it at queue
  // acknowledgement, never at render completion or over a newer user edit.
  const resetHouseRulesOnAccept = () => {
    const revision = houseRulesRevision.current;
    return () => {
      if (houseRulesRevision.current === revision) setHouseRules(true);
    };
  };
  const generatePayload = () => ({ ...actions.buildGeneratePayload(), ...musicVideoFilingFields(searchParams, { houseRules }), ...filmFilingFields(searchParams, { houseRules }), ...continuity });

  // The same request as Generate, each upload named instead of attached (#11317).
  const previewBody = (() => {
    const payload = generatePayload();
    const previewUploads = Object.keys(payload).filter((key) => payload[key] instanceof Blob);
    const fields = Object.fromEntries(Object.entries(payload).filter(([, value]) => !(value instanceof Blob)));
    return previewUploads.length ? { ...fields, previewUploads } : fields;
  })();
  const modelInputPreview = useModelInputPreview(previewVideoPrompt, previewBody, { enabled: promptFields.prompt.trim().length > 0, revision: continuityRevision });

  const runwayCatalog = useRunwayCatalog(lane.isRunway, mode);
  // `status.connected` reflects the LEGACY mlx_video pythonPath health. BYOV
  // runtimes resolve their own venv inside the service layer, so a missing
  // legacy pythonPath must NOT block them — gate only on `byovRuntimeMissing`
  // for those models. Without this, a user who installed ONLY a BYOV runtime
  // via the modal would stay stuck behind a "not configured" error from the
  // unrelated legacy probe.
  const notConnected = !!status && status.connected === false && !byov.needsByovProbe;
  // /status no longer gates the form's rendering, but an unanswered probe is not a healthy one.
  const interpreterPending = !status && !byov.needsByovProbe;
  const reactorContinuableClips = useReactorContinuableClips({ visibleHistory: history.visibleHistory, reactor, mode });
  const gates = useVideoGenSubmitGates({
    form, remoteTarget, rendersOffMachine, rendersOnThisMachine,
    remixHandoffPending: remix.remixHandoffPending, notConnected, interpreterPending, byov,
    blockedAsset: weights.blockedAsset, modelContext, modelContextRequest, runwayCatalog,
  });
  const { canEnqueue } = gates;
  // Only speed adapters live inside Options; model and required reference
  // inputs are now always visible.
  useEffect(() => {
    if (weights.blockedAsset?.key === 'speed-profile') expandOptions();
  }, [weights.blockedAsset?.key, expandOptions]);
  const enqueueingRef = useRef(false);
  const [enqueueing, setEnqueueing] = useState(false);

  const verifyRemoteTarget = () => {
    if (!remoteTarget.isRemote) return true;
    const fresh = remoteTarget.verify();
    if (!fresh.ok) { toast.error(fresh.message); return false; }
    return true;
  };

  const handleEnqueue = async () => {
    // Mirror the Generate guard — a BYOV runtime that isn't installed yet
    // would silently queue a doomed job that fails late in the worker with
    // VENV_MISSING, hiding the installer banner from the user. Block at
    // enqueue time so the only path forward is the install banner above.
    if (!canEnqueue || enqueueingRef.current) return;
    // A capacity window expires on the clock, so re-check the selected peer at
    // the moment this queued job is committed. The server then owns the job,
    // including any multipart uploads, and the appropriate lane can start it
    // without waiting for this tab's active SSE render.
    if (!verifyRemoteTarget()) return;
    enqueueingRef.current = true;
    setEnqueueing(true);
    try {
      const resetHouseRules = resetHouseRulesOnAccept();
      const data = await generateVideo(generatePayload(), { silent: true });
      resetHouseRules();
      const position = Number.isInteger(data?.position) ? ` (position ${data.position})` : '';
      toast.success(`Queued${position}`);
    } catch (err) {
      if (!err.toasted) toast.error(err.message || 'Failed to queue video');
    } finally {
      enqueueingRef.current = false;
      setEnqueueing(false);
    }
  };

  const handleGenerate = async (e) => {
    e?.preventDefault?.();
    if (run.generating) {
      if (canEnqueue) await handleEnqueue();
      return;
    }
    if (!canEnqueue) {
      if (weights.blockedAsset?.key === 'speed-profile') expandOptions();
      return;
    }
    // A capacity window expires on the clock, so an enabled button can already
    // be pointing at a lapsed peer — re-derive at the moment of commit and say
    // so, rather than letting the peer reject a render already paid for.
    if (!verifyRemoteTarget()) return;
    await run.runGeneration(generatePayload(), { onAcknowledged: resetHouseRulesOnAccept() }).catch(() => {});
  };

  const runwayPerformance = runway.runwayPerformance;
  const runwaySelected = lane.backend === 'runway';
  const runwayCreativeOnly = runwaySelected && !laneEnabled.runway;
  const showLocalRuntime = lane.backend === 'local' && !remoteTarget.isRemote;
  // Once the local lane has been shown, keep VideoGenStatusBar / LocalSetupPanel
  // mounted (visually hidden) across backend/peer switches so an in-progress
  // pip install stream isn't aborted (SIGTERM'ing pip/bash) and logs aren't lost.
  // Initial visits to hosted/remote lanes still never mount or probe setup.
  const [localRuntimeMounted, setLocalRuntimeMounted] = useState(showLocalRuntime);
  if (showLocalRuntime && !localRuntimeMounted) {
    setLocalRuntimeMounted(true);
  }
  const defaultRes = defaultResolutionForModel(currentModel);
  const hostedDisclosure = buildHostedVideoDisclosure({
    lane,
    mode,
    width: sampler.width,
    height: sampler.height,
    batchSize: gates.effectiveBatchSize,
    grok,
    fal,
    runway,
    higgsfield,
    google,
    vivix,
    reactor,
  });
  const videoSummaryItems = buildMediaOptionsSummary({
    model: hostedDisclosure
      ? hostedDisclosure.modelOverride
      : (!remoteTarget.isRemote && model.modelId && modelContext?.defaultModel && model.modelId !== modelContext.defaultModel
        ? (currentModel?.name || model.modelId)
        : null),
    resolution: hostedDisclosure
      ? hostedDisclosure.clipOverride
      : ((sampler.width !== defaultRes.w || sampler.height !== defaultRes.h)
        ? `${sampler.width}×${sampler.height}`
        : null),
    stylePreset: promptFields.stylePreset?.label || promptFields.stylePreset?.name || null,
    universeStyle: promptFields.selectedUniverse?.name || promptFields.selectedUniverse?.label || null,
    loraCount: !rendersOffMachine && !remoteTarget.isRemote ? (model.selectedLoras?.length || 0) : 0,
    remotePeer: !rendersOffMachine && remoteTarget.isRemote && remoteTarget.peer
      ? (remoteTarget.peer.name || remoteTarget.peer.address || 'Remote')
      : null,
    filmShot: filmShotOf(searchParams),
    musicVideoShot: musicVideoShotOf(searchParams),
  });
  const videoDefaultSummary = hostedDisclosure
    ? hostedDisclosure.defaultSummary
    : `${sampler.width}×${sampler.height} · Default style · Local`;

  return (
    <div className="space-y-2">
      <VideoGenActionBar
        onOpenEpisode={episode.openEpisodeComposer}
        onOpenSettings={openSettings}
      />

      <VideoGenBackendSwitch loading={lanesLoading} laneEnabled={laneEnabled} backend={lane.backend} onBackendChange={lane.handleBackendChange} showRunway />

      {localRuntimeMounted && (
        <div hidden={!showLocalRuntime} className={showLocalRuntime ? 'space-y-2' : 'hidden'}>
          <VideoGenStatusBar
            status={status}
            statusLoading={statusLoading}
            onRefresh={refreshStatus}
          />
        </div>
      )}

      {!runwayCreativeOnly && (
        <>
      <VideoGenModeSwitch mode={mode} isRunway={lane.isRunway} rendersOffMachine={rendersOffMachine} ltx2Available={modelContext?.ltx2Available} onSelectMode={selectMode} />

      <form onSubmit={handleGenerate} className="@container/video-form min-w-0">
        <div className="min-w-0 bg-port-card border border-port-border rounded-xl px-3 py-2 sm:px-4 space-y-3">
          <VideoGenFormNotices
            remixHandoff={remix}
            byov={byov}
            showByov={!rendersOffMachine}
            weights={weights}
            generating={run.generating}
          />
          <div className="grid min-w-0 items-start grid-cols-1 gap-4 @3xl/video-form:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] @3xl/video-form:grid-rows-[auto_1fr]">
            <section aria-label="Prompt and source media" className="min-w-0 space-y-3 @3xl/video-form:col-start-1 @3xl/video-form:row-start-1">
              <h2 className="text-sm font-semibold text-port-text">Create your clip</h2>
              {!runwayPerformance && (
                <VideoGenPromptField promptFields={promptFields} draft={form.draft} gates={gates} modelInputPreview={modelInputPreview} houseRules={filesOntoShot(searchParams) ? { on: houseRules, onChange: changeHouseRules } : null} />
              )}

              {shot && <ShotContinuityLedger kind={shot.kind} projectId={shot.id} draftId={shot.draftId} shotId={shot.shotId}
                onChange={() => setContinuityRevision(revision => revision + 1)} />}
              <VideoGenSourceInputsPanel
                lane={lane}
                model={model}
                sampler={sampler}
                frames={frames}
                keyframes={keyframes}
                extend={extend}
                audio={audio}
                ic={ic}
                references={references}
                fal={fal}
                runway={runway}
                higgsfield={higgsfield}
                vivix={vivix}
                google={google}
                visibleHistory={history.visibleHistory}
                rendersOffMachine={rendersOffMachine}
                onBrowse={(kind, index) => setGalleryPicker({ kind, index })}
                weights={weights}
              />
            </section>
            <VideoGenRenderSettingsPanel
              lane={lane}
              providers={{ grok, fal, runway, higgsfield, google, vivix, reactor }}
              model={model}
              sampler={sampler}
              promptFields={promptFields}
              weights={weights}
              catalog={{ models, modelContextRequest, refreshModelContext }}
              loraLibrary={loraLibrary}
              remoteTarget={remoteTarget}
              remoteUnsupportedInputs={gates.remoteUnsupportedInputs}
              rendersOffMachine={rendersOffMachine}
              backendDisclosures={backendDisclosures}
              systemMemoryGb={modelContext?.systemMemoryGb}
              runwayCatalog={runwayCatalog}
              reactorContinuableClips={reactorContinuableClips}
              onOpenSettings={openSettings}
            />
            <div className="min-w-0 space-y-3 @3xl/video-form:col-start-1 @3xl/video-form:row-start-2">
              <VideoGenPrimaryActions
                run={run}
                gates={gates}
                enqueueing={enqueueing}
                onEnqueue={handleEnqueue}
                unavailableReferenceImageNames={references.unavailableReferenceImageNames}
                rendersSleepDisplay={rendersSleepDisplay}
                hostedDisclosure={hostedDisclosure}
              />
              <MediaOptionsDisclosure
                open={optionsOpen}
                onToggle={toggleOptionsOpen}
                summaryItems={videoSummaryItems}
                defaultSummary={videoDefaultSummary}
                contentClassName="mt-3 min-w-0 space-y-4"
              >
                <section aria-label="Prompt styling" className="min-w-0 space-y-3">
                  {!runwayPerformance && <h2 className="text-sm font-semibold text-port-text">Prompt style</h2>}
                  {!runwayPerformance && (
                    <VideoGenPromptStylePanel
                      promptFields={promptFields}
                      negativePromptSupported={gates.negativePromptSupported}
                      enhancePromptBudget={gates.enhancePromptBudget}
                      mode={mode}
                      modelId={model.modelId}
                    />
                  )}
                </section>
                <VideoGenAdvancedRenderSettings
                  lane={lane} model={model} sampler={sampler} keyframesActive={keyframes.keyframesActive}
                  weights={weights} rendersOffMachine={rendersOffMachine}
                  displaySleep={{ canSleepDisplay, displaySleepEnabled, setDisplaySleepOverride }}
                />
              </MediaOptionsDisclosure>
            </div>
          </div>
        </div>

      </form>
        </>
      )}

      {runwaySelected && (
        <Suspense fallback={<PageLoader />}>
          <RunwayCreative embedded />
        </Suspense>
      )}

      <RenderStatusCard
        generating={run.generating}
        phase={run.phase}
        progressPct={run.progressPct}
        statusMsg={run.statusMsg}
        error={run.error}
        startedAt={run.renderStartedAt}
        sleepsDisplay={run.presentation.sleepsDisplay}
        remote={run.presentation.remote}
      />

      <MediaJobsQueue kind="video" hideWhenEmpty practiceOffer={!run.generating} />
      <MediaJobsQueue kind="video-upscale" allowClearFailed hideWhenEmpty practiceOffer={!run.generating} />
      <MediaJobsQueue kind="video-erase" allowClearFailed hideWhenEmpty practiceOffer={!run.generating} />

      <VideoGenGallery
        {...history.gallery}
        onRemix={remix.handleRemixVideo}
        onContinue={remix.handleContinueVideo}
        finishTargetFor={remix.resolveFinishTarget}
        onFinish={remix.handleFinishVideo}
      />

      <MediaPreview
        preview={history.preview}
        setPreview={history.setPreview}
        items={history.previewItems}
        annotations={history.annotations}
        updateAnnotation={history.updateAnnotation}
        onPromptSaved={history.handlePromptSaved}
        onContinue={remix.handleContinue}
        onRemix={(item) => item?.raw && remix.handleRemixVideo(item.raw)}
        onTrimmed={history.handleTrimmed}
        onDelete={history.handleDeleteHistory}
        onToggleHidden={history.handleToggleHistoryHidden}
      />

      <GalleryImagePicker
        open={!!galleryPicker}
        allowUpload
        onClose={() => setGalleryPicker(null)}
        onSelect={handleGalleryPick}
      />

      <VideoUpscaleDrawer
        item={history.upscaleItem}
        onClose={() => history.setUpscaleItem(null)}
        onUpscaled={history.handleUpscaled}
      />

      <MediaSettingsDrawer open={settingsOpen} onClose={closeSettings} />

      <VideoGenEpisodeDrawer episode={episode} onQueued={history.refreshHistory} />

      <RuntimeInstallModal
        open={byov.installModalOpen}
        runtime={byov.byovRuntime}
        label={byov.byovStatus?.label}
        streamMethod="POST"
        onClose={() => byov.setInstallModalOpen(false)}
        onComplete={() => {
          byov.refreshByovStatus();
          // The capability probe decorates the model list, and the install
          // also moves python health. Refresh both after install/repair so
          // H3's LoRA picker and warning react without a manual page reload.
          refreshStatus({ fresh: true });
          refreshModelContext();
        }}
      />
    </div>
  );
}
