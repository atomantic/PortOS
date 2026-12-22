/**
 * Re-export of `server/lib/video/vivixVideoModels.js`: the Vivix W1.2 speeds and the A1 avatar.
 *
 * The Video Gen and Music Video pickers offer exactly the lengths, sizes and inputs the server sends.
 */
export {
  VIVIX_AVATAR_MODEL, VIVIX_DEFAULT_VIDEO_MODEL, VIVIX_VIDEO_MODELS, getVivixVideoModel, isVivixAvatarModel,
  vivixAvatarClipQuote, vivixCapabilityHint, vivixVideoClipQuote, vivixVideoLengths,
} from '../../../server/lib/video/vivixVideoModels.js';
