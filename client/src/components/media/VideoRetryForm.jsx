import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import { previewMediaJobRetry } from '../../services/apiMediaJobs';
import ModelInputPreview from './ModelInputPreview';
import { useCallback, useState, useEffect } from 'react';
import RetryFormActions from './RetryFormActions';
import A2vLoraStageControls from '../videoGen/A2vLoraStageControls';
import { isDefaultA2vLoraStages } from '../../lib/videoLoraStages';
import { FormField } from '../ui/FormField';
import AutoSizeTextarea from '../ui/AutoSizeTextarea';
import { isCloudVideoMode } from '../../lib/imageGenBackends';
import { VIDEO_GEN_MODE } from '../../../../server/lib/generationModes.js';
import {
  normalizeI2vReferenceMode, resolveI2vReferenceStrength,
} from '../../lib/videoReferenceModes';
import { getVideoGenModelContext, listLorasFull } from '../../services/apiImageVideo.js';
import useListResource from '../../hooks/useListResource';
import ListLoadError from '../ui/ListLoadError';
import ModelSelect from '../ModelSelect';
import ResolutionField from './ResolutionField';
import AdvancedParamsPanel from '../videoGen/AdvancedParamsPanel';
import { resolutionOptionsForModel } from '../../lib/videoGenResolutions';
import {
  videoEdgeBoundsForModel, textEncoderOptionsForModel, STOCK_TEXT_ENCODER_ID,
  normalizeTextEncoderForModel, normalizeSpeedProfileForModel, speedProfileIdFromRecord,
  selectedContextFramesForModel,
} from '../../lib/videoGenParams';
import { isDefaultVideoStreamingMode, videoStreamingModeFromRecord } from '../../lib/videoStreamingMode';
import { loraFamilyOf, videoLoraFamily } from '../../lib/runnerFamilies';
import LoraPicker from '../imageGen/LoraPicker';
import { buildVideoRetryOverrides, reconcileModelBoundParams } from './retryOverrides';

const loadModels = async () => (await getVideoGenModelContext({ silent: true }))?.models;
const loadLoras = () => listLorasFull({ silent: true });

