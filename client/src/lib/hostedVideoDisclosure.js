/**
 * Always-visible hosted video render disclosure builder.
 *
 * Reuses the same resolved hosted models, clip options, and list-price helpers
 * as the per-provider settings panels so users can see the selected model,
 * duration/resolution, provider audio, and estimated cost (or explicitly
 * unknown cost / credit / plan quota wording) near Generate even when Options
 * is collapsed.
 */
import { GEMINI_OMNI_WEB_MODEL } from '../../../server/lib/geminiWebVideo.js';
import {
  FAL_DEFAULT_IMAGE_VIDEO_MODEL,
  FAL_DEFAULT_TEXT_VIDEO_MODEL,
  estimateFalVideoCostUsd,
  getFalVideoModel,
} from './falVideoModels.js';
import { formatUsd } from './formatters';
import { GOOGLE_DEFAULT_VIDEO_MODEL } from './googleVideoModels.js';
import { GROK_VIDEO_DEFAULT_DURATION, planGrokClipDurations } from './grokVideoClip.js';
import { HIGGSFIELD_DEFAULT_VIDEO_MODEL } from './higgsfieldVideoModels.js';
import { hostedVideoClipOptions } from './hostedVideoClipOptions.js';
import { REACTOR_DEFAULT_CLIP_LENGTH } from './reactorVideoClip.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, estimateRunwayVideoCostUsd } from './runwayVideoModels.js';
import { VIVIX_DEFAULT_VIDEO_MODEL } from './vivixVideoModels.js';

function resolveClipDuration(rawDuration, options, { coerce = false } = {}) {
  if (rawDuration !== '' && rawDuration != null) {
    const sec = coerce && options ? options.coerceSeconds(rawDuration) : rawDuration;
    return `${sec}s`;
  }
  if (options?.defaultSec != null) return `${options.defaultSec}s`;
  return null;
}

function buildClipOverride({ rawDuration, rawResolution, generateAudio, options, coerce = false }) {
  const parts = [];
  if (rawDuration !== '' && rawDuration != null) {
    const sec = coerce && options ? options.coerceSeconds(rawDuration) : Number(rawDuration);
    if (options?.defaultSec == null || sec !== options.defaultSec) {
      parts.push(`${coerce && options ? sec : rawDuration}s`);
    }
  }
  if (rawResolution && rawResolution !== options?.defaultResolution) {
    parts.push(rawResolution);
  }
  if (options?.hasAudioSwitch && generateAudio) {
    parts.push('Audio on');
  }
  return parts.length ? parts.join(' · ') : null;
}

function formatListPriceEstimate(estimate, batchSize) {
  if (estimate == null) return 'Cost unknown';
  const count = Number.isInteger(batchSize) && batchSize > 1 ? batchSize : 1;
  if (count > 1) {
    return `Est. ${formatUsd(estimate * count)} total (${count} × ${formatUsd(estimate)}/clip list price)`;
  }
  return `Est. ${formatUsd(estimate)}/clip list price`;
}

