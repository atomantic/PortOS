/**
 * The renderers Film's clips batch offers and the models each takes (#24730).
 *
 * Every lane starts a clip from a still. The hosted catalogs are the server's own (re-exported), so the
 * picker offers exactly the models the batch accepts; local models come from this install's catalog and
 * must take an image start frame.
 */
import { FILM_CLIP_LANES, FILM_CLIPS_MAX_BATCH } from '../../../server/lib/film/filmClipLanes.js';
import { GEMINI_OMNI_WEB_MODEL } from '../../../server/lib/geminiWebVideo.js';
import { FAL_IMAGE_VIDEO_MODELS, FAL_VIDEO_MODELS } from './falVideoModels.js';
import { GOOGLE_VIDEO_MODELS } from './googleVideoModels.js';
import { HIGGSFIELD_VIDEO_MODELS } from './higgsfieldVideoModels.js';
import { RUNWAY_VIDEO_MODELS } from './runwayVideoModels.js';
import { VIVIX_AVATAR_MODEL, VIVIX_VIDEO_MODELS } from './vivixVideoModels.js';
import { modeLabel } from './imageGenModes.js';

export { FILM_CLIPS_MAX_BATCH };

const videoLabels = { gemini: GEMINI_OMNI_WEB_MODEL.label, google: 'Google Veo' };
const laneLabelFor = (id) => videoLabels[id] ?? modeLabel(id);
export const filmClipLaneOptions = () => FILM_CLIP_LANES.map((id) => ({ id, label: laneLabelFor(id) }));

const LANE_LABELS = new Map([...FILM_CLIP_LANES, 'reactor'].map((id) => [id, laneLabelFor(id)]));

const HIGGSFIELD_LABELS = new Map(HIGGSFIELD_VIDEO_MODELS.flatMap((model) => [
  [model.id, model.label || model.id],
  ...Object.values(model.endpoints || {}).filter(Boolean).map((endpoint) => [endpoint, model.label || model.id]),
]));

const PROVIDER_MODEL_LABELS = new Map([
  ['gemini', new Map([[GEMINI_OMNI_WEB_MODEL.id, GEMINI_OMNI_WEB_MODEL.label]])],
  ['google', new Map(GOOGLE_VIDEO_MODELS.map((model) => [model.id, model.label || model.id]))],
  ['fal', new Map(FAL_VIDEO_MODELS.map((model) => [model.id, model.label || model.id]))],
  ['runway', new Map(RUNWAY_VIDEO_MODELS.map((model) => [model.id, model.label || model.id]))],
  ['higgsfield', HIGGSFIELD_LABELS],
  ['vivix', new Map([...VIVIX_VIDEO_MODELS, VIVIX_AVATAR_MODEL].map((model) => [model.id, model.label || model.id]))],
]);

const BARE_MODEL_LABELS = new Map([
  ['code-animation-film', 'Code Animation'],
  [GEMINI_OMNI_WEB_MODEL.id, GEMINI_OMNI_WEB_MODEL.label],
  ...GOOGLE_VIDEO_MODELS.map((model) => [model.id, model.label || model.id]),
  ...RUNWAY_VIDEO_MODELS.map((model) => [model.id, model.label || model.id]),
  ...[...VIVIX_VIDEO_MODELS, VIVIX_AVATAR_MODEL].map((model) => [model.id, model.label || model.id]),
  ...HIGGSFIELD_VIDEO_MODELS.map((model) => [model.id, model.label || model.id]),
  ...FAL_VIDEO_MODELS.map((model) => [model.id, model.label || model.id]),
]);

function combineLaneAndModel(lane, modelLabel) {
  const laneLabel = LANE_LABELS.get(lane);
  if (!laneLabel || modelLabel.toLowerCase().startsWith(laneLabel.toLowerCase())) return modelLabel;
  return `${laneLabel} · ${modelLabel}`;
}

/** Human-readable renderer label for a lane ID, provider-prefixed history ID, or catalog model ID; falls back to the raw string. */
export function formatFilmClipRendererLabel(modelId) {
  if (typeof modelId !== 'string') return '';
  const raw = modelId.trim();
  if (!raw) return '';
  if (LANE_LABELS.has(raw)) return LANE_LABELS.get(raw);
  const colon = raw.indexOf(':');
  if (colon > 0) {
    const provider = raw.slice(0, colon);
    const subId = raw.slice(colon + 1);
    const providerModels = PROVIDER_MODEL_LABELS.get(provider);
    const known = providerModels?.get(subId);
    if (known) return combineLaneAndModel(provider, known);
  }
  return BARE_MODEL_LABELS.get(raw) ?? raw;
}

const labelled = (models) => models.map((model) => ({ id: model.id, label: model.label || model.id }));

/** `[{ id, label }]` the lane's model picker offers; `null` for a lane with no model choice (Grok or Gemini). `localModels` is the install's video catalog. */
export function filmClipModelOptions(lane, localModels = []) {
  switch (lane) {
    case 'local': return localModels.filter((model) => model.supportedModes?.includes('image')).map((model) => ({ id: model.id, label: model.name || model.id }));
    case 'fal': return labelled(FAL_IMAGE_VIDEO_MODELS);
    case 'runway': return labelled(RUNWAY_VIDEO_MODELS);
    case 'higgsfield': return labelled(HIGGSFIELD_VIDEO_MODELS.filter((model) => model.endpoints.image));
    case 'google': return labelled(GOOGLE_VIDEO_MODELS);
    case 'vivix': return labelled(VIVIX_VIDEO_MODELS);
    default: return null;
  }
}
