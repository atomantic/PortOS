import { GEMINI_WEB_CLIP_REFERENCE_LIMIT } from '../../../../server/lib/geminiWebVideo.js';
import { IC_LORA_MODES, icLoraFrameIssue } from '../../../../server/lib/icLoraRegistry.js';
import { icResolutionIssue } from '../../lib/videoGenParams.js';
import { GROK_CLIP_REFERENCE_LIMIT } from '../../lib/grokVideoClip.js';
import FramePanel from './FramePanel';
import KeyframePanel from './KeyframePanel';
import AudioPanel from './AudioPanel';
import ExtendPanel from './ExtendPanel';
import IcLoraPanel from './IcLoraPanel';
import ReferenceImagesPanel from './ReferenceImagesPanel';

/**
 * The conditioning inputs the selected mode and lane take: keyframes, start /
 * last frames, audio-to-video, extend, reference media (local and per hosted
 * provider), and the IC-LoRA references. Each prop is one `useVideoGenForm()`
 * group; `onBrowse(kind, index)` opens the page's shared gallery picker for
 * the slot named by `kind`, and `weights` is `useVideoGenWeightAssets()`.
 */
export default function VideoGenSourceInputsPanel({
  lane, model, sampler, frames, keyframes, extend, audio, ic, references,
  fal, runway, higgsfield, google, vivix, visibleHistory, rendersOffMachine, onBrowse, weights,
}) {
  const { mode, isGrok, isRunway, isFal, isGemini, isHiggsfield, isGoogle, isVivix } = lane;
  const { currentModel, visibleModels } = model;
  const { numFrames, fps, width, height, i2vReferenceMode, referenceModeSupported } = sampler;
  const {
    sourceImageFile, sourceImageUpload, sourceUploadUrl, unavailableSourceImageName,
    uploadSourceImage, clearSourceImage,
    lastImageFile, lastImageUpload, lastUploadUrl, uploadLastImage, clearLastImage, lastFrameIsAdvisory,
  } = frames;
  const { keyframesSupported, keyframesActive } = keyframes;
  const { audioFile, setAudioFile, setAudioDurationSec, a2vDurationError } = audio;
  const {
    referenceImageFiles, addReferenceImage, addReferenceImageFiles, updateReferenceImage, removeReferenceImage,
    referenceVideoIds, maxReferenceVideos, addReferenceVideo, pickReferenceVideo, removeReferenceVideo,
    referenceAudioFiles, maxReferenceAudios, addReferenceAudio, removeReferenceAudio,
  } = references;
  const { falModel } = fal;
  const { runwayModel, runwaySpecial, runwayPerformance, runwayInputs } = runway;
  const { higgsfieldModel } = higgsfield;
  const { googleModel } = google;
  const { vivixModel, vivixAvatar } = vivix || {};
  const { icWeightStatus, modelDownload } = weights;
  const browseReference = (index) => onBrowse('reference', index);

  // One flag per reference panel below. With none shown, the picked pictures are
  // not part of the request, and the kept-but-not-sent line takes the panel's place.
  const ltx25References = !rendersOffMachine && mode === 'image' && currentModel?.runtime === 'ltx25';
  const localReferences = !rendersOffMachine && Number(currentModel?.maxReferenceImages) > 1;
  const geminiReferences = isGemini && mode === 'image';
  const grokReferences = isGrok && mode === 'image';
  const runwayReferences = isRunway && mode === 'image' && Boolean(runwayModel?.referenceImages);
  const falReferences = isFal && Boolean(falModel?.referenceImages);
  const higgsfieldReferences = isHiggsfield && mode === 'text' && higgsfieldModel.maxReferenceImages > 0;
  const vivixReferences = isVivix && !vivixAvatar && vivixModel.maxReferenceImages > 0;
  const googleReferences = isGoogle && mode === 'text' && googleModel.maxReferenceImages > 0;
  const takesReferences = [
    ltx25References, localReferences, geminiReferences, grokReferences, runwayReferences,
    falReferences, higgsfieldReferences, vivixReferences, googleReferences,
  ].some(Boolean);
  const keptCount = takesReferences ? 0 : referenceImageFiles.filter(Boolean).length;
  const referenceModelName = (isRunway && runwayModel?.label)
    || (isFal && falModel?.label)
    || (isHiggsfield && higgsfieldModel.label)
    || (isGoogle && googleModel.label)
    || (isVivix && vivixModel.label)
    || (isGrok && 'Grok')
    || (isGemini && 'Gemini')
    || (lane.isReactor && 'reactor.inc')
    || currentModel?.name
    || 'This model';
  // These take references in the other of Text and Image mode.
  const takesInOtherMode = isGrok || isGemini || currentModel?.runtime === 'ltx25'
    || (isRunway && Boolean(runwayModel?.referenceImages))
    || (isHiggsfield && higgsfieldModel.maxReferenceImages > 0)
    || (isGoogle && googleModel.maxReferenceImages > 0);
  const removeAllReferences = () => {
    for (let i = referenceImageFiles.length - 1; i >= 0; i -= 1) removeReferenceImage(i);
  };

  return (
    <>
      {mode === 'fflf' && keyframesSupported && (
        <KeyframePanel
          keyframesMode={keyframes.keyframesMode}
          keyframesActive={keyframesActive}
          keyframes={keyframes.keyframes}
          numFrames={numFrames}
          keyframesError={keyframes.keyframesError}
          onToggleMode={keyframes.toggleKeyframesMode}
          onAddKeyframe={keyframes.addKeyframe}
          onBrowseKeyframe={(index) => onBrowse('keyframe', index)}
          onUpdateKeyframe={keyframes.updateKeyframe}
          onRemoveKeyframe={keyframes.removeKeyframe}
        />
      )}

      {(mode === 'image' || mode === 'ic-ingredients-25' || (runwaySpecial && !runwayInputs.characterVideo) || (mode === 'fflf' && !keyframesActive)) && (
        <div className={`grid gap-2 ${mode === 'fflf' ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}>
          <FramePanel
            label={runwayPerformance ? 'Character image' : runwaySpecial ? 'Guidance image (optional)' : mode === 'ic-ingredients-25' ? 'Opening frame (optional)' : mode === 'fflf' ? 'First frame' : 'Source image'}
            file={sourceImageFile}
            upload={sourceImageUpload}
            uploadUrl={sourceUploadUrl}
            onBrowseGallery={() => onBrowse('source')}
            onUpload={uploadSourceImage}
            onClear={clearSourceImage}
            alt="Source"
            advisoryNote={mode === 'image' && i2vReferenceMode === 'inspire' ? {
              text: 'Inspire — frame one is generated from this, not copied.',
              title: 'Inspire conditions the opening frame loosely, so the clip carries this image’s subject and style without reproducing its exact pixels. Switch Reference mode to Anchor under Advanced to make it frame one.',
            } : null}
            hint={mode === 'image' && currentModel && !referenceModeSupported ? {
              text: 'This model anchors the reference — it becomes frame one exactly.',
              title: 'Only LTX-2.5 carries a per-image conditioning strength, which is what a loose (Inspire) reference needs. Every other runtime pins the supplied image as frame one.',
            } : null}
          />
          {mode === 'ic-ingredients-25' && unavailableSourceImageName && (
            <p role="status" className="text-xs text-port-warning">
              The in-flight opening frame ({unavailableSourceImageName}) cannot be restored. Pick it again, or{' '}
              <button type="button" className="underline" onClick={clearSourceImage}>continue without it</button>.
            </p>
          )}
          {mode === 'fflf' && (
            <FramePanel
              label="Last frame"
              file={lastImageFile}
              upload={lastImageUpload}
              uploadUrl={lastUploadUrl}
              onBrowseGallery={() => onBrowse('last')}
              onUpload={uploadLastImage}
              onClear={clearLastImage}
              alt="End frame"
              advisoryNote={lastFrameIsAdvisory ? {
                text: 'Experimental — last frame is advisory.',
                title: `FFLF backend support is experimental — the ${currentModel?.runtime || 'selected'} runtime conditions on the start frame only and treats the last frame as advisory.`,
              } : null}
              hint={{
                text: 'Tip: use keyframes that share scene geometry — same camera, same subject. The model interpolates between them; unrelated images produce a visual cut.',
                title: 'FFLF works best when the two frames depict the same scene with continuous geometry. Both runtimes (notapalindrome and dgrauet) benefit from this.',
              }}
            />
          )}
        </div>
      )}

      {mode === 'a2v' && (
        <div className="grid gap-3 lg:grid-cols-2">
          <FramePanel
            label={currentModel?.requiresSourceImageForA2v ? 'Reference image (required)' : 'Reference image (optional)'}
            file={sourceImageFile}
            upload={sourceImageUpload}
            uploadUrl={sourceUploadUrl}
            onBrowseGallery={() => onBrowse('source')}
            onUpload={uploadSourceImage}
            onClear={clearSourceImage}
            alt="Audio-to-video reference"
            hint={{
              text: 'This image establishes the subject, composition, and opening geometry.',
              title: currentModel?.arbitraryLengthAudio === true
                ? 'MiniMax H3 Ref2VA combines the image with each audio window. PortOS carries the prior window\'s last frame forward to keep long renders continuous.'
                : 'LTX-2.5 conditions frame one on this image while the uploaded audio drives motion and synchronization.',
            }}
          />
          <AudioPanel
            audioFile={audioFile}
            numFrames={numFrames}
            fps={fps}
            hasCompatibleModel={visibleModels.length > 0}
            audioDurationDriven={currentModel?.audioDurationDriven === true}
            arbitraryLengthAudio={currentModel?.arbitraryLengthAudio === true}
            maxReferenceAudioSeconds={currentModel?.maxReferenceAudioSeconds}
            maxDurationSeconds={currentModel?.audioDurationDriven === true
              && currentModel?.arbitraryLengthAudio !== true
              && Number(currentModel?.maxNumFrames) > 0
              ? Number(currentModel.maxNumFrames) / Number(fps)
              : null}
            durationError={a2vDurationError}
            onDurationChange={setAudioDurationSec}
            onPick={setAudioFile}
            onClear={() => setAudioFile(null)}
          />
        </div>
      )}

      {mode === 'extend' && (
        <ExtendPanel
          extendFromVideoId={extend.extendFromVideoId}
          extendingFrame={extend.extendingFrame}
          sourceImageFile={sourceImageFile}
          visibleHistory={visibleHistory}
          onPick={extend.handleExtendPick}
        />
      )}

      {ltx25References && (() => {
        const ltx25Spec = IC_LORA_MODES['ingredients-25'];
        const hasRefs = referenceImageFiles.some(Boolean);
        const frameIssue = hasRefs ? icLoraFrameIssue(ltx25Spec, numFrames) : null;
        const resolutionIssue = hasRefs ? icResolutionIssue(ltx25Spec, width, height) : null;
        return (
          <div className="space-y-1">
            <ReferenceImagesPanel
              maxImages={ltx25Spec.maxReferences + 1}
              files={referenceImageFiles}
              onAdd={addReferenceImage}
              onBrowse={browseReference}
              onUpload={updateReferenceImage}
              onUploadFiles={addReferenceImageFiles}
              onRemove={removeReferenceImage}
            />
            <p className="text-xs text-port-text-muted">
              Optional. Uses the LTX 2.5 Ingredients adapter to extract characters, props, or visual elements from supporting images alongside your starting frame (121+ frames, single clip).
            </p>
            {frameIssue && (
              <p role="status" className="text-xs text-port-warning">{frameIssue}</p>
            )}
            {resolutionIssue && (
              <p role="status" className="text-xs text-port-warning">{resolutionIssue}</p>
            )}
            {hasRefs && weights?.ltx25ReferenceStatus && !weights.ltx25ReferenceStatus.cached && (
              <p role="status" className="text-xs text-port-warning">
                Download the LTX 2.5 Ingredients adapter below the Model picker before generating with supporting images.
              </p>
            )}
          </div>
        );
      })()}

      {localReferences && (
        <ReferenceImagesPanel
          maxImages={Number(currentModel.maxReferenceImages)}
          files={referenceImageFiles}
          onAdd={addReferenceImage}
          onBrowse={browseReference}
          onUpload={updateReferenceImage}
          onUploadFiles={addReferenceImageFiles}
          onRemove={removeReferenceImage}
          maxVideos={maxReferenceVideos}
          videoIds={referenceVideoIds}
          history={visibleHistory}
          onAddVideo={addReferenceVideo}
          onPickVideo={pickReferenceVideo}
          onRemoveVideo={removeReferenceVideo}
          maxAudios={maxReferenceAudios}
          audioFiles={referenceAudioFiles}
          onAddAudio={addReferenceAudio}
          onRemoveAudio={removeReferenceAudio}
        />
      )}

      {geminiReferences && (
        <div className="space-y-1">
          <ReferenceImagesPanel
            maxImages={GEMINI_WEB_CLIP_REFERENCE_LIMIT + 1}
            files={referenceImageFiles}
            onAdd={addReferenceImage}
            onBrowse={browseReference}
            onUpload={updateReferenceImage}
            onUploadFiles={addReferenceImageFiles}
            onRemove={removeReferenceImage}
          />
          <p className="text-xs text-port-text-muted">
            Optional. Supporting images (e.g. characters, outfits, or props to incorporate) are attached after your start frame in order. Mention what to pull from each image in your prompt.
          </p>
        </div>
      )}

      {grokReferences && (
        <div className="space-y-1">
          <ReferenceImagesPanel
            maxImages={GROK_CLIP_REFERENCE_LIMIT + 1}
            files={referenceImageFiles}
            onAdd={addReferenceImage}
            onBrowse={browseReference}
            onUpload={updateReferenceImage}
            onUploadFiles={addReferenceImageFiles}
            onRemove={removeReferenceImage}
          />
          <p className="text-xs text-port-text-muted">
            Optional. Grok pins your start frame as frame one and passes these supporting images via reference-to-video to incorporate their characters or visual elements.
          </p>
        </div>
      )}

      {runwayReferences && (
        <div className="space-y-1">
          <ReferenceImagesPanel
            maxImages={runwayModel.referenceImages.max}
            files={referenceImageFiles}
            onAdd={addReferenceImage}
            onBrowse={browseReference}
            onUpload={updateReferenceImage}
            onUploadFiles={addReferenceImageFiles}
            onRemove={removeReferenceImage}
          />
          <p className="text-xs text-port-text-muted">
            {runwayModel.referenceImages.keepsFrames
              ? 'Your start and end frames stay pinned, and these count toward the limit.'
              : 'With references, the start frame guides the clip instead of pinning its opening, and an end frame cannot be used.'}
          </p>
        </div>
      )}

      {falReferences && (
        <div className="space-y-1">
          <ReferenceImagesPanel
            maxImages={falModel.referenceImages.max}
            withInputImage={mode === 'image' && !falModel.image}
            files={referenceImageFiles}
            onAdd={addReferenceImage}
            onBrowse={browseReference}
            onUpload={updateReferenceImage}
            onUploadFiles={addReferenceImageFiles}
            onRemove={removeReferenceImage}
          />
          <p className="text-xs text-port-text-muted">
            Optional. {falModel.label} reads these in order
            {falModel.referenceImages.promptName ? ` as ${falModel.referenceImages.promptName.replace(/1$/, '1, 2, …')}` : ''}.
            {mode === 'image' && !falModel.image ? ' Your start frame is the first image.' : ''}
          </p>
        </div>
      )}

      {higgsfieldReferences && (
        <div className="space-y-1">
          <ReferenceImagesPanel
            maxImages={higgsfieldModel.maxReferenceImages}
            withInputImage={false}
            files={referenceImageFiles}
            onAdd={addReferenceImage}
            onBrowse={browseReference}
            onUpload={updateReferenceImage}
            onUploadFiles={addReferenceImageFiles}
            onRemove={removeReferenceImage}
          />
          <p className="text-xs text-port-text-muted">
            Optional. With references, {higgsfieldModel.label} renders from them instead of from text alone. Switch to Image mode to pin a start frame instead.
          </p>
        </div>
      )}

      {isVivix && vivixAvatar && mode === 'image' && (
        <AudioPanel
          audioFile={audioFile}
          numFrames={numFrames}
          fps={fps}
          hasCompatibleModel
          label="Audio (the avatar speaks or sings it)"
          note={`${vivixModel.minAudioSec}–${vivixModel.maxAudioSec} s of speech or vocals. The clip runs as long as the audio and bills A credits per second.`}
          onDurationChange={setAudioDurationSec}
          onPick={setAudioFile}
          onClear={() => setAudioFile(null)}
        />
      )}
      {isVivix && vivixAvatar && mode === 'text' && (
        <p className="text-xs text-port-warning">Vivix A1 animates a start frame: switch to Image mode and add a face plus an audio clip.</p>
      )}

      {vivixReferences && (
        <div className="space-y-1">
          <ReferenceImagesPanel
            maxImages={vivixModel.maxReferenceImages - (mode === 'image' ? 1 : 0)}
            withInputImage={false}
            files={referenceImageFiles}
            onAdd={addReferenceImage}
            onBrowse={browseReference}
            onUpload={updateReferenceImage}
            onUploadFiles={addReferenceImageFiles}
            onRemove={removeReferenceImage}
          />
          <p className="text-xs text-port-text-muted">
            Optional. {vivixModel.label} keeps the subjects of these images.{mode === 'image' ? ' Your start frame goes first.' : ''} Image references add a small per-request fee.
          </p>
        </div>
      )}

      {googleReferences && (
        <div className="space-y-1">
          <ReferenceImagesPanel
            maxImages={googleModel.maxReferenceImages}
            withInputImage={false}
            files={referenceImageFiles}
            onAdd={addReferenceImage}
            onBrowse={browseReference}
            onUpload={updateReferenceImage}
            onUploadFiles={addReferenceImageFiles}
            onRemove={removeReferenceImage}
          />
          <p className="text-xs text-port-text-muted">
            Optional. With references, {googleModel.label} renders an 8-second clip that keeps their subjects. Switch to Image mode to pin a start frame instead.
          </p>
        </div>
      )}

      {keptCount > 0 && (
        <div className="flex flex-wrap items-center gap-2 border border-port-border rounded p-3">
          <p role="status" className="flex-1 min-w-[200px] text-xs text-port-warning">
            {keptCount} reference picture{keptCount === 1 ? ' is' : 's are'} kept but not sent. {referenceModelName} takes none{takesInOtherMode ? ' in this mode' : ''}.
          </p>
          <button type="button" className="port-btn port-btn-secondary" onClick={removeAllReferences}>Remove them</button>
        </div>
      )}

      {ic.icModeActive && (
        <IcLoraPanel
          spec={ic.icSpec}
          referenceFile={ic.icReferenceFile}
          referenceVideoId={ic.icReferenceVideoId}
          inFlightReferenceNames={ic.icReferenceNames}
          visibleHistory={visibleHistory}
          referenceImageFiles={ic.icReferenceImageFiles}
          onAddReferenceImage={ic.addIcReferenceImage}
          onBrowseReferenceImage={(index) => onBrowse('icReference', index)}
          onRemoveReferenceImage={ic.removeIcReferenceImage}
          icStrength={ic.icStrength}
          icSkipStage2={ic.icSkipStage2}
          width={width}
          height={height}
          weightStatus={icWeightStatus}
          hasCompatibleModel={visibleModels.length > 0}
          onPickFile={ic.pickIcReferenceFile}
          onClearFile={() => ic.pickIcReferenceFile(null)}
          onPickHistory={ic.pickIcReferenceVideoId}
          onStrengthChange={ic.setIcStrength}
          onSkipStage2Change={ic.setIcSkipStage2}
          onDownloadWeight={() => modelDownload.start(ic.icSpec.mode)}
          onCancelWeightDownload={modelDownload.cancel}
        />
      )}
    </>
  );
}