export function buildHostedVideoDisclosure({
  lane,
  mode,
  width,
  height,
  batchSize = 1,
  grok,
  fal,
  runway,
  higgsfield,
  google,
  vivix,
  reactor,
}) {
  const hostedLane = lane?.hostedLane;
  if (!hostedLane) return null;

  if (hostedLane === 'fal') {
    const clip = fal?.falClip || {};
    const defaultModelId = mode === 'image' ? FAL_DEFAULT_IMAGE_VIDEO_MODEL : FAL_DEFAULT_TEXT_VIDEO_MODEL;
    const selectedModelId = (clip.modelId || '').trim();
    const resolvedModelId = selectedModelId || defaultModelId;
    const resolvedModel = getFalVideoModel(resolvedModelId);
    const modelLabel = resolvedModel?.label || resolvedModelId;
    const options = hostedVideoClipOptions('fal', resolvedModelId);
    const duration = resolveClipDuration(clip.duration, options, { coerce: true });
    const resolution = clip.resolution || options?.defaultResolution || null;
    const audio = options?.hasAudioSwitch ? (clip.generateAudio ? 'Audio on' : 'Audio off') : null;
    const specItems = [duration, resolution, audio].filter(Boolean);
    const estimate = estimateFalVideoCostUsd({
      modelId: resolvedModelId,
      seconds: clip.duration === '' || clip.duration == null ? null : Number(clip.duration),
      width,
      height,
      resolution: clip.resolution,
      generateAudio: clip.generateAudio,
    });
    const costUnknown = estimate == null;
    const costLabel = formatListPriceEstimate(estimate, batchSize);
    return {
      providerLabel: 'fal.ai',
      modelLabel,
      specItems,
      costLabel,
      costUnknown,
      billingNote: 'Counts against your fal.ai balance',
      modelOverride: selectedModelId && selectedModelId !== defaultModelId ? modelLabel : null,
      clipOverride: buildClipOverride({
        rawDuration: clip.duration,
        rawResolution: clip.resolution,
        generateAudio: clip.generateAudio,
        options,
        coerce: true,
      }),
      defaultSummary: [modelLabel, ...specItems, 'fal.ai'].filter(Boolean).join(' · '),
    };
  }

  if (hostedLane === 'runway') {
    const clip = runway?.runwayClip || {};
    const resolvedModel = runway?.runwayModel;
    const modelLabel = resolvedModel?.label || clip.modelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL;
    const options = runway?.runwaySpecial ? null : hostedVideoClipOptions('runway', resolvedModel?.id, { mode });
    const duration = resolveClipDuration(clip.duration, options);
    const resolution = clip.resolution || options?.defaultResolution || null;
    const specItems = [duration, resolution].filter(Boolean);
    const estimate = estimateRunwayVideoCostUsd({
      modelId: resolvedModel?.id,
      seconds: clip.duration === '' || clip.duration == null ? null : Number(clip.duration),
      resolution: clip.resolution,
    });
    const costUnknown = estimate == null;
    const costLabel = formatListPriceEstimate(estimate, batchSize);
    return {
      providerLabel: 'Runway',
      modelLabel,
      specItems,
      costLabel,
      costUnknown,
      billingNote: 'Counts against your Runway credits',
      modelOverride: resolvedModel?.id && resolvedModel.id !== RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL ? modelLabel : null,
      clipOverride: buildClipOverride({
        rawDuration: clip.duration,
        rawResolution: clip.resolution,
        generateAudio: false,
        options,
      }),
      defaultSummary: [modelLabel, ...specItems, 'Runway'].filter(Boolean).join(' · '),
    };
  }

  if (hostedLane === 'higgsfield') {
    const clip = higgsfield?.higgsfieldClip || {};
    const model = higgsfield?.higgsfieldModel;
    const modelLabel = model?.label || HIGGSFIELD_DEFAULT_VIDEO_MODEL;
    const options = model ? hostedVideoClipOptions('higgsfield', model.id) : null;
    const duration = resolveClipDuration(clip.duration, options);
    const resolution = clip.resolution || options?.defaultResolution || null;
    const audio = options?.hasAudioSwitch ? (clip.generateAudio ? 'Audio on' : 'Audio off') : null;
    const specItems = [duration, resolution, audio].filter(Boolean);
    const costLabel = model?.priceNote || 'Cost unknown';
    return {
      providerLabel: 'Higgsfield',
      modelLabel,
      specItems,
      costLabel,
      costUnknown: !model?.priceNote,
      billingNote: 'Billed to your Higgsfield account',
      modelOverride: model?.id && model.id !== HIGGSFIELD_DEFAULT_VIDEO_MODEL ? modelLabel : null,
      clipOverride: buildClipOverride({
        rawDuration: clip.duration,
        rawResolution: clip.resolution,
        generateAudio: clip.generateAudio,
        options,
      }),
      defaultSummary: [modelLabel, ...specItems, 'Higgsfield'].filter(Boolean).join(' · '),
    };
  }

  if (hostedLane === 'google') {
    const clip = google?.googleClip || {};
    const model = google?.googleModel;
    const modelLabel = model?.label || GOOGLE_DEFAULT_VIDEO_MODEL;
    const options = model ? hostedVideoClipOptions('google', model.id) : null;
    const duration = resolveClipDuration(clip.duration, options);
    const resolution = clip.resolution || options?.defaultResolution || null;
    const audio = options?.hasAudioSwitch ? (clip.generateAudio ? 'Audio on' : 'Audio off') : null;
    const specItems = [duration, resolution, audio].filter(Boolean);
    const costLabel = model?.priceNote || 'Cost unknown';
    return {
      providerLabel: 'Google Veo',
      modelLabel,
      specItems,
      costLabel,
      costUnknown: !model?.priceNote,
      billingNote: 'Billed to your Google Cloud account',
      modelOverride: model?.id && model.id !== GOOGLE_DEFAULT_VIDEO_MODEL ? modelLabel : null,
      clipOverride: buildClipOverride({
        rawDuration: clip.duration,
        rawResolution: clip.resolution,
        generateAudio: clip.generateAudio,
        options,
      }),
      defaultSummary: [modelLabel, ...specItems, 'Google Veo'].filter(Boolean).join(' · '),
    };
  }

  if (hostedLane === 'vivix') {
    const clip = vivix?.vivixClip || {};
    const model = vivix?.vivixModel;
    const isAvatar = Boolean(vivix?.vivixAvatar);
    const modelLabel = model?.label || VIVIX_DEFAULT_VIDEO_MODEL;
    if (isAvatar) {
      const specItems = ['720p', 'Audio length'];
      const costLabel = model?.creditsPerSec != null ? `${model.creditsPerSec} A credits/s` : null;
      return {
        providerLabel: 'Vivix',
        modelLabel,
        specItems,
        costLabel,
        costUnknown: false,
        billingNote: 'Spends A credits',
        modelOverride: modelLabel,
        clipOverride: null,
        defaultSummary: [modelLabel, ...specItems, 'Vivix'].filter(Boolean).join(' · '),
      };
    }
    const options = model ? hostedVideoClipOptions('vivix', model.id) : null;
    const duration = resolveClipDuration(clip.duration, options);
    const resolution = clip.resolution || options?.defaultResolution || null;
    const specItems = [duration, resolution].filter(Boolean);
    return {
      providerLabel: 'Vivix',
      modelLabel,
      specItems,
      costLabel: model?.priceNote || null,
      costUnknown: false,
      billingNote: 'Spends W credits',
      modelOverride: model?.id && model.id !== VIVIX_DEFAULT_VIDEO_MODEL ? modelLabel : null,
      clipOverride: buildClipOverride({
        rawDuration: clip.duration,
        rawResolution: clip.resolution,
        generateAudio: false,
        options,
      }),
      defaultSummary: [modelLabel, ...specItems, 'Vivix'].filter(Boolean).join(' · '),
    };
  }

  if (hostedLane === 'grok') {
    const durationSec = grok?.grokDuration ?? GROK_VIDEO_DEFAULT_DURATION;
    const clips = planGrokClipDurations(durationSec).length;
    const duration = `${durationSec}s${clips > 1 ? ` (${clips} clips)` : ''}`;
    const size = width && height ? `${width}×${height}` : null;
    const specItems = [duration, size].filter(Boolean);
    return {
      providerLabel: 'Grok',
      modelLabel: null,
      specItems,
      costLabel: null,
      costUnknown: false,
      billingNote: 'Counts against your Grok plan',
      modelOverride: null,
      clipOverride: durationSec !== GROK_VIDEO_DEFAULT_DURATION ? duration : null,
      defaultSummary: [...specItems, 'Grok'].filter(Boolean).join(' · '),
    };
  }

  if (hostedLane === 'gemini') {
    const duration = `~${GEMINI_OMNI_WEB_MODEL.clipSeconds}s`;
    const size = width && height ? `${width}×${height}` : null;
    const specItems = [duration, size].filter(Boolean);
    return {
      providerLabel: 'Gemini',
      modelLabel: null,
      specItems,
      costLabel: null,
      costUnknown: false,
      billingNote: 'Counts against your signed-in Google account',
      modelOverride: null,
      clipOverride: null,
      defaultSummary: [...specItems, 'Gemini'].filter(Boolean).join(' · '),
    };
  }

  if (hostedLane === 'reactor') {
    const seconds = reactor?.reactorSeconds ?? REACTOR_DEFAULT_CLIP_LENGTH;
    const duration = `${seconds}s`;
    const canvas = reactor?.reactorAspect || (mode === 'image' ? 'Auto (match image)' : '16:9');
    const specItems = [duration, canvas];
    const overrideParts = [
      seconds !== REACTOR_DEFAULT_CLIP_LENGTH ? duration : null,
      reactor?.reactorAspect || null,
    ].filter(Boolean);
    return {
      providerLabel: 'reactor.inc',
      modelLabel: 'fast-h3',
      specItems,
      costLabel: null,
      costUnknown: false,
      billingNote: 'Counts against your reactor.inc balance',
      modelOverride: null,
      clipOverride: overrideParts.length ? overrideParts.join(' · ') : null,
      defaultSummary: ['fast-h3', ...specItems, 'reactor.inc'].join(' · '),
    };
  }

  return null;
}
