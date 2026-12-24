/**
 * VideoGen render-lane state: the Local/hosted backend switch, each hosted provider's fields, and their per-model resets.
 *
 * Use when: Internal slice composed by `useVideoGenForm`. Each hosted provider (Grok, fal.ai,
 * reactor.inc, Runway, Gemini, Higgsfield, Google Veo, Vivix) returns its own named group, so a new
 * provider adds a group here rather than more fields on the form's return.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { GROK_VIDEO_DEFAULT_DURATION } from '../../lib/grokVideoClip.js';
import { REACTOR_DEFAULT_CLIP_LENGTH } from '../../lib/reactorVideoClip.js';
import { falVideoResolutions, getFalVideoModel } from '../../lib/falVideoModels.js';
import {
  RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, getRunwayVideoModel, runwayModelTakesText, runwayVideoResolutions,
} from '../../lib/runwayVideoModels.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL, getHiggsfieldVideoModel } from '../../lib/higgsfieldVideoModels.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel } from '../../lib/googleVideoModels.js';
import { VIVIX_AVATAR_MODEL, VIVIX_DEFAULT_VIDEO_MODEL, getVivixVideoModel, isVivixAvatarModel } from '../../lib/vivixVideoModels.js';
import { RUNWAY_SPECIAL_VIDEO_MODES, getRunwaySpecialVideoModel } from '../../../../server/lib/runwaySpecialVideoModels.js';
import { HOSTED_CLIP_BACKENDS, hostedClipField } from '../../lib/hostedVideoClipFields.js';

// Hosted video lanes that only support text/image modes (plus Runway's special modes).
export const HOSTED_VIDEO_BACKENDS = new Set(['grok', 'fal', 'reactor', 'runway', 'gemini', 'higgsfield', 'google', 'vivix']);

// The queue discriminator a hosted job is restored under, and the semantic
// video mode it rendered in (only text and image-to-video exist there).
const imageOrText = (p) => (p.videoMode === 'image' ? 'image' : 'text');

// The form's unset pick for each clip option a provider takes: '' = the
// catalog default model / that model's default length and size; audio off.
const UNSET_PICK = { modelId: '', duration: '', resolution: '', generateAudio: false };
const unsetClip = (backend) => Object.fromEntries(Object.entries(UNSET_PICK)
  .filter(([option]) => hostedClipField(backend, option)));
const unsetClips = () => Object.fromEntries(HOSTED_CLIP_BACKENDS.map((backend) => [backend, unsetClip(backend)]));

// fal's free-text model id may name a silent model, so its audio switch starts
// over with the model; Higgsfield and Veo keep the user's audio choice.
const MODEL_RESETS_AUDIO = new Set(['fal']);

// A newly picked model's options: its own default length and size.
const newModelClip = (backend, current) => ({
  ...unsetClip(backend),
  ...('generateAudio' in current && !MODEL_RESETS_AUDIO.has(backend) ? { generateAudio: current.generateAudio } : {}),
});

/**
 * Each hosted provider's clip picks, `{ [backend]: { modelId, duration, … } }`.
 * Picking another model starts its length and size over (each model has its
 * own); restoring a job keeps the options it rendered with.
 */
function useHostedClips() {
  const [clips, setClips] = useState(unsetClips);
  const patchClip = useCallback((backend, patch, { restore = false } = {}) => setClips((prev) => {
    const current = prev[backend];
    const newModel = !restore && patch.modelId !== undefined && patch.modelId !== current.modelId;
    return { ...prev, [backend]: { ...(newModel ? newModelClip(backend, current) : current), ...patch } };
  }), []);
  const setters = useMemo(() => Object.fromEntries(HOSTED_CLIP_BACKENDS.map((backend) => [backend, (patch) => patchClip(backend, patch)])), [patchClip]);
  // A resumed job's options, as the form holds them; an option the job left
  // unset is the provider's default, not whatever was picked before.
  const restoreClip = (backend, p, modelId) => patchClip(backend, {
    ...unsetClip(backend),
    ...(modelId ? { modelId } : {}),
    ...(p.duration ? { duration: String(p.duration) } : {}),
    ...(p.resolution ? { resolution: p.resolution } : {}),
    ...(hostedClipField(backend, 'generateAudio') ? { generateAudio: p.generateAudio === true } : {}),
  }, { restore: true });
  return { clips, setters, restoreClip };
}

