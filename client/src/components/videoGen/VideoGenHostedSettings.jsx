import { FormField } from '../ui/FormField';
import ResolutionField from '../media/ResolutionField';
import FalVideoSettings from './FalVideoSettings';
import GoogleVideoSettings from './GoogleVideoSettings';
import HiggsfieldVideoSettings from './HiggsfieldVideoSettings';
import VivixVideoSettings from './VivixVideoSettings';
import ReactorPanel from './ReactorPanel';
import RunwayVideoSettings from './RunwayVideoSettings';
import { GEMINI_OMNI_WEB_MODEL } from '../../../../server/lib/geminiWebVideo.js';
import { GROK_VIDEO_LENGTHS, planGrokClipDurations } from '../../lib/grokVideoClip.js';
import { VIDEO_RESOLUTIONS } from '../../lib/videoGenResolutions';
import { VIDEO_EDGE_BOUNDS } from '../../lib/videoGenParams.js';

/**
 * Render settings for a hosted lane (Grok, fal.ai, Gemini, Higgsfield, Google
 * Veo, Vivix, Runway, reactor.inc). The provider owns the model, sampler and encoder,
 * so only its own length/size/model fields show. Each provider prop is its
 * `useVideoGenForm()` group; `sampler` supplies the shared W×H.
 */
export default function VideoGenHostedSettings({
  lane, sampler, grok, fal, runway, higgsfield, google, vivix, reactor, runwayCatalog, reactorContinuableClips,
}) {
  const { mode, isGrok, isFal, isGemini, isHiggsfield, isGoogle, isVivix, isRunway, isReactor } = lane;
  const { width, height, handleResolutionChange } = sampler;
  if (isGrok) {
    return (
      <div className="grid grid-cols-2 gap-3">
        <FormField label="Length" labelClassName="block text-xs font-medium text-gray-400 mb-1">
          <select
            value={grok.grokDuration}
            onChange={(e) => grok.setGrokDuration(Number(e.target.value))}
            className="w-full bg-port-bg border border-port-border rounded-lg px-2 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent disabled:opacity-50"
          >
            {GROK_VIDEO_LENGTHS.map((d) => {
              const clips = planGrokClipDurations(d).length;
              return <option key={d} value={d}>{d} seconds{clips > 1 ? ` · ${clips} clips` : ''}</option>;
            })}
          </select>
        </FormField>
        <ResolutionField
          presets={VIDEO_RESOLUTIONS}
          width={width}
          height={height}
          onChange={handleResolutionChange}
          {...VIDEO_EDGE_BOUNDS}
          snapOnBlur
          note="Grok maps the size to its closest supported aspect ratio — exact pixel dimensions are chosen by the model."
        />
        <p className="col-span-2 text-[11px] text-gray-500 leading-snug">
          Grok generates a base image first (or animates your source image in Image mode), then renders motion with its
          <code className="text-gray-400"> image_to_video </code> tool. Past 15 seconds, each clip starts from the previous clip's last frame and the clips are joined into one video. Model, frames, and seed are chosen by Grok; renders count against your Grok plan.
        </p>
      </div>
    );
  }
  if (isFal) {
    return <FalVideoSettings mode={mode} clip={fal.falClip} setClip={fal.setFalClip} width={width} height={height} />;
  }
  if (isGemini) {
    return (
      <div className="space-y-3">
        <ResolutionField
          presets={VIDEO_RESOLUTIONS}
          width={width}
          height={height}
          onChange={handleResolutionChange}
          {...VIDEO_EDGE_BOUNDS}
          snapOnBlur
          note="Only picks Landscape or Portrait. Gemini chooses the exact size."
        />
        <p className="text-[11px] text-gray-500 leading-snug">
          PortOS opens the Gemini web app in the PortOS Browser, attaches your start frame, sends the prompt and downloads the clip.
          Gemini sets the length (about {GEMINI_OMNI_WEB_MODEL.clipSeconds} seconds), and renders count against the Google account signed in there.
        </p>
      </div>
    );
  }
  if (isHiggsfield) {
    return (
      <HiggsfieldVideoSettings
        higgsfieldModel={higgsfield.higgsfieldModel}
        clip={higgsfield.higgsfieldClip}
        setClip={higgsfield.setHiggsfieldClip}
        width={width}
        height={height}
        handleResolutionChange={handleResolutionChange}
      />
    );
  }
  if (isVivix) {
    return (
      <VivixVideoSettings
        vivixModel={vivix.vivixModel}
        vivixAvatar={vivix.vivixAvatar}
        clip={vivix.vivixClip}
        setClip={vivix.setVivixClip}
        width={width}
        height={height}
        handleResolutionChange={handleResolutionChange}
      />
    );
  }
  if (isGoogle) {
    return (
      <GoogleVideoSettings
        googleModel={google.googleModel}
        clip={google.googleClip}
        setClip={google.setGoogleClip}
        width={width}
        height={height}
        handleResolutionChange={handleResolutionChange}
      />
    );
  }
  if (isRunway) {
    return (
      <RunwayVideoSettings
        mode={mode}
        runwayCatalog={runwayCatalog}
        runwayModel={runway.runwayModel}
        runwaySpecial={runway.runwaySpecial}
        runwayInputs={runway.runwayInputs}
        setRunwayInputs={runway.setRunwayInputs}
        clip={runway.runwayClip}
        setClip={runway.setRunwayClip}
        width={width}
        height={height}
        handleResolutionChange={handleResolutionChange}
      />
    );
  }
  if (isReactor) {
    return (
      <ReactorPanel
        clipId={reactor.reactorClipId}
        onClipIdChange={reactor.setReactorClipId}
        continuableClips={reactorContinuableClips}
        imageModeActive={mode === 'image'}
        seconds={reactor.reactorSeconds}
        onSecondsChange={reactor.setReactorSeconds}
        seed={reactor.reactorSeed}
        onSeedChange={reactor.setReactorSeed}
        aspect={reactor.reactorAspect}
        onAspectChange={reactor.setReactorAspect}
      />
    );
  }
  return null;
}
