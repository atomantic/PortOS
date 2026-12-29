/**
 * The renderers Film's clips batch offers and the models each takes (#24730).
 *
 * Every lane starts a clip from a still. The hosted catalogs are the server's own (re-exported), so the
 * picker offers exactly the models the batch accepts; local models come from this install's catalog and
 * must take an image start frame.
 */
import { FILM_CLIP_LANES, FILM_CLIPS_MAX_BATCH } from '../../../server/lib/film/filmClipLanes.js';
import { GEMINI_OMNI_WEB_MODEL } from '../../../server/lib/geminiWebVideo.js';
import { FAL_IMAGE_VIDEO_MODELS } from './falVideoModels.js';
import { GOOGLE_VIDEO_MODELS } from './googleVideoModels.js';
import { HIGGSFIELD_VIDEO_MODELS } from './higgsfieldVideoModels.js';
import { RUNWAY_VIDEO_MODELS } from './runwayVideoModels.js';
import { VIVIX_VIDEO_MODELS } from './vivixVideoModels.js';
import { modeLabel } from './imageGenModes.js';

export { FILM_CLIPS_MAX_BATCH };

const videoLabels = { gemini: GEMINI_OMNI_WEB_MODEL.label, google: 'Google Veo' };
export const filmClipLaneOptions = () => FILM_CLIP_LANES.map((id) => ({ id, label: videoLabels[id] ?? modeLabel(id) }));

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
