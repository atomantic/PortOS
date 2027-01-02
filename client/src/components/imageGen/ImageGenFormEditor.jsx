import { Sparkles, X } from '../icons';
import { batchCopySeed } from '../../lib/genUtils';
import { buildMediaOptionsSummary } from '../../lib/mediaOptionsSummary';
import MediaOptionsDisclosure from '../media/MediaOptionsDisclosure';
import StylePresetPicker from '../media/StylePresetPicker';
import UniverseStylePicker from '../media/UniverseStylePicker';
import PromptEnhancer from '../media/PromptEnhancer';
import PromptFromMedia from '../media/PromptFromMedia';
import RemoteMediaTargetPicker from '../federatedMedia/RemoteMediaTargetPicker';
import MusicVideoFilingSelect from '../media/MusicVideoFilingSelect';
import FilmShotFilingChip from '../media/FilmShotFilingChip';
import MusicVideoShotFilingChip from '../media/MusicVideoShotFilingChip';
import { FormField } from '../ui/FormField';
import Banner from '../ui/Banner';
import ListLoadError from '../ui/ListLoadError';
import AutoSizeTextarea from '../ui/AutoSizeTextarea';
import ModelInputPreview from '../media/ModelInputPreview';
import GenerationDraftNotice from '../media/GenerationDraftNotice';
import HfTokenBanner from './HfTokenBanner';
import ImageGenControls from './ImageGenControls';
import InitImagePicker from './InitImagePicker';
import LoraPicker from './LoraPicker';
import ReferenceImagePicker from './ReferenceImagePicker';
import { appendTriggerWords } from '../../lib/loraTriggers';
import { IMAGE_GEN_MODE } from '../../lib/imageGenBackends';
import FalCatalogStatus from './FalCatalogStatus.jsx';
import { useStickyTopOffset } from '../../hooks/useStickyTopOffset';
import DraftNumber from '../ui/DraftNumber';

