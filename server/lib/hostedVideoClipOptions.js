/** Reads clip lengths, output sizes and audio switches from the hosted video catalogs. */

import { FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_DEFAULT_TEXT_VIDEO_MODEL, falFoldedPrompt, getFalVideoModel, falVideoResolutions } from './falVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, getRunwayVideoModel, runwayFoldedPrompt, runwayVideoResolutions } from './runwayVideoModels.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL, getHiggsfieldVideoModel, higgsfieldVideoPromptText } from './higgsfieldVideoModels.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel } from './googleVideoModels.js';
import { VIVIX_DEFAULT_VIDEO_MODEL, getVivixVideoModel } from './video/vivixVideoModels.js';
import { coverOrLongest, durationLengths, matchResolution } from './hostedVideoClipRules.js';
import { normalizeRenderPinValue } from './renderTargets.js';
import { GROK_VIDEO_DURATIONS } from './grokVideoClip.js';
import { REACTOR_CLIP_LENGTHS } from './reactorVideoClip.js';
import { GEMINI_OMNI_WEB_MODEL } from './geminiWebVideo.js';

function clipOptions(model, rule, resolutions, defaultResolution = null, hasAudioSwitch = false) {
  const lengths = durationLengths(rule);
  const defaultSec = rule?.defaultSec ?? null;
  return {
    model, promptMaxChars: model.promptMaxChars ?? model.promptMax ?? null, lengths, defaultSec, resolutions, defaultResolution, hasAudioSwitch,
    coerceSeconds: (seconds) => coverOrLongest(rule, seconds),
    resolveResolution: (requested) => matchResolution(resolutions, defaultResolution, requested),
  };
}

/** Null for an uncatalogued model. Runway's text endpoint has its own size rules. */
export function hostedVideoClipOptions(backend, modelId, { mode } = {}) {
  switch (backend) {
    case 'fal': {
      const model = getFalVideoModel(modelId);
      return model && clipOptions(model, model.duration, falVideoResolutions(model), model.resolution?.default, Boolean(model.audio));
    }
    case 'runway': {
      const model = getRunwayVideoModel(modelId);
      if (!model) return null;
      // Runway's request builder always disables audio, even when the provider supports it.
      const size = mode === 'text' && model.textToVideo ? model.textToVideo.size : model.size;
      return clipOptions(model, model.duration, runwayVideoResolutions({ size }), size?.default);
    }
    case 'higgsfield': {
      const model = getHiggsfieldVideoModel(modelId);
      return model && clipOptions(model, model.duration, [...(model.resolutions ?? [])], model.defaultResolution, Boolean(model.audio));
    }
    case 'google': {
      const model = getGoogleVideoModel(modelId);
      return model && clipOptions(model, { kind: 'enum', values: model.lengths, defaultSec: model.defaultSec }, [...model.resolutions], model.defaultResolution, true);
    }
    case 'vivix': {
      const model = getVivixVideoModel(modelId);
      return model && clipOptions(model, model.duration, [...model.resolutions], model.defaultResolution);
    }
    default:
      return null;
  }
}

/** The clip options of a render pin's model, or of the model its provider's worker uses when the pin names none. */
export function videoShotClipOptions(pin, hasImage = false) {
  const { mode, modelId } = pin ?? {};
  const defaults = {
    fal: hasImage ? FAL_DEFAULT_IMAGE_VIDEO_MODEL : FAL_DEFAULT_TEXT_VIDEO_MODEL,
    runway: RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL,
    higgsfield: HIGGSFIELD_DEFAULT_VIDEO_MODEL,
    google: GOOGLE_DEFAULT_VIDEO_MODEL,
    vivix: VIVIX_DEFAULT_VIDEO_MODEL,
  };
  return hostedVideoClipOptions(mode, normalizeRenderPinValue(modelId) || defaults[mode]);
}

const PROMPT_TEXT = {
  fal: (model, prompt, avoid) => falFoldedPrompt(model, prompt.trim(), avoid.trim()),
  runway: (model, prompt, avoid) => runwayFoldedPrompt(model, prompt.trim(), avoid.trim()),
  higgsfield: (_model, prompt, avoid) => higgsfieldVideoPromptText(prompt, avoid),
};

/**
 * The prompt of a hosted render that is longer than its model takes, as `{ length, max, label }`, or null when
 * it fits or the catalog names no limit. Counts what the request builder sends, "Avoid:" clause included.
 */
export function hostedPromptOverLimit({ mode, modelId, prompt, negativePrompt, sourceImagePath }) {
  const { model, promptMaxChars: max } = videoShotClipOptions({ mode, modelId }, Boolean(sourceImagePath)) ?? {};
  const text = (value) => (typeof value === 'string' ? value : '');
  if (!max || model.prompt === 'none') return null;
  const { length } = PROMPT_TEXT[mode](model, text(prompt), text(negativePrompt));
  return length > max ? { length, max, label: model.label } : null;
}

/** The lengths of one clip a hosted backend makes, shortest first. Empty when its catalog names none. */
export function hostedClipLengths(pin, hasImage = false) {
  const fixed = { grok: GROK_VIDEO_DURATIONS, reactor: REACTOR_CLIP_LENGTHS, gemini: [GEMINI_OMNI_WEB_MODEL.clipSeconds] };
  return fixed[pin.mode] ?? videoShotClipOptions(pin, hasImage)?.lengths ?? [];
}
