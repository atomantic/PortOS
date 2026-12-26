import LtxVideoDecoderSelect from './LtxVideoDecoderSelect.jsx';
import { supportsLtxDiffusionDecoder } from '../../../../server/lib/ltxVideoDecoder.js';
import A2vLoraStageControls from './A2vLoraStageControls';
import AdvancedParamsPanel from './AdvancedParamsPanel';
import VideoTimingChainingFields from './VideoTimingChainingFields';
import { useId } from 'react';
import ModelDisclosure from './ModelDisclosure';
import VideoGenHostedSettings from './VideoGenHostedSettings';
import VideoGenLocalModelSettings from './VideoGenLocalModelSettings';
import MusicVideoFilingSelect from '../media/MusicVideoFilingSelect';
import FilmShotFilingChip from '../media/FilmShotFilingChip';
import MusicVideoShotFilingChip from '../media/MusicVideoShotFilingChip';
import RemoteMediaTargetPicker from '../federatedMedia/RemoteMediaTargetPicker';
import { isDefaultA2vLoraStages } from '../../lib/videoLoraStages';

/**
 * The "Render settings" column of the VideoGen form: render target, the hosted
 * lane's or local model's settings, provenance disclosure and basic timing.
 * `form` groups come in by name; `weights` is `useVideoGenWeightAssets()`.
 */
export default function VideoGenRenderSettingsPanel({
  lane, providers, model, sampler, promptFields,
  weights, catalog, loraLibrary, remoteTarget, remoteUnsupportedInputs,
  rendersOffMachine, backendDisclosures, systemMemoryGb, runwayCatalog, reactorContinuableClips,
  generating, onOpenSettings,
}) {
  const { mode, hostedLane, backend } = lane;
  const { currentModel, selectedLoras, a2vLoraStageStrengths, setA2vLoraStageStrengths } = model;
  const timingId = useId();

  return (
    <section aria-label="Render settings" className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-bg/30 p-3 @3xl/video-form:col-start-2 @3xl/video-form:row-start-1 @3xl/video-form:row-span-2">
      <h2 className="text-sm font-semibold text-port-text">Render settings</h2>
      {!rendersOffMachine && (
        <RemoteMediaTargetPicker
          target={remoteTarget}
          kind="video"
          localBlockedReason={remoteUnsupportedInputs}
        />
      )}

      {(hostedLane || remoteTarget.isRemote) && !isDefaultA2vLoraStages(a2vLoraStageStrengths) && (
        <A2vLoraStageControls value={a2vLoraStageStrengths} onChange={setA2vLoraStageStrengths}
          supported={false} disabled={generating} loras={selectedLoras} />
      )}

      {hostedLane ? (
        <VideoGenHostedSettings
          lane={lane}
          sampler={sampler}
          {...providers}
          runwayCatalog={runwayCatalog}
          reactorContinuableClips={reactorContinuableClips}
        />
      ) : (
        <VideoGenLocalModelSettings
          mode={mode}
          isGrok={lane.isGrok}
          model={model}
          sampler={sampler}
          promptFields={promptFields}
          weights={weights}
          catalog={catalog}
          loraLibrary={loraLibrary}
          isRemote={remoteTarget.isRemote}
          generating={generating}
          onOpenSettings={onOpenSettings}
        />
      )}

      {!rendersOffMachine && (
        <div className="grid min-w-0 gap-3 grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <VideoTimingChainingFields
            section="basic" mode={mode} currentModel={currentModel}
            fieldId={(id) => `${timingId}-${id}`}
            inputCls="w-full min-w-0 bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-port-text focus:outline-none focus:border-port-accent"
            numFrames={sampler.numFrames} onNumFramesChange={sampler.setNumFrames}
            shotHandoff={sampler.shotHandoff}
            fps={sampler.fps} onFpsChange={sampler.setFps}
          />
        </div>
      )}
      {!rendersOffMachine && supportsLtxDiffusionDecoder(currentModel, mode, { chaining: sampler.chainingActive }) && (
        <LtxVideoDecoderSelect id="media-video-decoder" value={model.ltxVideoDecoder}
          onChange={model.setLtxVideoDecoder} disabled={generating} expanded />
      )}

      {/* Provenance / licensing / policy scope for the selected backend +
          model (#3674). Licenses are informational links — they never
          block download or generate. */}
      <ModelDisclosure
        backend={backend}
        backendDisclosures={backendDisclosures}
        model={rendersOffMachine ? null : currentModel}
        systemMemoryGb={systemMemoryGb}
      />

    </section>
  );
}