export default function ImageGenFormEditor({ form, backend, generation, styleComparison }) {
  const { fields, catalogs, settings, derived, actions, loraTest, cloudModelPicker } = form;
  const { effectiveMode, isLocalMode, isAgyMode, remoteTarget } = backend;
  const isFalMode = effectiveMode === IMAGE_GEN_MODE.FAL;
  // An edit (a source image or references) leads the fal.ai list with its featured edit endpoints.
  const falEditing = isFalMode && (form.images?.initImage?.source != null || derived.populatedRefs?.length > 0);
  const {
    modelDownload,
    hfTokenPresent,
    refreshHfTokenStatus,
    flux2Status,
    refreshFlux2Status,
    needsFlux2Token,
  } = generation;

  const activeFiling = derived.activeFiling || { filmShot: null, musicVideoShot: null };
  const hasActiveShotChip = Boolean(activeFiling.filmShot || activeFiling.musicVideoShot?.sceneId);
  const hasActiveMusicVideoOnly = Boolean(activeFiling.musicVideoShot?.projectId && !activeFiling.musicVideoShot?.sceneId);
  const cloudOverrideId = !isLocalMode && !derived.remoteTargetActive ? cloudModelPicker?.controlProps?.cloudModel : '';
  const cloudOverrideOption = cloudOverrideId
    ? cloudModelPicker?.controlProps?.cloudModelOptions?.find((option) => option.id === cloudOverrideId)
    : null;
  const nonDefaultModelLabel = isLocalMode && !derived.remoteTargetActive
    ? (fields.modelId && derived.defaultLocalModelId && fields.modelId !== derived.defaultLocalModelId
      ? (derived.currentModel?.name || fields.modelId)
      : null)
    : (cloudOverrideId ? (cloudOverrideOption?.label || cloudOverrideId) : null);
  const summaryItems = buildMediaOptionsSummary({
    model: nonDefaultModelLabel,
    resolution: (fields.width !== 1024 || fields.height !== 1024) ? `${fields.width}×${fields.height}` : null,
    stylePreset: fields.stylePreset?.label || fields.stylePreset?.name || null,
    universeStyle: fields.selectedUniverse?.name || fields.selectedUniverse?.label || null,
    loraCount: isLocalMode && !derived.remoteTargetActive ? (fields.selectedLoras?.length || 0) : 0,
    remotePeer: derived.remoteTargetActive && remoteTarget?.peer
      ? (remoteTarget.peer.name || remoteTarget.peer.address || 'Remote')
      : null,
    filmShot: activeFiling.filmShot,
    musicVideoShot: activeFiling.musicVideoShot,
  });
  const defaultSummary = `${fields.width}×${fields.height} · Default style · ${isLocalMode ? 'Local' : (backend.cloudModeLabel || 'Cloud')}`;

  return (
    <div className="min-w-0 bg-port-card border border-port-border rounded-xl p-3 sm:p-4 space-y-3">
      <FormField label="Prompt" labelClassName="block text-xs font-medium text-port-text-muted mb-1">
        <AutoSizeTextarea
          value={fields.prompt}
          onChange={(event) => fields.setPrompt(event.target.value)}
          rows={3}
          className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text focus:outline-hidden focus:border-port-accent disabled:opacity-50 min-h-[80px]"
          placeholder="Describe the image you want to generate..."
        />
      </FormField>
      <GenerationDraftNotice notice={form.draft?.notice} onStartEmpty={form.draft?.startEmpty} />
      <ModelInputPreview preview={generation.modelInputPreview} prompt={fields.prompt} houseRules={generation.houseRules} />

      <ImageGenActionBar form={form} generation={generation} styleComparison={styleComparison} />

      {hasActiveMusicVideoOnly && <MusicVideoFilingSelect id="image-gen-music-video" />}
      {hasActiveShotChip && (
        <>
          <MusicVideoShotFilingChip />
          <FilmShotFilingChip />
        </>
      )}

      {(loraTest.pending || loraTest.error) && (
        <Banner tone={loraTest.error ? 'error' : 'info'}>
          <p>{loraTest.error || 'Preparing this LoRA test…'}</p>
          <button type="button" onClick={loraTest.dismiss} className="underline min-h-[44px]">
            Cancel LoRA test
          </button>
        </Banner>
      )}

      {needsFlux2Token && (
        <HfTokenBanner
          modelLabel={derived.currentModel?.name || 'FLUX.2-klein'}
          licenseUrl={flux2Status.licenseUrl}
          onSaved={refreshFlux2Status}
        />
      )}
      {derived.needsHfTokenGate && hfTokenPresent === false && (
        <HfTokenBanner
          modelLabel={derived.currentModel?.name || fields.modelId}
          licenseUrl={derived.currentModel?.licenseUrl}
          onSaved={refreshHfTokenStatus}
        />
      )}

      <MediaOptionsDisclosure
        open={fields.optionsOpen}
        onToggle={fields.toggleOptionsOpen ?? fields.setOptionsOpen}
        summaryItems={summaryItems}
        defaultSummary={defaultSummary}
      >
        {!hasActiveMusicVideoOnly && <MusicVideoFilingSelect id="image-gen-music-video" />}
        {!hasActiveShotChip && (
          <>
            <MusicVideoShotFilingChip />
            <FilmShotFilingChip />
          </>
        )}
        <UniverseStylePicker
          value={fields.selectedUniverse?.id || ''}
          onChange={fields.setSelectedUniverse}
        />
        <StylePresetPicker
          value={fields.stylePreset?.id || ''}
          onChange={fields.setStylePreset}
        />
        {(derived.localLimits.negativePrompt || fields.negativePrompt) && <FormField label="Negative Prompt" labelClassName="block text-xs font-medium text-port-text-muted mb-1">
          <AutoSizeTextarea
            value={fields.negativePrompt}
            onChange={(event) => fields.setNegativePrompt(event.target.value)}
            rows={3}
            className="w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-port-text focus:outline-hidden focus:border-port-accent disabled:opacity-50 min-h-[80px]"
            placeholder="What to avoid..."
          />
          {!derived.localLimits.negativePrompt && (
            <p className="mt-1 text-xs text-port-warning">This model has no negative prompt. Clear this field before rendering.</p>
          )}
        </FormField>}

        <PromptEnhancer
          kind="image"
          prompt={fields.prompt}
          setPrompt={fields.setPrompt}
          negativePrompt={fields.negativePrompt}
          setNegativePrompt={fields.setNegativePrompt}
          renderConfig={{ stylePreset: fields.stylePreset?.id, mode: effectiveMode }}
        />
        <PromptFromMedia
          kindDefault="both"
          applyKind="image"
          setPrompt={fields.setPrompt}
          setNegativePrompt={fields.setNegativePrompt}
        />

        {effectiveMode !== IMAGE_GEN_MODE.GROK && (
          <RemoteMediaTargetPicker
            target={remoteTarget}
            kind="image"
            localBlockedReason={derived.remoteUnsupportedInputs}
          />
        )}

        <ImageGenControls
          mode={effectiveMode}
          models={catalogs.models}
          modelsState={catalogs.modelsState}
          modelsError={catalogs.modelsError}
          onRetryModels={catalogs.retryModels}
          modelId={fields.modelId}
          onModelChange={actions.handleModelChange}
          width={fields.width}
          height={fields.height}
          onResolutionChange={actions.handleResolutionChange}
          steps={fields.steps}
          onStepsChange={fields.setSteps}
          guidance={fields.guidance}
          onGuidanceChange={fields.setGuidance}
          cfgScale={fields.cfgScale}
          onCfgScaleChange={fields.setCfgScale}
          quantize={fields.quantize}
          onQuantizeChange={fields.setQuantize}
          seed={fields.seed}
          onSeedChange={fields.setSeed}
          showSeed
          remoteTargetActive={derived.remoteTargetActive}
          showModel={!derived.remoteTargetActive}
          showQuantize={!derived.remoteTargetActive}
          modelStatus={isLocalMode ? modelDownload.getStatus(fields.modelId) : null}
          onModelDownload={isLocalMode ? modelDownload.start : undefined}
          onModelDownloadCancel={modelDownload.cancel}
          runtimeStatus={isLocalMode ? backend.status : null}
          onRuntimeRemedy={backend.openRuntimeInstall}
          {...cloudModelPicker.controlProps}
          cloudModelEditing={falEditing}
        />
        {isFalMode && backend.falCatalog && <FalCatalogStatus catalog={backend.falCatalog} />}
        {isAgyMode && backend.agy.error && (
          <p role="status" className="text-xs text-port-warning">
            {backend.agy.error} — renders will use the model saved in Media Gen Settings.
          </p>
        )}

        <ImageGenModelInputs form={form} backend={backend} />
        <ImageGenPostProcessOptions fields={fields} settings={settings} mode={effectiveMode} />
      </MediaOptionsDisclosure>

      <ImageGenErrorBanner error={generation.error} errorMeta={generation.errorMeta} />
    </div>
  );
}