// The retry editor deliberately reuses the same resolution and advanced
// controls rendered by VideoGen. Keeping the capability predicates in those
// components means a newly-supported video knob is not silently absent here.
export default function VideoRetryForm({ job, retrying, onSubmit, onCancel }) {
  const p = job.params || {};
  const isHosted = isCloudVideoMode(p.mode);
  const modelCatalog = useListResource(loadModels, { enabled: !isHosted });
  const loraCatalog = useListResource(loadLoras, { enabled: !isHosted });
  const { items: models } = modelCatalog;
  const { items: availableLoras } = loraCatalog;
  const [modelId, setModelId] = useState(p.modelId || '');
  const [prompt, setPrompt] = useState(p.retryPrompt ?? p.prompt ?? '');
  const [negativePrompt, setNegativePrompt] = useState(p.retryNegativePrompt ?? p.negativePrompt ?? '');
  const [width, setWidth] = useState(p.width ?? '');
  const [height, setHeight] = useState(p.height ?? '');
  const [numFrames, setNumFrames] = useState(p.numFrames ?? '');
  const [fps, setFps] = useState(p.fps ?? '');
  const [chunks, setChunks] = useState(p.chunks ?? 1);
  const [chunkPrompts, setChunkPrompts] = useState(p.chunkPrompts || []);
  const [contextFrames, setContextFrames] = useState(p.continuityStrategy === 'frame' ? 0 : (p.contextFrames ?? 0));
  const [seed, setSeed] = useState(p.seed ?? '');
  const [steps, setSteps] = useState(p.steps ?? '');
  const [guidanceScale, setGuidanceScale] = useState(p.guidanceScale ?? '');
  const [imageStrength, setImageStrength] = useState(p.imageStrength ?? '');
  // The conditioning promise rides the retry the same way the strength does — a
  // retry that silently dropped it would re-render an anchored clip under the
  // original job's Inspire label. Absent means the default.
  const [i2vReferenceMode, setI2vReferenceMode] = useState(normalizeI2vReferenceMode(p.i2vReferenceMode));
  const [tiling, setTiling] = useState(p.tiling || 'auto');
  const [disableAudio, setDisableAudio] = useState(p.disableAudio === true);
  const [textEncoderId, setTextEncoderId] = useState(p.textEncoderId || STOCK_TEXT_ENCODER_ID);
  // The failed job's sampler schedule (#4875). Seeded from its params so the
  // picker reports what the render actually used rather than always reading
  // "Quality", and so an unchanged retry re-submits the same schedule.
  const [speedProfileId, setSpeedProfileId] = useState(speedProfileIdFromRecord(p.speedProfileId));
  // Keep a recorded explicit memory request editable until the catalog loads;
  // only the render bridge decides whether its pinned pipeline can honor it.
  const [streamingMode, setStreamingMode] = useState(videoStreamingModeFromRecord(p.streamingMode));
  const [a2vLoraStageStrengths, setA2vLoraStageStrengths] = useState(p.a2vLoraStageStrengths ?? [1, 1]);
  const [selectedLoras, setSelectedLoras] = useState(Array.isArray(p.loras) ? p.loras : []);

  const currentModel = models.find((model) => model.id === modelId) || null;
  // Models arrive asynchronously, so recorded values can only be validated once
  // the catalog entry resolves. One reconciliation pass snaps every model-bound
  // draft value onto what the model declares (see reconcileModelBoundParams);
  // it is idempotent, so re-running as the draft settles cannot loop.
  useEffect(() => {
    if (!currentModel) return;
    const next = reconcileModelBoundParams(currentModel, { numFrames, fps, contextFrames, i2vReferenceMode, textEncoderId, speedProfileId });
    setNumFrames(next.numFrames);
    setFps(next.fps);
    setContextFrames(next.contextFrames);
    setI2vReferenceMode(next.i2vReferenceMode);
    setTextEncoderId(next.textEncoderId);
    setSpeedProfileId(next.speedProfileId);
  }, [currentModel, numFrames, fps, contextFrames, i2vReferenceMode, textEncoderId, speedProfileId]);
  // Hosted backends (grok / fal / reactor) own their params: `mode` is the
  // dispatch discriminator and `modelId` is a provider id the local catalog
  // doesn't know, so the local model / size / sampler / chaining controls don't apply.
  const isReactor = p.mode === VIDEO_GEN_MODE.REACTOR;
  const loraFamily = videoLoraFamily(currentModel);
  const videoLoras = loraFamily ? availableLoras.filter((lora) => loraFamilyOf(lora) === loraFamily) : [];
  const encoderOptions = textEncoderOptionsForModel(currentModel);
  const originalEncoder = normalizeTextEncoderForModel(p.textEncoderId || STOCK_TEXT_ENCODER_ID, currentModel);
  const originalSpeedProfileForModel = normalizeSpeedProfileForModel(speedProfileIdFromRecord(p.speedProfileId), currentModel);
  // Multi-keyframe inputs are not exposed in the sanitized queue projection,
  // but FFLF is their persisted semantic mode. IC/a2v conditioning also pins
  // a single render, so keep the shared chaining controls consistent with the
  // normal VideoGen form for those retry records.
  const chainingLocked = p.mode === 'fflf' || p.mode === 'a2v' || p.mode?.startsWith('ic-');
  const chainingActive = chunks > 1 && !chainingLocked;
  const displayedContextFrames = selectedContextFramesForModel(currentModel, contextFrames);
  const continuationPending = !isHosted && chainingActive && !currentModel;
  const handleModelChange = (event) => {
    const nextModelId = event.target.value;
    const nextModel = models.find((model) => model.id === nextModelId) || null;
    setModelId(nextModelId);
    if (videoLoraFamily(nextModel) !== loraFamily) setSelectedLoras([]);
  };
  const setChunkPromptAt = (index, value) => setChunkPrompts((prev) => {
    const next = [...prev];
    while (next.length <= index) next.push('');
    next[index] = value;
    return next;
  });
  const displayedNumFrames = numFrames === '' ? (currentModel?.defaultFrames ?? 121) : numFrames;
  const displayedFps = fps === '' ? 24 : fps;

  const draft = {
    prompt, negativePrompt: isReactor ? (p.retryNegativePrompt ?? p.negativePrompt ?? '') : negativePrompt,
    modelId, width, height, numFrames, fps, chunks, chunkPrompts, seed, steps,
    guidanceScale, imageStrength, i2vReferenceMode, tiling, disableAudio, textEncoderId, speedProfileId,
    a2vLoraStageStrengths, streamingMode, selectedLoras,
  };
  const overrides = buildVideoRetryOverrides(draft, p, {
    currentModel, isHosted, chainingActive, displayedContextFrames,
    originalEncoder, originalSpeedProfileForModel,
  });
  const fetchPreview = useCallback((body, options) => previewMediaJobRetry(job.id, body, options), [job.id]);
  const modelInputPreview = useModelInputPreview(fetchPreview, overrides, { enabled: !continuationPending });
  const submit = (event) => {
    event.preventDefault();
    if (!continuationPending && !modelInputPreview.error && (overrides?.prompt === undefined || prompt.trim())) onSubmit(overrides);
  };

  // The compose ranges can reject saved values that a prompt-only retry inherits.
  return (
    <form onSubmit={submit} noValidate className="mt-3 pt-3 border-t border-port-border space-y-3">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <FormField label="Prompt" labelClassName="block text-xs font-medium text-gray-400 mb-1">
          <AutoSizeTextarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3} className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white min-h-[80px]" />
        </FormField>
        {isReactor ? (
          <p className="self-center text-xs text-gray-400">Reactor does not support a negative prompt. Put exclusions in the main prompt.</p>
        ) : (
          <FormField label="Negative Prompt" labelClassName="block text-xs font-medium text-gray-400 mb-1">
            <AutoSizeTextarea value={negativePrompt} onChange={(e) => setNegativePrompt(e.target.value)} rows={3} className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white min-h-[80px]" />
          </FormField>
        )}
      </div>
      <ModelInputPreview preview={modelInputPreview} prompt={prompt} alwaysShowFull
        referencesIntro="The retry uses the saved inputs from the original job." />
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        {!isHosted && (
          <FormField className="col-span-2 sm:col-span-3" label="Model" labelClassName="block text-xs font-medium text-gray-400 mb-1">
            {models.length > 0 ? <ModelSelect models={models} value={modelId} onChange={handleModelChange} /> : (
              <input value={modelId} onChange={(e) => setModelId(e.target.value)} className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white" />
            )}
          </FormField>
        )}
        {!isHosted && <ResolutionField presets={resolutionOptionsForModel(currentModel)} width={width} height={height} onChange={(w, h) => { setWidth(w); setHeight(h); }} {...videoEdgeBoundsForModel(currentModel)} snapOnBlur />}
      </div>
      {!isHosted && (modelCatalog.state === 'loading' || loraCatalog.state === 'loading') && (
        <p role="status" className="text-xs text-port-text-muted">Loading video catalogs…</p>
      )}
      {!isHosted && modelCatalog.state === 'error' && (
        <ListLoadError what="video models" error={modelCatalog.error} onRetry={modelCatalog.retry} />
      )}
      {!isHosted && loraCatalog.state === 'error' && (
        <ListLoadError what="video LoRAs" error={loraCatalog.error} onRetry={loraCatalog.retry} />
      )}
      {!isHosted && encoderOptions.length > 1 && (
        <FormField label="Text encoder" labelClassName="block text-xs font-medium text-gray-400 mb-1">
          <ModelSelect models={encoderOptions} value={textEncoderId} onChange={(e) => setTextEncoderId(e.target.value)} getLabel={(option) => option.label} />
        </FormField>
      )}
      {!isHosted && loraFamily && videoLoras.length > 0 && (
        <LoraPicker
          availableLoras={videoLoras}
          selected={selectedLoras}
          onChange={setSelectedLoras}
          currentRunnerFamily={loraFamily}
          currentCompatKey={loraFamily}
          prompt={prompt}
        />
      )}
      {!isHosted && (
        <AdvancedParamsPanel
          mode={p.mode || 'text'} currentModel={currentModel}
          timing={{
            numFrames: displayedNumFrames, onNumFramesChange: setNumFrames,
            chunks, onChunksChange: setChunks, keyframesActive: chainingLocked,
            chunkPrompts, onChunkPromptChange: setChunkPromptAt, chainingActive,
            contextFrames: displayedContextFrames, onContextFramesChange: setContextFrames,
            fps: displayedFps, onFpsChange: setFps,
            seed, onSeedChange: setSeed,
            onRandomSeed: () => setSeed(Math.floor(Math.random() * 2147483647)),
          }}
          samplerMemory={{
            steps, onStepsChange: setSteps,
            guidanceScale, onGuidanceScaleChange: setGuidanceScale,
            speedProfileId, onSpeedProfileChange: setSpeedProfileId, width, height,
            streamingMode, onStreamingModeChange: setStreamingMode,
            showStreamingMode: currentModel ? undefined : !isDefaultVideoStreamingMode(p.streamingMode),
          }}
          conditioningAudio={{
            imageStrength, onImageStrengthChange: setImageStrength,
            i2vReferenceMode, onI2vReferenceModeChange: setI2vReferenceMode,
            effectiveImageStrength: resolveI2vReferenceStrength(i2vReferenceMode, imageStrength),
            tiling, onTilingChange: setTiling,
            disableAudio, onDisableAudioChange: setDisableAudio,
          }}
        />
      )}
      {((!isHosted && p.mode === 'a2v' && currentModel?.a2vLoraStageCapable && selectedLoras.length > 0)
        || !isDefaultA2vLoraStages(a2vLoraStageStrengths)) && (
        <A2vLoraStageControls value={a2vLoraStageStrengths} onChange={setA2vLoraStageStrengths}
          supported={!isHosted && p.mode === 'a2v' && currentModel?.a2vLoraStageCapable && selectedLoras.length > 0} loras={selectedLoras} />
      )}
      <RetryFormActions
        onCancel={onCancel}
        retrying={retrying}
        submitDisabled={continuationPending || !!modelInputPreview.error}
        submitTitle={continuationPending ? 'Waiting for the model continuation capability.' : undefined}
      />
    </form>
  );
}
