import {
  VIDEO_GEN_LOCAL_ONLY_FIELDS,
  REFERENCE_AUDIO_FIELDS,
  MAX_VIDEO_REFERENCE_IMAGES,
  MAX_VIDEO_REFERENCE_LABEL_LENGTH,
  VIDEO_REFERENCE_IMAGE_FIELDS,
  MAX_REFERENCE_IMAGE_UPLOADS,
  REFERENCE_IMAGE_UPLOAD_FIELDS,
  PREVIEW_UPLOAD_FIELDS,
} from '../../lib/video/videoGenRequestFields.js';

export {
  VIDEO_GEN_LOCAL_ONLY_FIELDS,
  REFERENCE_AUDIO_FIELDS,
  MAX_VIDEO_REFERENCE_IMAGES,
  MAX_VIDEO_REFERENCE_LABEL_LENGTH,
  VIDEO_REFERENCE_IMAGE_FIELDS,
  MAX_REFERENCE_IMAGE_UPLOADS,
  REFERENCE_IMAGE_UPLOAD_FIELDS,
  PREVIEW_UPLOAD_FIELDS,
};

/** The uploaded reference images in slot order, each with its trimmed label. */
export const videoReferenceImageSlots = (uploads = {}, body = {}) => VIDEO_REFERENCE_IMAGE_FIELDS
  .map((field, i) => ({ field, file: uploads[field], label: String(body[`referenceLabel${i + 1}`] ?? '').trim() }))
  .filter((slot) => slot.file);

/** Ordered one-off reference image uploads attached to a single video render. */
export const referenceImageUploadFiles = (uploads = {}) => REFERENCE_IMAGE_UPLOAD_FIELDS
  .map((field) => uploads[field])
  .filter(Boolean);

export const VIDEO_GEN_LOCAL_ONLY_FIELD_NAMES = Object.freeze(
  Object.values(VIDEO_GEN_LOCAL_ONLY_FIELDS),
);