function ImageGenActionBar({ form, generation, styleComparison }) {
  const stickyBarRef = useStickyTopOffset();
  const { fields, derived, images } = form;
  const { generating, submitPending, canCancel, statusMsg, progressPct, pendingQueued, stageLabel, error } = generation;
  const lastBatchSeed = batchCopySeed(derived.batchSeed, fields.batchCount - 1);
  const batchSeedRange = lastBatchSeed === undefined ? null
    : `seeds ${batchCopySeed(derived.batchSeed, 0)} to ${lastBatchSeed}`;
  const showEditImageMissing = Boolean(derived.editImageMissing && !derived.providerUnavailable);
  const showPromptHint = Boolean(derived.needsPrompt && !derived.providerUnavailable);
  const hasValidationHints = Boolean(derived.unsupportedCloudInputs || showEditImageMissing || showPromptHint);
  return (
    <div
      ref={stickyBarRef}
      className="sticky top-0 z-10 -mx-3 flex flex-col gap-2 border-y border-port-border bg-port-card/95 px-3 py-2 backdrop-blur sm:-mx-4 sm:px-4 lg:static lg:mx-0 lg:border-0 lg:bg-transparent lg:p-0 lg:backdrop-blur-none"
      data-testid="image-primary-actions"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={derived.submitBlock.disabled || submitPending}
          title={derived.submitBlock.reason}
          aria-describedby={derived.unsupportedCloudInputs ? 'image-gen-unsupported-cloud-inputs' : undefined}
          className="port-btn port-btn-primary flex min-h-[44px] gap-2"
        >
          <Sparkles className="w-4 h-4" /> {generating ? 'Queue' : 'Generate'}
          {fields.batchCount > 1 && <span className="text-xs">× {fields.batchCount}</span>}
        </button>
        {derived.comparisonEligible && styleComparison && (
          <button
            type="button"
            aria-expanded={styleComparison.open}
            aria-controls={styleComparison.open ? styleComparison.id : undefined}
            onClick={styleComparison.toggle}
            className="min-h-[44px] rounded-lg border border-port-border px-3 text-sm hover:bg-port-border/30"
          >
            Compare styles
          </button>
        )}
        <label className="flex items-center gap-1.5 text-xs text-port-text-muted" title="Batch size: number of renders to queue per submit">
          <span className="select-none font-medium">Batch</span>
          <span className="select-none" aria-hidden="true">×</span>
          <DraftNumber integer min={1} max={20} value={fields.batchCount} onCommit={fields.setBatchCount}>
            {(field) => <input type="number" aria-label="Batch size" className="w-14 min-h-[44px] pointer-fine:sm:min-h-0 bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-port-text focus:outline-hidden focus:border-port-accent" {...field} />}
          </DraftNumber>
        </label>
        {fields.batchCount > 1 && batchSeedRange && (
          <span className="text-xs text-port-text-muted" title="Each render in the batch uses the next seed">{batchSeedRange}</span>
        )}
        {canCancel && (
          <button
            type="button"
            onClick={generation.handleCancel}
            className="flex min-h-[44px] items-center gap-2 rounded-lg bg-port-error px-3 py-2 text-sm font-medium text-white hover:bg-port-error/80"
          >
            <X className="w-4 h-4" /> Cancel current
          </button>
        )}
        {pendingQueued > 0 && (
          <span className="text-xs px-2 py-1 rounded bg-port-accent/20 text-port-accent border border-port-accent/30">
            +{pendingQueued} queued
          </span>
        )}
        {progressPct != null && <span className="text-xs text-port-accent">{progressPct}%</span>}
        {(generating || error) && (
          <span role="status" className={`text-xs truncate ${error ? 'text-port-error' : 'text-port-text-muted'}`}>
            {error ? String(error).split('\n')[0] : stageLabel || statusMsg || 'Working...'}
          </span>
        )}
      </div>
      {hasValidationHints && (
        <div
          className="flex flex-wrap items-center gap-2 text-xs text-port-warning"
          data-testid="image-action-validation"
        >
          {derived.unsupportedCloudInputs && (
            <>
              <span id="image-gen-unsupported-cloud-inputs" role="status">
                This text-only model cannot use the selected images. Clear them or switch to a model that accepts images.
              </span>
              <button
                type="button"
                className="min-h-[44px] pointer-fine:sm:min-h-0 rounded-lg border border-port-border px-3 py-1 text-xs text-port-text hover:bg-port-border/30"
                onClick={() => {
                  images.handleClearInitImage();
                  images.clearReferenceImages();
                }}
              >
                Clear selected images
              </button>
            </>
          )}
          {showEditImageMissing && (
            <span>Open Options to upload a source image for this edit model</span>
          )}
          {showPromptHint && (
            <span>{derived.promptHint}</span>
          )}
        </div>
      )}
    </div>
  );
}