/**
 * `enabled` maps each hosted lane id to whether it is usable on this install.
 * Each lane stays gated on its own flag, so a persisted backend that is no
 * longer configured resolves to the local lane (`hostedLane === null`).
 */
export function useVideoGenBackendCaps({ enabled, mode, initialBackend = 'local' }) {
  const [backend, setBackend] = useState(initialBackend);
  const [grokDuration, setGrokDuration] = useState(GROK_VIDEO_DEFAULT_DURATION);
  const { clips, setters, restoreClip } = useHostedClips();
  const [runwayInputs, setRunwayInputs] = useState({});
  const [reactorClipId, setReactorClipId] = useState('');
  const [reactorSeconds, setReactorSeconds] = useState(REACTOR_DEFAULT_CLIP_LENGTH);
  const [reactorSeed, setReactorSeed] = useState('');
  // '' is the picker's Auto entry: submit no aspect and let the server derive
  // the fast-h3 canvas from the starting frame (text renders fall back to 16:9).
  const [reactorAspect, setReactorAspect] = useState('');

  const hostedLane = enabled[backend] ? backend : null;
  // Grok, fal.ai, reactor.inc and Runway are usability-gated on a configured
  // toggle or API key (mirrored from the server's isVideoModeUsable check):
  // only prompt/dims/source-image and a duration reach the provider. reactor
  // adds native clip-to-clip chaining via continue_from_clip_id; Runway offers
  // text mode for the models that render from a prompt alone. Gemini renders
  // in the PortOS Browser, so it has no key and no provider settings.
  const isGrok = hostedLane === 'grok';
  const isFal = hostedLane === 'fal';
  const isReactor = hostedLane === 'reactor';
  const isRunway = hostedLane === 'runway';
  const isGemini = hostedLane === 'gemini';
  const isHiggsfield = hostedLane === 'higgsfield';
  const isGoogle = hostedLane === 'google';
  const isVivix = hostedLane === 'vivix';
  const higgsfieldModel = getHiggsfieldVideoModel(clips.higgsfield.modelId) || getHiggsfieldVideoModel(HIGGSFIELD_DEFAULT_VIDEO_MODEL);
  const googleModel = getGoogleVideoModel(clips.google.modelId) || getGoogleVideoModel(GOOGLE_DEFAULT_VIDEO_MODEL);
  // The A1 avatar is a Vivix pick of its own: a start frame plus the audio it performs.
  const vivixAvatar = isVivixAvatarModel(clips.vivix.modelId);
  const vivixModel = vivixAvatar ? VIVIX_AVATAR_MODEL : getVivixVideoModel(clips.vivix.modelId) || getVivixVideoModel(VIVIX_DEFAULT_VIDEO_MODEL);
  const falModel = getFalVideoModel(clips.fal.modelId);
  const runwayModelId = clips.runway.modelId;
  const falResolutions = falVideoResolutions(falModel);
  const runwaySpecial = isRunway && RUNWAY_SPECIAL_VIDEO_MODES.includes(mode);
  const runwayPerformance = isRunway && mode === 'character-performance';
  const runwayModel = getRunwaySpecialVideoModel(runwayModelId) || getRunwayVideoModel(runwayModelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL);
  const runwaySizeModel = mode === 'text' && runwayModel?.textToVideo ? { ...runwayModel, size: runwayModel.textToVideo.size } : runwayModel;
  const runwayResolutions = runwayVideoResolutions(runwaySizeModel);

  // A model that needs a start frame cannot stay picked in Text mode: fall back to the catalog default (which renders from text).
  const runwayTextBlocked = isRunway && mode === 'text' && !runwayModelTakesText(getRunwayVideoModel(runwayModelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL));
  const setRunwayClip = setters.runway;
  useEffect(() => {
    if (runwayTextBlocked) setRunwayClip({ modelId: '' });
  }, [runwayTextBlocked, setRunwayClip]);

  // Restore a hosted job resumed via /active. Its `p.mode` is the queue
  // discriminator ('grok', 'fal', …), not a semantic video mode, so this sets
  // the backend switch and provider fields and returns the real mode to
  // restore — or null for a local job, whose `p.mode` already is one. Restoring
  // keeps the job's length and size rather than starting them over for its model.
  const applyResumedLane = (p) => {
    if (p.mode === 'grok') {
      setBackend('grok');
      if (p.duration) setGrokDuration(p.duration);
      return imageOrText(p);
    }
    if (p.mode === 'fal') {
      setBackend('fal');
      restoreClip('fal', p, p.modelId);
      return imageOrText(p);
    }
    if (p.mode === 'higgsfield') {
      setBackend('higgsfield');
      restoreClip('higgsfield', p, getHiggsfieldVideoModel(p.modelId)?.id);
      return imageOrText(p);
    }
    if (p.mode === 'google') {
      setBackend('google');
      restoreClip('google', p, getGoogleVideoModel(p.modelId)?.id);
      return imageOrText(p);
    }
    if (p.mode === 'vivix') {
      setBackend('vivix');
      restoreClip('vivix', p, isVivixAvatarModel(p.modelId) ? p.modelId : getVivixVideoModel(p.modelId)?.id);
      return imageOrText(p);
    }
    if (p.mode === 'gemini') {
      setBackend('gemini');
      return imageOrText(p);
    }
    if (p.mode === 'runway') {
      setBackend('runway');
      setRunwayInputs({ targetAspectRatio: p.targetAspectRatio, ratio: p.ratio, bodyControl: p.bodyControl, expressionIntensity: p.expressionIntensity, seed: p.seed });
      restoreClip('runway', p, p.modelId);
      return RUNWAY_SPECIAL_VIDEO_MODES.includes(p.videoMode) ? p.videoMode : p.videoMode === 'text' ? 'text' : 'image';
    }
    if (p.mode === 'reactor') {
      setBackend('reactor');
      if (p.seconds) setReactorSeconds(p.seconds);
      // What this clip did not use is cleared, so nothing picked for an earlier render stays.
      setReactorClipId(p.continueFromClipId || '');
      setReactorSeed(p.seed ?? '');
      setReactorAspect(p.aspect || '');
      return imageOrText(p);
    }
    return null;
  };

  return {
    backend, setBackend, hostedLane, applyResumedLane,
    isGrok, isFal, isReactor, isRunway, isGemini, isHiggsfield, isGoogle, isVivix,
    grok: { grokDuration, setGrokDuration },
    // Every provider's picks, for the request body (buildVideoGenPayload).
    hostedClips: clips,
    // Each hosted group carries its provider's clip picks and a setter taking a patch.
    fal: { falModel, falResolutions, falClip: clips.fal, setFalClip: setters.fal },
    runway: {
      runwayModel, runwaySizeModel, runwayResolutions, runwaySpecial, runwayPerformance,
      runwayClip: clips.runway, setRunwayClip: setters.runway,
      runwayInputs, setRunwayInputs,
    },
    higgsfield: { higgsfieldModel, higgsfieldClip: clips.higgsfield, setHiggsfieldClip: setters.higgsfield },
    google: { googleModel, googleClip: clips.google, setGoogleClip: setters.google },
    vivix: { vivixModel, vivixAvatar, vivixClip: clips.vivix, setVivixClip: setters.vivix },
    reactor: {
      reactorClipId, setReactorClipId,
      reactorSeconds, setReactorSeconds,
      reactorSeed, setReactorSeed,
      reactorAspect, setReactorAspect,
    },
  };
}

export default useVideoGenBackendCaps;