export function VideoGenAdvancedRenderSettings({
  lane, model, sampler, keyframesActive, weights, rendersOffMachine, generating, displaySleep,
}) {
  const { mode } = lane;
  const { currentModel } = model;
  const { modelDownload, speedProfileAssetId, speedProfileStatus } = weights;
  const { canSleepDisplay, displaySleepEnabled, setDisplaySleepOverride } = displaySleep;
  return (
    <section aria-label="Advanced render settings" className="min-w-0 space-y-3">
      {!rendersOffMachine && (
        <AdvancedParamsPanel
          mode={mode} currentModel={currentModel} timingSection="advanced"
          timing={{
            numFrames: sampler.numFrames, onNumFramesChange: sampler.setNumFrames, shotHandoff: sampler.shotHandoff,
            chunks: sampler.chunks, onChunksChange: sampler.setChunks, keyframesActive,
            chunkPrompts: sampler.chunkPrompts, onChunkPromptChange: sampler.setChunkPromptAt, chainingActive: sampler.chainingActive,
            contextFrames: sampler.contextFrames, onContextFramesChange: sampler.setContextFrames,
            fps: sampler.fps, onFpsChange: sampler.setFps,
            batchSize: sampler.batchSize, onBatchSizeChange: sampler.setBatchSize,
            seed: sampler.seed, onSeedChange: sampler.setSeed, onRandomSeed: sampler.handleRandomSeed,
          }}
          samplerMemory={{
            steps: sampler.steps, onStepsChange: sampler.setSteps,
            guidanceScale: sampler.guidanceScale, onGuidanceScaleChange: sampler.setGuidanceScale,
            speedProfileId: model.speedProfileId, onSpeedProfileChange: model.setSpeedProfileId,
            width: sampler.width, height: sampler.height,
            speedProfileStatus,
            onSpeedProfileDownload: () => modelDownload.start(speedProfileAssetId, { force: true }),
            onCancelSpeedProfileDownload: modelDownload.cancel,
            speedProfileDownloadError: modelDownload.lastError?.modelId === speedProfileAssetId ? modelDownload.lastError.message : null,
            streamingMode: model.streamingMode, onStreamingModeChange: model.setStreamingMode,
          }}
          conditioningAudio={{
            imageStrength: sampler.imageStrength, onImageStrengthChange: sampler.setImageStrength,
            i2vReferenceMode: sampler.i2vReferenceMode, onI2vReferenceModeChange: sampler.setI2vReferenceMode,
            effectiveImageStrength: sampler.effectiveImageStrength,
            tiling: sampler.tiling, onTilingChange: sampler.setTiling,
            disableAudio: sampler.disableAudio, onDisableAudioChange: sampler.setDisableAudio,
            noMusic: sampler.noMusic, onNoMusicChange: sampler.setNoMusic,
          }}
        />
      )}

      {/* Visible per-render control rather than a settings-only default (off by
          default — see ImageGenTab's videoGenDisplaySleep) — a GPU-watchdog
          crash on this model is rare enough that most renders shouldn't pay for
          the mitigation, but the option needs to be one click away right here. */}
      <MusicVideoFilingSelect id="video-gen-music-video" disabled={generating} />
      <MusicVideoShotFilingChip disabled={generating} />
      <FilmShotFilingChip disabled={generating} />

      {canSleepDisplay && (
        <label htmlFor="video-gen-display-sleep" className="flex items-start gap-2 text-xs text-port-text-muted cursor-pointer">
          <input
            id="video-gen-display-sleep"
            type="checkbox"
            checked={displaySleepEnabled}
            onChange={(e) => setDisplaySleepOverride(e.target.checked)}
            disabled={generating}
            className="mt-0.5 accent-port-accent"
          />
          <span>
            Sleep display during this render
            <span className="block text-[11px] text-port-text-muted">
              Reduces WindowServer GPU contention on affected Apple silicon. Change the install-wide
              default in Media Gen Settings (gear icon or ⌘K "Media Gen Settings").
            </span>
          </span>
        </label>
      )}

    </section>
  );
}
