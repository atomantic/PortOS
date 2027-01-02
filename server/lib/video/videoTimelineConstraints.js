// Asset kinds and limits shared by Video Timeline storage and request validation.


export const IMAGE_ASSET_KINDS = ['images', 'video-thumbnails'];

export const AUDIO_ASSET_KINDS = ['audio', 'music'];

// Percent of the spare picture to discard on the left and top, after mirroring.
const isPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;
export const isTimelineCrop = crop => isPercent(crop?.x) && isPercent(crop?.y);

/** The picture transform a segment keeps from a saved cut into its render. */
export const timelinePictureFields = ({ mirror, crop } = {}) => ({
  ...(mirror === true ? { mirror: true } : {}),
  ...(isTimelineCrop(crop) ? { crop: { x: crop.x, y: crop.y } } : {}),
});

// The FFmpeg filter that puts a source picture on a `w`×`h` canvas. Crop at source resolution, before resizing, and include
// the source's pixel aspect ratio (sar) so an anamorphic wide take frames like the browser. Anchors refer to the flipped picture.
export function timelineFitFilter({ mirror, crop } = {}, w, h) {
  const flip = mirror ? 'hflip,' : '';
  if (!isTimelineCrop(crop)) {
    // Fit by display aspect before making the pixels square. Older FFmpeg lacks scale's reset_sar.
    const fit = `scale='max(2,round(min(${w},${h}*dar)/2)*2)':'max(2,round(min(${h},${w}/dar)/2)*2)'`;
    return `${flip}${fit},pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  }
  return `${flip}crop='min(iw,ih*${w}/${h}/sar)':'min(ih,iw*${h}/${w}*sar)':(iw-ow)*${crop.x}/100:(ih-oh)*${crop.y}/100:exact=1,scale=${w}:${h},setsar=1`;
}

/** Whether a project's own `canvas` sets its geometry; otherwise the first clip does. */
export const validTimelineCanvas = (canvas) => Number.isInteger(canvas?.width) && Number.isInteger(canvas?.height)
  && canvas.width >= 2 && canvas.height >= 2 && canvas.width <= 8192 && canvas.height <= 8192;

// A missing canvas carries no evidence of a mismatch on a legacy cut or render.
export const timelineCanvasDiffers = (a, b) => validTimelineCanvas(a) && validTimelineCanvas(b)
  && (a.width !== b.width || a.height !== b.height);

// A stills-only project has no clip to take geometry from; the server and the editor preview fall back to it.
export const DEFAULT_CANVAS = { width: 1280, height: 720, fps: 24 };

export const MAX_TIMELINE_FPS = 240;

/** Whether a project's own `fps` sets its frame rate; otherwise the first clip does. */
export const validTimelineFps = (fps) => Number.isFinite(fps) && fps > 0 && fps <= MAX_TIMELINE_FPS;

export const TIMELINE_NAME_MAX = 200;
export const TRACK_LABEL_MAX = 120;

export const MAX_SEGMENTS = 200;

export const MAX_OVERLAYS = 50;

const DEFAULT_VIDEO_AUDIO_TRACK_LIMIT = 300;

export function videoAudioTrackLimit(settings) {
  const limit = settings?.videoAudioTrackLimit;
  return Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_VIDEO_AUDIO_TRACK_LIMIT;
}

export const audioTrackLimitMessage = limit =>
  `Audio track limit reached (${limit}). Raise it in Media Gen Settings → Video editing or remove a track.`;

export const MAX_FADE_SEC = 30;

// The limits of an overlay's X and Y, in canvas fractions. Shared by the editor preview,
// the route schema and the service validators.
export const OVERLAY_PLACE = { min: -1, max: 2 };

export const MAX_STILL_SEC = 600;

// A track can run the length of a film: the limit of Film's own soundtrack fields.
export const MAX_AUDIO_TRACK_SEC = 36_000;

export const MAX_VOLUME = 4;

// Longest freeze of a clip's last frame appended to its trim (a segment's `holdSec`).
export const MAX_HOLD_SEC = 30;

// Longest direction the user may write for an AI edit proposal; the form counts against the same number the route refuses.
export const TIMELINE_PROPOSAL_DIRECTION_MAX = 4000;
