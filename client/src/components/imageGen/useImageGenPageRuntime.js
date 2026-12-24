import { continuityFields, continuityShotOf } from '../../lib/continuityHandoff.js';
/**
 * Composes the Image Gen form and gallery with backend probes, job/SSE progress, batch submission,
 * cancellation, result/error state, federated targets, and regeneration.
 *
 * Use when: The Image Gen page runtime when its route should remain presentational.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from '../../lib/router/index.js';
import { composeStyledPrompt, stylePromptAdditions } from '../../lib/composeStyledPrompt';
import {
  IMAGE_GEN_MODE,
  isCloudCliMode,
  modeLabel,
} from '../../lib/imageGenBackends';
import { clampImageEdge } from '../../lib/imageGenResolutions';
import { batchCopySeed, randomSeed } from '../../lib/genUtils';
import { useImageGenForm } from './useImageGenForm';
import { useImageGenGallery } from './useImageGenGallery';
import { useSocketResource } from '../../hooks/useSocketResource';
import { useFederatedMediaTarget } from '../../hooks/useFederatedMediaTarget';
import useMediaJobProgress from '../../hooks/useMediaJobProgress';
import { useMediaCompletionRefresh } from '../../hooks/useMediaCompletionRefresh';
import { useMediaJobSse, isMediaRunEnded } from '../../hooks/useMediaJobSse';
import { useModelDownloadStatus } from '../../hooks/useModelDownloadStatus';
import { useHfTokenStatus } from '../../hooks/useHfTokenStatus';
import { useAgyModels } from '../../hooks/useAgyModels';
import { useRunwayCatalog } from '../../hooks/useRunwayCatalog';
import { useFalImageCatalog } from '../../hooks/useFalImageCatalog.js';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import toast from '../ui/Toast';
import { buildFormData, cancelImageGen, generateImageMultipart, getActiveImageJob, getFlux2Status, getRegenAvailability, previewImagePrompt, regenerateGalleryImage, generateImage, getImageGenStatus } from '../../services/apiImageVideo.js';
import { listQueueMediaJobs } from '../../services/apiMediaJobs.js';
import { musicVideoFilingFields } from '../../lib/musicVideoFiling';
import { filesOntoShot, filmFilingFields } from '../../lib/filmFiling';
import useMediaPreviewActions from '../../hooks/useMediaPreviewActions';

// The style presets folded into the prompt, recorded beside it on the render (#11317).
const promptAdditionsField = (presets) => {
  const additions = stylePromptAdditions(presets);
  const profile = presets.find(preset => preset?.visualProfile)?.visualProfile;
  return { ...(additions.length ? { promptAdditions: additions } : {}), ...(profile ? { visualProfileOverride: profile } : {}) };
};

const IMAGE_QUEUE_EVENTS = ['media-jobs:changed'];

const STAGE_LABELS = {
  starting: 'Starting…',
  'download-tokenizer': 'Loading tokenizer…',
  'download-pipeline': 'Downloading model weights (~8 GB on first run)…',
  'download-snapshot': 'Downloading model weights…',
  'download-int8-snapshot': 'Downloading model weights (~16 GB on first run)…',
  'load-transformer': 'Loading transformer…',
  'load-text-encoder': 'Loading text encoder…',
  'move-to-device': 'Moving model to GPU…',
  inference: 'Running diffusion…',
};

function useImageGenBackendRuntime() {
  const [status, setStatus] = useState(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [selectedMode, setSelectedMode] = useState(null);
  const [availableBackends, setAvailableBackends] = useState([]);
  const selectedModeRef = useRef(null);
  selectedModeRef.current = selectedMode;
  const statusRequestToken = useRef(0);
  const effectiveMode = selectedMode || status?.mode || IMAGE_GEN_MODE.EXTERNAL;
  const isLocalMode = effectiveMode === IMAGE_GEN_MODE.LOCAL;
  const isCloudMode = isCloudCliMode(effectiveMode);
  const cloudModeLabel = modeLabel(effectiveMode);
  const isAgyMode = effectiveMode === IMAGE_GEN_MODE.AGY;
  const remoteTarget = useFederatedMediaTarget('image');
  const remoteTargetActive = effectiveMode !== IMAGE_GEN_MODE.GROK && remoteTarget.isRemote;
  const localBackendPending = statusLoading && !remoteTargetActive;
  const agy = useAgyModels(isAgyMode);
  const { imageModels: runwayImageModels } = useRunwayCatalog(effectiveMode === IMAGE_GEN_MODE.RUNWAY);
  const falCatalog = useFalImageCatalog(effectiveMode === IMAGE_GEN_MODE.FAL);

  const refreshStatus = useCallback((mode, localModelId) => {
    const requestToken = ++statusRequestToken.current;
    setStatusLoading(true);
    getImageGenStatus(mode, mode === IMAGE_GEN_MODE.LOCAL ? localModelId : undefined, { silent: true })
      .then((nextStatus) => {
        if (requestToken !== statusRequestToken.current) return;
        setStatus(nextStatus);
      })
      .catch(() => {
        if (requestToken !== statusRequestToken.current) return;
        setStatus({ connected: false, reason: 'Status check failed' });
      })
      .finally(() => {
        if (requestToken === statusRequestToken.current) setStatusLoading(false);
      });
  }, []);

  const configureBackends = useCallback((backends, savedMode) => {
    const previous = selectedModeRef.current;
    const next = (previous && backends.find((backend) => backend.id === previous)) ? previous
      : backends.find((backend) => backend.id === savedMode) ? savedMode
      : backends.length ? backends[0].id
      : savedMode;
    setAvailableBackends(backends);
    setSelectedMode(next);
    return next;
  }, []);

  return {
    status,
    statusLoading,
    availableBackends,
    effectiveMode,
    isLocalMode,
    isCloudMode,
    cloudModeLabel,
    isAgyMode,
    remoteTarget,
    remoteTargetActive,
    localBackendPending,
    agy,
    runwayImageModels,
    falCatalog,
    refreshStatus,
    setSelectedMode,
    configureBackends,
  };
}

export function useImageGenPageRuntime() {
  const navigate = useNavigate();
  const { handleSendToVideo } = useMediaPreviewActions();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const continuity = continuityFields(searchParams);
  const [continuityRevision, setContinuityRevision] = useState(0);
  const [houseRules, setHouseRules] = useState(true);
  const settingsOpen = searchParams.get('settings') === '1';
  const openSettings = () => setSearchParams((previous) => {
    const next = new URLSearchParams(previous);
    next.set('settings', '1');
    return next;
  }, { preserveScroll: true });
  const closeSettings = () => setSearchParams((previous) => {
    const next = new URLSearchParams(previous);
    next.delete('settings');
    return next;
  }, { replace: true, stepBack: true });
  const backend = useImageGenBackendRuntime();
  const form = useImageGenForm({ searchParams, setSearchParams, backend, initialPrompt: location.state?.mediaPrompt, handoffStylePreset: location.state?.imageStylePreset, handoffReferenceFiles: location.state?.mediaReferenceFiles });
  const gallery = useImageGenGallery({ previewParam: searchParams.get('preview') });
  const [flux2Status, setFlux2Status] = useState(null);
  const flux2StatusRequestRef = useRef(0);
  // The remedy kind whose installer is open (see RuntimeRemedyModals), or null.
  const [runtimeInstallKind, setRuntimeInstallKind] = useState(null);
  const [generating, setGenerating] = useState(false);
  // Hold the submit guard through the POST. An acknowledged run can accept queued work.
  const submittingRef = useRef(false);
  const queueingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [queueing, setQueueing] = useState(false);
  // The displayed queued run can be cancelled while its acknowledgement is pending.
  const [canCancel, setCanCancel] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMeta, setErrorMeta] = useState(null);
  const [streamProgress, setStreamProgress] = useState(null);
  const [stage, setStage] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [regenInfo, setRegenInfo] = useState(null);
  const submittedRef = useRef(false);
  const updateStreamProgress = useCallback(({ progress, step, totalSteps, currentImage, phase }) => {
    setStreamProgress(prev => ({
      progress: progress ?? prev?.progress ?? 0,
      step: step ?? prev?.step,
      totalSteps: totalSteps ?? prev?.totalSteps,
      currentImage: currentImage ?? prev?.currentImage,
      phase: phase ?? prev?.phase,
    }));
  }, []);
  // One run owner for the displayed render: Cancel targets exactly its job, and
  // unmount detaches the stream without cancelling accepted durable work.
  const { start: startRun, cancel: cancelRun } = useMediaJobSse('image', {
    cancelJob: (jobId) => cancelImageGen({ jobId }),
  });
  const [jobId, setJobId] = useState(null);
  const jobProgress = useMediaJobProgress(jobId);
  useMediaCompletionRefresh({ onImageCompleted: gallery.refreshRecent });
  const modelDownload = useModelDownloadStatus({ kind: 'image' });
  const { present: hfTokenPresent, refresh: refreshHfTokenStatus } = useHfTokenStatus({ enabled: form.derived.needsHfTokenGate });
  // The stream replays its last frame on attach, including frames emitted
  // before the POST returned. Fill missing snapshot fields from live progress.
  const progress = jobId ? {
    ...jobProgress,
    progress: Math.max(jobProgress.progress, streamProgress?.progress ?? 0),
    currentImage: streamProgress?.currentImage ?? jobProgress.currentImage,
    step: streamProgress?.step ?? jobProgress.step,
    totalSteps: streamProgress?.totalSteps ?? jobProgress.totalSteps,
    phase: streamProgress?.phase,
  } : null;
  const progressPct = progress?.progress != null ? Math.round(progress.progress * 100) : null;
  const { fields, derived, images, actions } = form;
  const { effectiveMode, isCloudMode, remoteTargetActive } = backend;
  const effectiveCloudModel = form.cloudModelPicker.controlProps.cloudModel;

  useEffect(() => {
    if (!effectiveMode) return;
    backend.refreshStatus(effectiveMode, fields.modelId);
  }, [effectiveMode, fields.modelId, backend.refreshStatus]);

  const refreshFlux2Status = useCallback((signal) => {
    const requestId = ++flux2StatusRequestRef.current;
    return getFlux2Status({ modelId: fields.modelId, signal })
      .then((status) => {
        if (requestId === flux2StatusRequestRef.current && status) setFlux2Status(status);
      })
      .catch(() => {});
  }, [fields.modelId]);

  const handleRuntimeInstallClose = useCallback(() => setRuntimeInstallKind(null), []);
  const handleRuntimeInstallComplete = useCallback(() => {
    refreshFlux2Status();
    backend.refreshStatus(effectiveMode, fields.modelId);
    toast.success('Image runtime ready');
  }, [refreshFlux2Status, backend.refreshStatus, effectiveMode, fields.modelId]);
  // Opens the in-page installer for the selected model's runtime remedy, so the
  // header and the model picker repair what the page probed, not the Settings default.
  const openRuntimeInstall = useCallback((kind) => setRuntimeInstallKind(kind || null), []);

  useEffect(() => {
    if (!derived.sharesFlux2Venv) {
      setFlux2Status(null);
      return;
    }
    const controller = new AbortController();
    refreshFlux2Status(controller.signal);
    return () => controller.abort();
  }, [derived.sharesFlux2Venv, fields.modelId, refreshFlux2Status]);

  useEffect(() => {
    // Adopt the job still running server-side after a reload. `ifIdle` yields to
    // a render this tab already owns; the owner creates no stream (or
    // presentation) when the page unmounts before the read resolves.
    const finishResume = () => {
      setCanCancel(false);
      setGenerating(false);
      setStreamProgress(null);
      setStage(null);
      setJobId(null);
    };
    startRun(
      () => getActiveImageJob().then(({ activeJob }) => activeJob),
      (activeJob) => ({
        onAcknowledged: (job) => {
          actions.restoreActiveJob(job);
          setCanCancel(true);
          setJobId(job.generationId);
          setGenerating(true);
          setStatusMsg('Resuming…');
          updateStreamProgress(job);
        },
        onStage: (message) => setStage({ name: message.stage, detail: message.detail }),
        onStatus: (message) => setStatusMsg(message.message),
        onProgress: updateStreamProgress,
        onPreview: updateStreamProgress,
        onComplete: (message) => {
          setResult({ ...activeJob, ...message.result });
          gallery.refreshRecent();
          finishResume();
        },
        onError: (message) => {
          setError(message?.error || 'Image generation failed');
          setErrorMeta(message?.kind ? { kind: message.kind, repo: message.repo } : null);
          finishResume();
        },
        onCanceled: () => {
          setStatusMsg('Cancelled');
          finishResume();
        },
        onConnectionError: () => {
          setError('Lost connection to server');
          finishResume();
        },
      }),
      { ifIdle: true, jobIdOf: (activeJob) => submittedRef.current ? null : activeJob?.generationId },
    ).catch(() => {});
  }, [actions.restoreActiveJob, startRun, updateStreamProgress, gallery.refreshRecent]);

  // A render that found the torch runtime broken or too old changes the verdict,
  // so ask again to show the install or update button its message names.
  useEffect(() => {
    if (errorMeta?.kind === 'torch_runtime_broken') backend.refreshStatus(effectiveMode, fields.modelId);
  }, [errorMeta]);

  const regenAvailable = !!regenInfo?.available;
  const regenLoadedRef = useRef(false);
  const previewOpen = !!gallery.preview.value;
  const refreshRegenAvailability = useCallback(() => {
    regenLoadedRef.current = true;
    getRegenAvailability().then((availability) => setRegenInfo(availability || null)).catch(() => {});
  }, []);
  useEffect(() => {
    if (previewOpen && !regenLoadedRef.current) {
      refreshRegenAvailability();
    }
  }, [previewOpen, refreshRegenAvailability]);

  const wasSettingsOpenRef = useRef(false);
  useEffect(() => {
    if (wasSettingsOpenRef.current && !settingsOpen) {
      if (previewOpen || regenLoadedRef.current) {
        refreshRegenAvailability();
      }
      form.settings.reloadBackends();
      refreshHfTokenStatus();
      backend.refreshStatus(effectiveMode, fields.modelId);
    }
    wasSettingsOpenRef.current = settingsOpen;
  }, [settingsOpen, previewOpen, refreshRegenAvailability, form.settings.reloadBackends, refreshHfTokenStatus, backend.refreshStatus, effectiveMode, fields.modelId]);

  const { data: queueJobs, updateData: updateQueueJobs } = useSocketResource(
    () => listQueueMediaJobs({ kind: 'image' }),
    { events: IMAGE_QUEUE_EVENTS },
  );
  const previousQueueRef = useRef(null);
  useEffect(() => {
    if (!queueJobs) return;
    const previous = previousQueueRef.current;
    previousQueueRef.current = queueJobs;
    if (!previous) return;
    const activeIds = new Set(queueJobs
      .filter((job) => job.status === 'queued' || job.status === 'running')
      .map((job) => job.id));
    // Recover gallery output when a terminal event was missed while offline.
    // Compare identities, not just counts: another enqueue can replace a job.
    if (previous.some((job) => ['queued', 'running'].includes(job.status) && !activeIds.has(job.id))) {
      gallery.refreshRecent();
    }
  }, [queueJobs, gallery.refreshRecent]);
  const pendingQueued = Math.max(0, (queueJobs || [])
    .filter((job) => job.status === 'queued' || job.status === 'running').length - (generating ? 1 : 0));
  const rememberQueuedJob = (ack) => {
    const id = ack?.jobId || ack?.generationId;
    if (!id) return;
    // The queue event may beat the HTTP acknowledgement. Merge by id so the
    // response cannot double-count a job or revive an already completed one.
    updateQueueJobs((previous) => (previous || []).some((job) => job.id === id)
      ? previous : [...(previous || []), { id, status: ack.status || 'queued' }]);
  };

  const buildGenerationPayload = (composed = derived.composedPrompt, presets = derived.activeStylePresets) => {
    const width = clampImageEdge(fields.width);
    const height = clampImageEdge(fields.height);
    const payload = remoteTargetActive ? {
      prompt: composed.prompt,
      negativePrompt: composed.negativePrompt || undefined,
      width,
      height,
      steps: fields.steps ? Number(fields.steps) : undefined,
      guidance: fields.guidance ? Number(fields.guidance) : undefined,
      seed: fields.seed && Number(fields.seed) >= 0 ? Number(fields.seed) : undefined,
      ...backend.remoteTarget.submissionFields,
    } : effectiveMode === IMAGE_GEN_MODE.EXTERNAL ? {
      prompt: composed.prompt,
      negativePrompt: composed.negativePrompt || undefined,
      width,
      height,
      steps: fields.steps ? Number(fields.steps) : 25,
      cfgScale: fields.cfgScale,
      seed: fields.seed && Number(fields.seed) >= 0 ? Number(fields.seed) : undefined,
      mode: effectiveMode,
      cleanC2PA: fields.cleanC2PA,
      denoise: fields.denoise,
    } : isCloudMode ? {
      prompt: composed.prompt,
      negativePrompt: composed.negativePrompt || undefined,
      width,
      height,
      mode: effectiveMode,
      ...(effectiveCloudModel ? { cloudModel: effectiveCloudModel } : {}),
      cleanC2PA: fields.cleanC2PA,
      denoise: fields.denoise,
    } : {
      prompt: composed.prompt,
      negativePrompt: composed.negativePrompt || undefined,
      modelId: fields.modelId || undefined,
      width,
      height,
      ...(derived.currentModel?.samplerLocked !== true && fields.steps ? { steps: Number(fields.steps) } : {}),
      guidance: fields.guidance ? Number(fields.guidance) : undefined,
      seed: fields.seed && Number(fields.seed) >= 0 ? Number(fields.seed) : undefined,
      quantize: derived.localLimits.quantize ? fields.quantize : undefined,
      loraFilenames: fields.selectedLoras.map((lora) => lora.filename),
      loraScales: fields.selectedLoras.map((lora) => lora.scale),
      mode: IMAGE_GEN_MODE.LOCAL,
      cleanC2PA: fields.cleanC2PA,
      denoise: fields.denoise,
    };
    payload.verifyImage = fields.verifyImage;
    Object.assign(payload, musicVideoFilingFields(searchParams, { kind: 'image', houseRules }), filmFilingFields(searchParams, { houseRules }), continuity, promptAdditionsField(presets));
    const hasInitImage = derived.i2iCapable && images.initImage.source != null;
    const hasReferenceImages = derived.populatedRefs.length > 0;
    const initFields = hasInitImage ? {
      ...(images.initImage.source === 'upload'
        ? { initImage: images.initImage.file }
        : { initImageFile: images.initImage.name }),
      initImageStrength: images.initImageStrength,
    } : {};
    const referenceFields = hasReferenceImages ? {
      ...Object.fromEntries(derived.populatedRefs.map((slot, index) => [`referenceImage${index + 1}`, slot.file])),
      // A strength set under a model that honors it stays on the slot; send it
      // only while this model shows the slider, or a hidden value refuses the render.
      referenceStrengths: derived.populatedRefs.map((slot) => (derived.showReferenceStrength ? slot.strength : 1)),
    } : {};
    return { payload, initFields, referenceFields, hasInputImages: hasInitImage || hasReferenceImages };
  };

  // The same request as Generate, with uploads named by count (#11317).
  const previewBody = (() => {
    const { payload, initFields, referenceFields } = buildGenerationPayload();
    const { initImage, ...initRest } = initFields;
    const { referenceStrengths, ...referenceUploads } = referenceFields;
    const uploadedReferenceCount = Object.keys(referenceUploads).length;
    return {
      ...payload, ...initRest,
      ...(initImage ? { uploadedInitImage: true } : {}),
      ...(uploadedReferenceCount ? { uploadedReferenceCount, referenceStrengths } : {}),
    };
  })();
  const modelInputPreview = useModelInputPreview(previewImagePrompt, previewBody, {
    revision: continuityRevision,
    enabled: !form.remix.pending && !derived.needsPrompt && !derived.editImageMissing
      && !derived.unsupportedCloudInputs && !derived.unsupportedLocalInputs,
  });

  const submitImage = async (payload) => {
    const data = await generateImage(payload, { silent: true });
    rememberQueuedJob(data);
    return data;
  };

  const buildStyleComparison = (presets) => {
    const seed = Number(fields.seed === '' ? randomSeed() : fields.seed);
    const model = derived.currentModel;
    const variants = presets.map((preset) => {
      const styles = [derived.universePreset, preset].filter(Boolean);
      const composed = composeStyledPrompt(fields.prompt, fields.negativePrompt, styles);
      const { payload } = buildGenerationPayload(composed, styles);
      return {
        id: preset.id,
        label: preset.label,
        payload: {
          ...payload,
          seed,
          steps: model.samplerLocked === true ? undefined : payload.steps ?? model.steps,
          guidance: model.cfgDisabled === true ? undefined : payload.guidance ?? model.guidance,
        },
      };
    });
    return { prompt: fields.prompt, modelName: model.name, seed, variants };
  };

  const submitGenerationPayload = async (seed) => {
    const { payload, initFields, referenceFields, hasInputImages } = buildGenerationPayload();
    if (seed !== undefined) payload.seed = seed;
    if (hasInputImages) {
      const formData = buildFormData({ ...payload, ...initFields, ...referenceFields });
      const data = await generateImageMultipart(formData, { silent: true });
      rememberQueuedJob(data);
      setHouseRules(true);
      return { payload, data };
    }
    const data = await submitImage(payload);
    setHouseRules(true);
    return { payload, data };
  };

  const startGeneration = () => {
    setCanCancel(true);
    setStreamProgress({ progress: 0 });
    let submitted;
    submittingRef.current = true;
    setSubmitting(true);
    return startRun(async () => {
      try {
        submitted = await submitGenerationPayload();
        return submitted.data;
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }, (data) => ({
      onAcknowledged: (ack) => setJobId(ack.jobId),
      onStage: (message) => setStage({ name: message.stage, detail: message.detail }),
      onStatus: (message) => setStatusMsg(message.message),
      onProgress: (message) => {
        updateStreamProgress(message);
        setStatusMsg(message.message);
      },
      onPreview: updateStreamProgress,
      onComplete: (message) => {
        const { payload } = submitted;
        const renderMeta = isCloudMode ? {} : payload.mode === IMAGE_GEN_MODE.EXTERNAL ? {
          steps: payload.steps,
          cfgScale: payload.cfgScale,
        } : {
          steps: payload.steps ?? derived.currentModel?.steps,
          guidance: payload.guidance ?? derived.currentModel?.guidance,
        };
        setResult({
          ...data,
          ...message.result,
          prompt: payload.prompt,
          negativePrompt: payload.negativePrompt,
          width: payload.width,
          height: payload.height,
          ...renderMeta,
        });
        return message.result;
      },
      onError: (message) => {
        const generationError = new Error(message.error);
        if (message.kind) generationError.kind = message.kind;
        if (message.repo) generationError.repo = message.repo;
        return generationError;
      },
    })).finally(() => setCanCancel(false));
  };

  // firstCopy numbers the batch copies so a seeded batch steps seed + copy.
  const queueAdditional = async (count = 1, firstCopy = 0) => {
    if (count < 1 || queueingRef.current) return;
    queueingRef.current = true;
    setQueueing(true);
    try {
      const submissions = Array.from({ length: count }, (_, index) => (
        submitGenerationPayload(batchCopySeed(derived.batchSeed, firstCopy + index))
          .then(({ data }) => data).catch((generationError) => generationError)
      ));
      const results = await Promise.all(submissions);
      const queued = results.filter((result) => result && !(result instanceof Error)).length;
      const failed = results.length - queued;
      if (queued > 0) toast.success(count === 1 ? 'Queued' : `Queued ${queued}`);
      if (failed > 0) toast.error(`${failed} job(s) failed to queue`);
    } finally {
      queueingRef.current = false;
      setQueueing(false);
    }
  };

  const handleGenerate = async (event) => {
    event?.preventDefault?.();
    if (derived.submitBlock.disabled || submittingRef.current || queueingRef.current) return;
    if (remoteTargetActive) {
      // A peer's capacity window lapses on the clock, so re-check it at submit time.
      const fresh = backend.remoteTarget.verify();
      if (!fresh.ok) {
        toast.error(fresh.message);
        return;
      }
    }
    const batch = Math.max(1, fields.batchCount);
    if (generating) return queueAdditional(batch);
    const width = clampImageEdge(fields.width);
    const height = clampImageEdge(fields.height);
    if (width !== fields.width) fields.setWidth(width);
    if (height !== fields.height) fields.setHeight(height);
    setGenerating(true);
    setStatusMsg('Starting...');
    setError(null);
    setErrorMeta(null);
    setResult(null);
    setStage(null);
    submittedRef.current = true;

    try {
      const primary = startGeneration();
      // The primary render is copy 0; the extras continue from copy 1.
      const extras = batch > 1 ? queueAdditional(batch - 1, 1) : Promise.resolve();
      await Promise.all([primary, extras]);
      toast.success('Image generated');
      gallery.refreshRecent();
    } catch (generationError) {
      // Cancelled / detached runs are not failures: Cancel already did the
      // presentation, and an unmounted page has nothing to present.
      if (isMediaRunEnded(generationError)) return;
      setError(generationError.message || 'Image generation failed');
      if (generationError.kind) setErrorMeta({ kind: generationError.kind, repo: generationError.repo });
      const firstLine = String(generationError.message || 'Image generation failed').split('\n')[0];
      toast.error(firstLine);
    } finally {
      setGenerating(false);
      setStreamProgress(null);
      setStage(null);
      setJobId(null);
    }
  };

  const handleCancel = async () => {
    if (!canCancel) return;
    try {
      const cancelled = await cancelRun();
      if (!cancelled) return;
    } catch (err) {
      if (!err?.toasted) toast.error(err?.message || 'Cancel failed');
      return;
    }
    setCanCancel(false);
    setGenerating(false);
    setStreamProgress(null);
    setJobId(null);
    setStatusMsg('Cancelled');
  };

  const handleRegenerate = async (image, options = {}) => {
    if (!image?.filename) throw new Error('Missing filename');
    if (options.method === 'light') {
      const variant = await regenerateGalleryImage(image.filename, { method: 'light' }).catch((generationError) => {
        toast.error(generationError.message || 'Failed to run light regen');
        throw generationError;
      });
      gallery.actions.prependVariant(variant);
      toast.success(`Light regen → ${variant.filename}`);
      return;
    }
    const ack = await regenerateGalleryImage(image.filename, { strength: options.strength, prompt: options.prompt }).catch((generationError) => {
      toast.error(generationError.message || 'Failed to start regeneration');
      throw generationError;
    });
    rememberQueuedJob(ack);
    toast.success('Regenerating — the new image will appear when it finishes');
  };

  const handleSendToImage = useCallback((item) => {
    const image = item?.raw || item;
    if (!image?.filename) return;
    actions.handleRemix(image, { applyModel: false, restoreInputs: false });
    fields.setPrompt(image.prompt || '');
    actions.ensureI2iCapableMode();
    actions.setGalleryInitImage(image.filename);
  }, [actions.ensureI2iCapableMode, actions.handleRemix, actions.setGalleryInitImage, fields.setPrompt]);

  const handleSendTo3d = useCallback((item) => {
    const image = item?.raw || item;
    if (!image?.filename) return;
    navigate(`/3d?image=${encodeURIComponent(image.filename)}`);
  }, [navigate]);

  return {
    continuityShot: continuityShotOf(searchParams),
    onContinuityChange: () => setContinuityRevision(revision => revision + 1),
    form,
    backend: { ...backend, openRuntimeInstall },
    generation: {
      handleGenerate,
      handleCancel,
      canCancel,
      generating,
      submitPending: submitting || queueing,
      statusMsg,
      errorMeta,
      progress,
      progressPct,
      pendingQueued,
      stage,
      stageLabel: stage ? (STAGE_LABELS[stage.name] || stage.name) : null,
      result,
      error,
      modelDownload,
      hfTokenPresent,
      refreshHfTokenStatus,
      flux2Status,
      refreshFlux2Status,
      needsFlux2Token: derived.isFlux2Model && !!flux2Status && flux2Status.venvInstalled && !flux2Status.hfTokenPresent,
      handleRegenerate,
      modelInputPreview,
      houseRules: filesOntoShot(searchParams) ? { on: houseRules, onChange: setHouseRules } : null,
      buildStyleComparison,
      submitImage,
    },
    gallery: {
      view: gallery.view,
      cards: {
        setPreview: gallery.preview.set,
        handleRemix: actions.handleRemix,
        handleSendToImage,
        handleSendToVideo,
        handleSendTo3d,
        handleDelete: gallery.actions.delete,
        handleCancelPendingDelete: gallery.actions.cancelPendingDelete,
        pendingPeerNames: gallery.pendingPeerNames,
        handleToggleHidden: gallery.actions.toggleHidden,
        getCardProps: gallery.getCardProps,
        toggleGalleryStar: gallery.actions.toggleStar,
      },
      overlay: {
        value: gallery.preview.value,
        set: gallery.preview.set,
        items: gallery.preview.items,
        annotations: gallery.preview.annotations,
        updateAnnotation: gallery.preview.updateAnnotation,
        onPromptSaved: gallery.actions.promptSaved,
        onRemix: (item) => item?.raw && actions.handleRemix(item.raw),
        onSendToImage: (item) => item?.raw?.filename && handleSendToImage(item.raw),
        onSendToVideo: handleSendToVideo,
        onSendTo3d: (item) => item?.raw?.filename && handleSendTo3d(item.raw),
        onClean: (item) => gallery.actions.clean(item?.raw),
        onRegenerate: (item, options) => handleRegenerate(item?.raw, options),
        onRemoveWatermark: (item) => gallery.actions.removeWatermark(item?.raw),
        onDelete: gallery.actions.delete,
        onToggleHidden: gallery.actions.toggleHidden,
        regenAvailable,
        regenBounds: regenInfo,
      },
      picker: {
        value: images.galleryPicker,
        onClose: () => images.setGalleryPicker(null),
        onSelect: images.handleGallerySelect,
      },
    },
    header: {
      status: {
        loading: backend.statusLoading,
        value: backend.status,
        ready: derived.statusReady,
        unknown: derived.statusUnknown,
        mode: effectiveMode,
      },
      backends: {
        available: backend.availableBackends,
        value: effectiveMode,
        onChange: actions.switchMode,
      },
      remix: form.remix,
      actions: {
        onRefresh: () => backend.refreshStatus(effectiveMode, fields.modelId),
        onOpenSettings: openSettings,
        onInstallRuntime: openRuntimeInstall,
      },
    },
    settings: {
      open: settingsOpen,
      onClose: closeSettings,
    },
    runtimeInstall: {
      kind: runtimeInstallKind,
      onClose: handleRuntimeInstallClose,
      onComplete: handleRuntimeInstallComplete,
      modelId: fields.modelId,
    },
  };
}