function ImageGenModelInputs({ form, backend }) {
  const { fields, catalogs, images, derived } = form;
  const { isLocalMode, cloudModeLabel } = backend;
  return (
    <>
      {isLocalMode && catalogs.lorasState === 'error' && (
        <ListLoadError what="the LoRA library" error={catalogs.lorasError} onRetry={catalogs.retryLoras} />
      )}
      {isLocalMode && derived.localLimits.loras && (
        <LoraPicker
          availableLoras={catalogs.availableLoras}
          selected={fields.selectedLoras}
          onChange={fields.setSelectedLoras}
          currentRunnerFamily={derived.currentRunnerFamily}
          currentCompatKey={derived.currentCompatKey}
          onAppendTrigger={(words) => fields.setPrompt((prompt) => appendTriggerWords(prompt, words, derived.styledPrompt))}
          prompt={derived.styledPrompt}
        />
      )}
      {isLocalMode && !derived.localLimits.loras && fields.selectedLoras.length > 0 && (
        <Banner tone="warning" size="sm">
          This model cannot use the selected LoRAs. Remove them before rendering.
          <button type="button" className="ml-2 min-h-[44px] text-port-accent" onClick={() => fields.setSelectedLoras([])}>Remove selected LoRAs</button>
        </Banner>
      )}
      {isLocalMode && !derived.localLimits.initImage && images.initImage.source != null && (
        <Banner tone="warning" size="sm">
          This model cannot use the selected input image.
          <button type="button" className="ml-2 min-h-[44px] text-port-accent" onClick={images.handleClearInitImage}>Remove input image</button>
        </Banner>
      )}

      {derived.i2iCapable && (
        <InitImagePicker
          initImage={images.initImage}
          initImageStrength={images.initImageStrength}
          onStrengthChange={images.setInitImageStrength}
          onPick={images.handlePickInitImage}
          onClear={images.handleClearInitImage}
          onBrowse={() => images.setGalleryPicker({ kind: 'init' })}
          editOnly={derived.isEditOnlyModel}
        />
      )}

      {derived.referenceSlotCount > 0 && (
        <ReferenceImagePicker
          referenceImages={images.activeReferenceImages}
          showStrength={derived.showReferenceStrength}
          caption={isLocalMode
            ? `up to ${derived.referenceSlotCount} images for ${derived.currentModel?.name || 'this model'} multi-reference edit`
            : `up to ${derived.referenceSlotCount} more image${derived.referenceSlotCount === 1 ? '' : 's'} ${cloudModeLabel} will use as visual references`}
          onPick={images.handlePickReferenceImage}
          onClear={images.handleClearReferenceImage}
          onStrengthChange={images.handleReferenceStrengthChange}
          onBrowse={(slot) => images.setGalleryPicker({ kind: 'reference', slot })}
        />
      )}

      {derived.droppedRefCount > 0 && !derived.unsupportedCloudInputs && !derived.referenceRefusal && (
        <p className="text-xs text-amber-400" role="status">
          {derived.droppedRefCount} reference image{derived.droppedRefCount === 1 ? '' : 's'} you picked
          {' '}won't be sent — {isLocalMode ? 'this model' : cloudModeLabel} takes {derived.referenceSlotCount}
          {derived.referenceSlotCount === 1 ? ' reference' : ' references'} here
          {images.initImage.source != null && derived.referenceSlotCount > 0 ? ', and the init image already uses a slot' : ''}.
          {' '}They stay selected if you clear the init image or switch backends.
        </p>
      )}

      {derived.referenceRefusal && (
        <Banner tone="warning" size="sm">
          {derived.referenceRefusal}
          <button type="button" className="ml-2 min-h-[44px] text-port-accent" onClick={images.clearReferenceImages}>Remove reference images</button>
        </Banner>
      )}
    </>
  );
}

