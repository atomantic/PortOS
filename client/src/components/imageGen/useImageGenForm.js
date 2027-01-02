/**
 * Owns Image Gen form fields, model/LoRA catalog loading, mode-dependent capabilities,
 * and composition with image-input and URL-handoff hooks.
 *
 * Use when: Image Gen form compositions that need the complete prompt, model, conditioning-image,
 * cleaner, and handoff lifecycle.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useListResource from '../../hooks/useListResource';
import { resolveDefaultImageMode } from '../../../../server/lib/image/imageGenCapabilities.js';
import { composeStyledPrompt } from '../../lib/composeStyledPrompt';
import { universeStylePreset, withUniverseLabel } from '../../lib/universeStylePreset';
import { RUNNER_FAMILIES, loraCompatKey, usesDiffusersRunner } from '../../lib/runnerFamilies';
import {
  IMAGE_GEN_MODE,
  LOCAL_IMAGEGEN_DEFAULT_MODEL,
  cloudPromptRequired,
  deriveAvailableBackends,
  imageGenReadiness,
  isI2iCapableMode,
  maxInputImages,
  pickI2iMode,
  referenceSlotsFor,
  supportsReferenceStrength,
} from '../../lib/imageGenBackends';
import { clampImageEdge } from '../../lib/imageGenResolutions';
import { localImageInputLimits, localImageInputProblem, localImageRequestInputs } from '../../../../server/lib/localImageInputRules.js';
import { withoutAddedHouseRules } from '../../../../server/lib/productionRules/houseRules.js';
import { peerModelRequiresInput } from '../../lib/federatedMediaReadiness.js';
import { resolveCleanersFromConfig } from '../../lib/imageCleaners';
import useMounted from '../../hooks/useMounted';
import { useGenerationDraft } from '../../hooks/useGenerationDraft';
import useMediaOptionsDisclosure from '../../hooks/useMediaOptionsDisclosure';
import { filmShotOf } from '../../lib/filmFiling';
import { musicVideoShotOf } from '../../lib/musicVideoFiling';
import { listImageModels, listLorasFull } from '../../services/apiImageVideo.js';
import { getSettings } from '../../services/apiSystem.js';
import { resolveCloudModelPicker } from './cloudModelPicker';
import { REFERENCE_SLOT_COUNT, useImageGenInputs } from './useImageGenInputs';
import { useImageGenHandoffs } from './useImageGenHandoffs';

// Why the server would refuse this local render, in its own words, else which
// input the model's catalog flags rule out. Null when it can be sent.
function localInputRefusal(model, request) {
  if (!model) return null;
  const { limits, params, hasInitImage, referenceCount, loraCount } = request;
  const problem = localImageInputProblem(model, {
    ...localImageRequestInputs(model, params), hasInitImage, referenceCount, loraCount,
  });
  const negative = Boolean(params.negativePrompt) && !limits.negativePrompt;
  const flagged = negative || (loraCount > 0 && !limits.loras) || (hasInitImage && !limits.initImage);
  const message = problem?.message
    ?? (flagged ? 'Clear unsupported LoRAs, input images, or negative prompts in Options.' : null);
  // The field may look empty while a style supplies the negative prompt.
  return negative ? `${message} Clear the negative prompt; a style preset or universe style can also add one.` : message;
}

function resolveLocalInputGate(localModel, localLimits, input) {
  const request = localModel && {
    limits: localLimits,
    params: {
      negativePrompt: input.negativePrompt,
      width: clampImageEdge(input.width),
      height: clampImageEdge(input.height),
      steps: localModel.samplerLocked !== true && input.steps ? Number(input.steps) : undefined,
      guidance: input.guidance ? Number(input.guidance) : undefined,
      seed: input.seed && Number(input.seed) >= 0 ? Number(input.seed) : undefined,
    },
    hasInitImage: input.hasInitImage,
    // A model with no reference slot refuses every pick, not only the offered ones.
    referenceCount: localLimits.maxReferences ? input.populatedRefCount : input.droppedRefCount,
    loraCount: input.loraCount,
  };
  const unsupportedLocalInputs = localInputRefusal(localModel, request);
  // Set when the references are (part of) the reason: removing them changes the
  // refusal, or they refuse on their own. Isolated runners like MOSS report one
  // combined message for LoRAs, init images and references together, so zeroing
  // only `referenceCount` (with the other inputs still present) is not enough to
  // tell — a second probe with every other input cleared decides whether the
  // picks themselves block the render.
  const referenceRefusal = unsupportedLocalInputs && request.referenceCount > 0
    && (localInputRefusal(localModel, { ...request, referenceCount: 0 }) !== unsupportedLocalInputs
      || localImageInputProblem(localModel, {
        ...localImageRequestInputs(localModel, request.params),
        hasInitImage: false, loraCount: 0, referenceCount: request.referenceCount,
      })?.message !== localImageInputProblem(localModel, {
        ...localImageRequestInputs(localModel, request.params),
        hasInitImage: false, loraCount: 0, referenceCount: 0,
      })?.message)
    ? unsupportedLocalInputs : null;
  return { unsupportedLocalInputs, referenceRefusal };
}

function resolvePromptRequirement({
  remoteTargetActive, effectiveMode, cloudModeLabel, i2iCapable, hasInitImage, populatedRefCount, prompt, composedPrompt,
}) {
  const hasCloudInputImage = (i2iCapable && hasInitImage) || populatedRefCount > 0;
  // A peer refuses an empty composed prompt, so style text counts there. A cloud
  // backend's rule applies to the typed prompt, and only to a render on this machine.
  const needsPrompt = remoteTargetActive
    ? !composedPrompt.prompt.trim()
    : cloudPromptRequired(effectiveMode, hasCloudInputImage) && !prompt.trim();
  const cloudPromptHint = hasCloudInputImage
    ? `${cloudModeLabel} always needs a prompt, even with a reference image`
    : `${cloudModeLabel} text-to-image needs a prompt`;
  const promptHint = remoteTargetActive ? 'A peer render needs a prompt' : cloudPromptHint;
  return { needsPrompt, promptHint };
}

function resolveRemoteUnsupportedInputs(remoteTargetActive, remoteTarget, hasInitImage, referenceCount, loraCount) {
  if (!remoteTargetActive) return null;
  const present = [
    ['an init image', hasInitImage && !remoteTarget.acceptsInput('initImage')],
    ['reference images', referenceCount > 0 && !remoteTarget.acceptsInput('referenceImages')],
    ['LoRA weights', loraCount > 0],
  ].filter(([, unsupported]) => unsupported).map(([label]) => label);
  if (present.length) {
    return `The selected peer model cannot take ${present.join(' and ')} — clear it to render on this peer.`;
  }
  if (peerModelRequiresInput(remoteTarget.model) && !hasInitImage) {
    return `${remoteTarget.model?.modelName || 'The selected peer model'} renders only from a source image — add an init image, or pick a text-to-image model.`;
  }
  return null;
}

function resolveRemixLoras(image, availableLoras) {
  const sidecarFilenames = image.loraFilenames?.length
    ? image.loraFilenames
    : (image.loraPaths || []).map((path) => path.split(/[\\/]/).pop());
  return sidecarFilenames.map((filename, index) => {
    const match = availableLoras.find((lora) => lora.filename === filename);
    return match ? { filename: match.filename, name: match.name, scale: image.loraScales?.[index] ?? 1.0 } : null;
  }).filter(Boolean);
}

// Stable fetchers for useListResource — the hook re-runs on identity change.
// Silent: the form renders a failed catalog read itself, with Retry.
const loadImageModels = () => listImageModels({ silent: true });
const loadLoraLibrary = () => listLorasFull({ silent: true });

// Takes ordered `[blocked, reason]` gates; the first blocked one supplies the
// reason. A gate listed without one is explained elsewhere on the page.
const resolveSubmitBlock = (gates) => {
  const gate = gates.find(([blocked]) => blocked);
  return gate ? { disabled: true, reason: gate[1] } : { disabled: false };
};

export function useImageGenForm({ searchParams, setSearchParams, backend, initialPrompt, handoffStylePreset = null, handoffReferenceFiles = null }) {
  const {
    status,
    effectiveMode,
    isLocalMode,
    isCloudMode,
    cloudModeLabel,
    availableBackends,
    remoteTarget,
    remoteTargetActive,
    localBackendPending,
    setSelectedMode,
    configureBackends,
  } = backend;
  // The local model catalog and LoRA library. A failed read stays distinct
  // from an empty list: the form shows it with Retry, and a Remix handoff that
  // needs the catalog waits for it or reports the failure (never "no models").
  const modelCatalog = useListResource(loadImageModels);
  const loraCatalog = useListResource(loadLoraLibrary);
  const models = modelCatalog.items;
  const availableLoras = loraCatalog.items;
  const [settingsLoadFailed, setSettingsLoadFailed] = useState(false);
  const draft = useGenerationDraft('image', {
    searchParams,
    locationState: { mediaPrompt: initialPrompt, mediaReferenceFiles: handoffReferenceFiles },
  });
  const { restored } = draft;
  const [prompt, setPrompt] = useState(typeof initialPrompt === 'string' ? initialPrompt : (restored?.prompt ?? ''));
  const [negativePrompt, setNegativePrompt] = useState(restored?.negativePrompt ?? '');
  const {
    open: optionsOpen,
    setOpen: setOptionsOpen,
    toggleOpen: toggleOptionsOpen,
    expandOptions,
  } = useMediaOptionsDisclosure('imageGen');
  const [stylePreset, setStylePreset] = useState(null);
  const [selectedUniverse, setSelectedUniverse] = useState(null);
  const [modelId, setModelId] = useState('');
  const [width, setWidth] = useState(1024);
  const [height, setHeight] = useState(1024);
  const [steps, setSteps] = useState('');
  const [guidance, setGuidance] = useState('');
  const [cfgScale, setCfgScale] = useState(7);
  const [quantize, setQuantize] = useState('8');
  const [seed, setSeed] = useState('');
  const [selectedLoras, setSelectedLoras] = useState([]);
  // An empty override leaves the saved Settings model in charge of the render.
  const [cloudModelsByMode, setCloudModelsByMode] = useState({});
  const [savedCloudModelsByMode, setSavedCloudModelsByMode] = useState({});
  const setCloudModel = useCallback((mode, value) => {
    setCloudModelsByMode((previous) => ({ ...previous, [mode]: value }));
  }, []);
  const [savedLocalModelId, setSavedLocalModelId] = useState(null);
  const mountedRef = useMounted();
  const [batchCount, setBatchCount] = useState(1);
  const [cleanC2PA, setCleanC2PA] = useState(true);
  const [denoise, setDenoise] = useState(false);
  const [verifyImage, setVerifyImage] = useState(false);
  const [savedCleanC2PAByMode, setSavedCleanC2PAByMode] = useState({});
  const [savedDenoiseByMode, setSavedDenoiseByMode] = useState({});
  const wantI2iModeRef = useRef(false);

  const reloadBackends = useCallback(() => getSettings({ silent: true }).then((settings) => {
    setSettingsLoadFailed(false);
    const backends = deriveAvailableBackends(settings);
    const cleanC2PAByMode = {};
    const denoiseByMode = {};
    const savedModelsByMode = {};
    for (const mode of Object.values(IMAGE_GEN_MODE)) {
      const config = settings?.imageGen?.[mode];
      const cleaners = resolveCleanersFromConfig(config, mode);
      cleanC2PAByMode[mode] = cleaners.cleanC2PA;
      denoiseByMode[mode] = cleaners.denoise;
      savedModelsByMode[mode] = config?.model;
    }
    const saved = resolveDefaultImageMode(settings);
    const next = configureBackends(backends, saved);
    setSavedCloudModelsByMode(savedModelsByMode);
    setSavedLocalModelId(settings?.imageGen?.local?.modelId || '');
    setSavedCleanC2PAByMode(cleanC2PAByMode);
    setSavedDenoiseByMode(denoiseByMode);
    setCleanC2PA(cleanC2PAByMode[next] === true);
    setDenoise(denoiseByMode[next] === true);
  }).catch(() => {
    setSettingsLoadFailed(true);
    setSavedLocalModelId('');
  }), [configureBackends]);

  const switchMode = useCallback((next) => {
    setSelectedMode(next);
    setCleanC2PA(savedCleanC2PAByMode[next] === true);
    setDenoise(savedDenoiseByMode[next] === true);
  }, [savedCleanC2PAByMode, savedDenoiseByMode, setSelectedMode]);

  useEffect(() => { reloadBackends(); }, [reloadBackends]);

  const restoreActiveJob = useCallback((activeJob) => {
    setStylePreset(null);
    setSelectedUniverse(null);
    // Text typed since that job was sent wins over the job's copy.
    if (activeJob.prompt && !restored?.prompt) setPrompt(activeJob.prompt);
    if (activeJob.negativePrompt != null && !restored?.prompt) setNegativePrompt(activeJob.negativePrompt);
    if (activeJob.modelId) setModelId(activeJob.modelId);
    if (activeJob.width) setWidth(activeJob.width);
    if (activeJob.height) setHeight(activeJob.height);
    if (activeJob.steps != null) setSteps(activeJob.steps);
    if (activeJob.guidance != null) setGuidance(activeJob.guidance);
    if (activeJob.cfgScale != null) setCfgScale(activeJob.cfgScale);
    if (activeJob.seed != null) setSeed(activeJob.seed);
    if (activeJob.quantize != null) setQuantize(String(activeJob.quantize));
  }, []);

  useEffect(() => {
    if (modelId || savedLocalModelId === null || !models.length) return;
    const preferredId = models.some((model) => model.id === savedLocalModelId)
      ? savedLocalModelId
      : LOCAL_IMAGEGEN_DEFAULT_MODEL;
    setModelId(models.some((model) => model.id === preferredId) ? preferredId : models[0].id);
  }, [models, savedLocalModelId, modelId]);

  const handleModelChange = useCallback((nextModelId) => {
    setModelId(nextModelId);
    setSteps('');
    setGuidance('');
  }, []);

  const handleResolutionChange = useCallback((nextWidth, nextHeight) => {
    setWidth(nextWidth);
    setHeight(nextHeight);
  }, []);

  const requestI2iMode = useCallback(() => {
    wantI2iModeRef.current = true;
  }, []);

  const applyRemixFields = useCallback((item, { applyModel = true } = {}) => {
    const image = item?.raw || item;
    setStylePreset(null);
    setSelectedUniverse(null);
    setPrompt(withoutAddedHouseRules(image.prompt ?? image.metadata?.prompt ?? '', image.promptAdditions ?? image.metadata?.promptAdditions));
    setNegativePrompt(image.negativePrompt ?? image.negative_prompt ?? image.metadata?.negativePrompt ?? '');
    if (image.seed != null) setSeed(String(image.seed));
    if (image.steps) setSteps(String(image.steps));
    if (image.guidance != null) setGuidance(String(image.guidance));
    if (image.cfgScale != null) setCfgScale(image.cfgScale);
    if (image.quantize) setQuantize(String(image.quantize));
    if (image.width) setWidth(image.width);
    if (image.height) setHeight(image.height);
    if (applyModel && image.modelId && models.some((model) => model.id === image.modelId)) setModelId(image.modelId);
    setSelectedLoras(resolveRemixLoras(image, availableLoras));
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return image;
  }, [availableLoras, models]);

  const onApplyGalleryRaw = useCallback((raw) => {
    applyRemixFields(raw, { applyModel: false });
    setPrompt(raw.prompt || '');
  }, [applyRemixFields]);

  const inputs = useImageGenInputs({
    mountedRef,
    restored,
    onApplyDimensions: handleResolutionChange,
    onRequestI2iMode: requestI2iMode,
    onApplyGalleryRaw,
  });

  const handleRemix = useCallback((item, { applyModel = true, restoreInputs = true } = {}) => {
    const image = applyRemixFields(item, { applyModel });
    if (restoreInputs) inputs.restoreRemixInputs(image);
  }, [applyRemixFields, inputs.restoreRemixInputs]);

  const { initImage, referenceImages } = inputs;
  const currentModel = models.find((model) => model.id === modelId);
  const isFlux2Model = currentModel?.runner === RUNNER_FAMILIES.FLUX2;
  const sharesFlux2Venv = isFlux2Model || usesDiffusersRunner(currentModel);
  const isEditOnlyModel = currentModel?.editOnly === true;
  const editImageMissing = isLocalMode && !remoteTargetActive && isEditOnlyModel && initImage.source == null;
  // A peer chooses its own model; the retained local selection cannot constrain it.
  const localModel = isLocalMode && !remoteTargetActive ? currentModel : null;
  const localLimits = localImageInputLimits(localModel);
  const cloudModelPicker = resolveCloudModelPicker({
    mode: effectiveMode, cloudModelsByMode, savedCloudModelsByMode, setCloudModel,
    liveDefaultsByMode: { [IMAGE_GEN_MODE.AGY]: backend.agy.defaultModel },
    liveModelsByMode: {
      [IMAGE_GEN_MODE.AGY]: backend.agy.models,
      [IMAGE_GEN_MODE.RUNWAY]: backend.runwayImageModels,
      [IMAGE_GEN_MODE.FAL]: backend.falCatalog?.models,
    },
  });
  const cloudInputCap = isCloudMode ? maxInputImages(effectiveMode, cloudModelPicker.resolvedModel) : null;
  const textOnlyCloudModel = !remoteTargetActive && cloudInputCap === 0;
  const i2iCapable = remoteTargetActive
    ? remoteTarget.acceptsInput('initImage') || initImage.source != null
    : !textOnlyCloudModel && isI2iCapableMode(effectiveMode) && localLimits.initImage;
  const referenceSlotCount = remoteTargetActive
    ? (remoteTarget.acceptsInput('referenceImages') ? 4 : 0)
    : referenceSlotsFor(effectiveMode, {
      hasInitImage: initImage.source != null,
      maxSlots: isLocalMode || Number.isFinite(cloudInputCap) ? REFERENCE_SLOT_COUNT : 4,
      localLimits,
      cloudModelId: cloudModelPicker.resolvedModel,
    });
  const universePreset = useMemo(
    () => selectedUniverse ? withUniverseLabel(universeStylePreset(selectedUniverse)) : null,
    [selectedUniverse],
  );
  const activeStylePresets = useMemo(() => [universePreset, stylePreset].filter(Boolean), [universePreset, stylePreset]);
  const composedPrompt = useMemo(
    () => composeStyledPrompt(prompt, negativePrompt, activeStylePresets),
    [prompt, negativePrompt, activeStylePresets],
  );
  const activeReferenceImages = useMemo(
    () => referenceImages.slice(0, referenceSlotCount),
    [referenceImages, referenceSlotCount],
  );
  const populatedRefs = useMemo(
    () => activeReferenceImages.filter((slot) => slot.file != null),
    [activeReferenceImages],
  );
  const droppedRefCount = useMemo(
    () => referenceImages.slice(referenceSlotCount).filter((slot) => slot.file != null).length,
    [referenceImages, referenceSlotCount],
  );
  const unsupportedCloudInputs = textOnlyCloudModel && (initImage.source != null || droppedRefCount > 0);
  const { unsupportedLocalInputs, referenceRefusal } = resolveLocalInputGate(localModel, localLimits, {
    negativePrompt: composedPrompt.negativePrompt,
    width,
    height,
    steps,
    guidance,
    seed,
    hasInitImage: initImage.source != null,
    populatedRefCount: populatedRefs.length,
    droppedRefCount,
    loraCount: selectedLoras.length,
  });
  const remoteUnsupportedInputs = useMemo(
    () => resolveRemoteUnsupportedInputs(remoteTargetActive, remoteTarget, initImage.source != null, populatedRefs.length, selectedLoras.length),
    [remoteTargetActive, remoteTarget, initImage.source, populatedRefs.length, selectedLoras.length],
  );
  const remoteBlocked = remoteTargetActive
    ? (remoteTarget.blockedReason || remoteUnsupportedInputs)
    : null;
  const { needsPrompt, promptHint } = resolvePromptRequirement({
    remoteTargetActive,
    effectiveMode,
    cloudModeLabel,
    i2iCapable,
    hasInitImage: initImage.source != null,
    populatedRefCount: populatedRefs.length,
    prompt,
    composedPrompt,
  });
  const currentRunnerFamily = currentModel?.runner || RUNNER_FAMILIES.MFLUX;
  const currentCompatKey = loraCompatKey(currentModel);
  const needsHfTokenGate = isLocalMode && !!currentModel?.requiresHfToken && !isFlux2Model;
  const statusReadiness = imageGenReadiness(status);
  const statusReady = statusReadiness === 'ready';
  const statusUnknown = statusReadiness === 'unknown';
  const notConnected = status && status.connected === false;
  const providerUnavailable = Boolean(!remoteTargetActive && notConnected);
  const providerUnavailableReason = status?.reason || 'Selected provider is unavailable';

  const handoffs = useImageGenHandoffs({
    searchParams,
    setSearchParams,
    handoffStylePreset,
    handoffReferenceFiles,
    mountedRef,
    isLocalMode,
    remoteTargetActive,
    availableBackends,
    savedLocalModelId,
    settingsLoadFailed,
    modelCatalog,
    loraCatalog,
    modelId,
    currentModel,
    currentCompatKey,
    selectedLoras,
    switchMode,
    handleRemix,
    restoreUrlInitImage: inputs.restoreUrlInitImage,
    restoreReferenceImages: inputs.restoreReferenceImages,
    setters: {
      setPrompt,
      setNegativePrompt,
      setOptionsOpen,
      setStylePreset,
      setSelectedUniverse,
      setModelId,
      setWidth,
      setHeight,
      setSteps,
      setGuidance,
      setSeed,
      setQuantize,
      setSelectedLoras,
    },
  });

  useEffect(() => {
    draft.keep({
      prompt,
      negativePrompt,
      mode: '',
      sourceImage: initImage.source === 'gallery' ? initImage.name : '',
      lastImage: '',
      // A slot still loading its gallery picture keeps that name.
      referenceImages: referenceImages.map((slot) => (slot.file ? slot.galleryName : slot.pendingGalleryName)).filter(Boolean),
      uploads: (initImage.source === 'upload' ? 1 : 0) + referenceImages.filter((slot) => slot.file && !slot.galleryName).length,
    });
  });

  const startEmpty = () => {
    draft.clear();
    setPrompt('');
    setNegativePrompt('');
    inputs.handleClearInitImage();
    inputs.clearReferenceImages();
  };

  const sharedSubmitGates = [
    [handoffs.loraTest.pending, 'Preparing this LoRA test…'],
    [handoffs.loraTest.error, handoffs.loraTest.error],
    [handoffs.remix.pending, 'Restoring this image’s settings…'],
    [localBackendPending, 'Checking the image backend…'],
    [remoteBlocked, remoteBlocked],
    [providerUnavailable, providerUnavailableReason],
    [editImageMissing, 'This image-edit model needs a source image — open Options and upload one first'],
    [needsPrompt, promptHint],
    [!remoteTargetActive && cloudModelPicker.unavailable, 'Select an available Runway model in Options or update your Settings default.'],
    [unsupportedCloudInputs],
  ];
  const submitBlock = resolveSubmitBlock([[unsupportedLocalInputs, unsupportedLocalInputs], ...sharedSubmitGates]);
  const comparisonEligible = Boolean(localModel && !isEditOnlyModel && localModel.supportsSeed !== false);
  const comparisonBlock = resolveSubmitBlock([
    [!comparisonEligible, 'Choose a local text-to-image model with seed support.'],
    [initImage.source != null || populatedRefs.length > 0 || droppedRefCount > 0, 'Clear the selected images to compare text-to-image styles.'],
    [seed !== '' && (!Number.isSafeInteger(Number(seed)) || Number(seed) < 0), 'Enter a nonnegative whole-number seed or leave it blank.'],
    ...sharedSubmitGates,
  ]);

  const activeFiling = useMemo(() => ({
    filmShot: filmShotOf(searchParams),
    musicVideoShot: musicVideoShotOf(searchParams),
  }), [searchParams]);
  const defaultLocalModelId = useMemo(() => {
    if (!models.length) return savedLocalModelId || LOCAL_IMAGEGEN_DEFAULT_MODEL;
    const preferredId = models.some((model) => model.id === savedLocalModelId)
      ? savedLocalModelId
      : LOCAL_IMAGEGEN_DEFAULT_MODEL;
    return models.some((model) => model.id === preferredId) ? preferredId : models[0].id;
  }, [models, savedLocalModelId]);
  const insideOptionsGateActive = Boolean(
    editImageMissing
    || unsupportedLocalInputs
    || unsupportedCloudInputs
    || remoteBlocked
    || (!remoteTargetActive && cloudModelPicker.unavailable),
  );
  const prevInsideOptionsGateRef = useRef(false);
  useEffect(() => {
    if (insideOptionsGateActive && !prevInsideOptionsGateRef.current) expandOptions();
    prevInsideOptionsGateRef.current = insideOptionsGateActive;
  }, [insideOptionsGateActive, expandOptions]);

  useEffect(() => {
    if (!wantI2iModeRef.current) return;
    if (i2iCapable) {
      wantI2iModeRef.current = false;
      return;
    }
    if (!availableBackends.length) return;
    const mode = pickI2iMode(availableBackends);
    if (mode) {
      switchMode(mode);
      wantI2iModeRef.current = false;
    }
  }, [availableBackends, i2iCapable, switchMode]);

  const ensureI2iCapableMode = useCallback(() => {
    if (i2iCapable) return;
    const mode = pickI2iMode(availableBackends);
    if (mode) switchMode(mode);
    else wantI2iModeRef.current = true;
  }, [i2iCapable, availableBackends, switchMode]);

  return {
    fields: {
      prompt,
      setPrompt,
      negativePrompt,
      setNegativePrompt,
      optionsOpen,
      setOptionsOpen,
      toggleOptionsOpen,
      stylePreset,
      setStylePreset,
      selectedUniverse,
      setSelectedUniverse,
      modelId,
      setModelId,
      width,
      setWidth,
      height,
      setHeight,
      steps,
      setSteps,
      guidance,
      setGuidance,
      cfgScale,
      setCfgScale,
      quantize,
      setQuantize,
      seed,
      setSeed,
      selectedLoras,
      setSelectedLoras,
      batchCount,
      setBatchCount,
      cleanC2PA,
      setCleanC2PA,
      denoise,
      setDenoise,
      verifyImage,
      setVerifyImage,
    },
    cloudModelPicker,
    catalogs: {
      models,
      modelsState: modelCatalog.state,
      modelsError: modelCatalog.error,
      retryModels: modelCatalog.retry,
      availableLoras,
      lorasState: loraCatalog.state,
      lorasError: loraCatalog.error,
      retryLoras: loraCatalog.retry,
    },
    settings: {
      savedCleanC2PAByMode,
      savedDenoiseByMode,
      reloadBackends,
    },
    images: {
      initImage: inputs.initImage,
      initImageStrength: inputs.initImageStrength,
      setInitImageStrength: inputs.setInitImageStrength,
      galleryPicker: inputs.galleryPicker,
      setGalleryPicker: inputs.setGalleryPicker,
      activeReferenceImages,
      handlePickInitImage: inputs.handlePickInitImage,
      handleClearInitImage: inputs.handleClearInitImage,
      handlePickReferenceImage: inputs.handlePickReferenceImage,
      handleClearReferenceImage: inputs.handleClearReferenceImage,
      clearReferenceImages: inputs.clearReferenceImages,
      handleReferenceStrengthChange: inputs.handleReferenceStrengthChange,
      handleGallerySelect: inputs.handleGallerySelect,
    },
    derived: {
      submitBlock,
      comparisonEligible,
      comparisonBlock,
      unsupportedLocalInputs,
      referenceRefusal,
      localLimits,
      unsupportedCloudInputs,
      currentModel,
      isFlux2Model,
      sharesFlux2Venv,
      isEditOnlyModel,
      i2iCapable,
      referenceSlotCount,
      showReferenceStrength: supportsReferenceStrength(effectiveMode) && isFlux2Model,
      // A cloud render shows and sends no seed, so its batch has none to step.
      batchSeed: isCloudMode && !remoteTargetActive ? '' : seed,
      composedPrompt,
      styledPrompt: composedPrompt.prompt,
      activeStylePresets,
      universePreset,
      populatedRefs,
      droppedRefCount,
      remoteUnsupportedInputs,
      remoteTargetActive,
      editImageMissing,
      needsPrompt,
      promptHint,
      currentRunnerFamily,
      currentCompatKey,
      needsHfTokenGate,
      activeFiling,
      defaultLocalModelId,
      statusReady,
      statusUnknown,
      providerUnavailable,
    },
    actions: {
      handleModelChange,
      handleResolutionChange,
      handleRemix,
      switchMode,
      ensureI2iCapableMode,
      setGalleryInitImage: inputs.setGalleryInitImage,
      restoreActiveJob,
    },
    loraTest: handoffs.loraTest,
    remix: handoffs.remix,
    draft: { notice: draft.notice, startEmpty },
  };
}