function ImageGenPostProcessOptions({ fields, settings, mode }) {
  return (
    <div className="flex flex-col gap-1 text-xs text-gray-400">
      <label
        className="flex items-center gap-2 cursor-pointer select-none"
        title="Lossless strip of the gpt-image C2PA provenance chunk. Pixels untouched. Overrides the saved Media Gen Settings default for this render only."
      >
        <input
          type="checkbox"
          checked={fields.cleanC2PA}
          onChange={(event) => fields.setCleanC2PA(event.target.checked)}
          className="rounded"
        />
        <span>
          Clean C2PA
          {settings.savedCleanC2PAByMode[mode] !== undefined && fields.cleanC2PA !== settings.savedCleanC2PAByMode[mode] && (
            <span className="ml-1 text-port-warning">(overrides saved default)</span>
          )}
        </span>
      </label>
      <label
        className="flex items-center gap-2 cursor-pointer select-none"
        title="Median + sharpen pass for AI-artifact reduction. WARNING: blurs annotation text and small details. Skip for sheets, infographics, comic panels."
      >
        <input
          type="checkbox"
          checked={fields.denoise}
          onChange={(event) => fields.setDenoise(event.target.checked)}
          className="rounded"
        />
        <span>
          Denoise <span className="text-port-warning">(blurs text)</span>
          {settings.savedDenoiseByMode[mode] !== undefined && fields.denoise !== settings.savedDenoiseByMode[mode] && (
            <span className="ml-1 text-port-warning">(overrides saved default)</span>
          )}
        </span>
      </label>
      <label
        className="flex items-center gap-2 cursor-pointer select-none"
        title="Checks the generated image for hand and finger counts, extra limbs, and composition."
      >
        <input
          type="checkbox"
          checked={Boolean(fields.verifyImage)}
          onChange={(event) => fields.setVerifyImage(event.target.checked)}
          className="rounded"
        />
        <span className="text-port-accent">
          Verify Quality & Anatomy
        </span>
      </label>
    </div>
  );
}

const ERROR_HEADINGS = {
  gated_repo: 'Model access required',
  hf_unauthorized: 'HuggingFace token rejected',
  repo_not_found: 'Model repo not found',
};

function ImageGenErrorBanner({ error, errorMeta }) {
  if (!error) return null;
  return (
    <div role="alert" className="rounded-lg border border-port-error/40 bg-port-error/10 px-3 py-3 text-xs text-port-error space-y-2">
      <div className="font-semibold text-sm">
        {ERROR_HEADINGS[errorMeta?.kind] || 'Generation failed'}
      </div>
      <div className="whitespace-pre-wrap break-words text-port-warning/90">
        {String(error)}
      </div>
      {errorMeta?.kind === 'gated_repo' && errorMeta?.repo && (
        <a
          href={`https://huggingface.co/${errorMeta.repo}`}
          target="_blank"
          rel="noreferrer"
          className="port-studio-btn port-studio-btn-primary gap-1"
        >
          Request access to {errorMeta.repo} ↗
        </a>
      )}
      {errorMeta?.kind === 'hf_unauthorized' && (
        <div className="text-port-warning/80">
          Paste a fresh token in the HF token banner above (it appears when the model needs one).
        </div>
      )}
    </div>
  );
}
