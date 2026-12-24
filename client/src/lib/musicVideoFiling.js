/**
 * Which music video an Image Gen or Video Gen render is made for.
 *
 * Which music video an Image Gen / Video Gen render is for: `MUSIC_VIDEO_FILING_PARAM` (the
 * `musicVideo` URL param), `musicVideoFilingFields(searchParams)` (the `musicVideoProjectId` request
 * field), `musicVideoOf(item)` (a record's video). Used by
 * `components/media/MusicVideoFilingSelect.jsx`, `hooks/useMediaPreviewActions.js` and the two
 * generate pages.
 *
 * The forms keep it in the `musicVideo` URL param (plus `musicVideoShot` and `musicVideoSlot` when a
 * shot's take is the source, #24722), so it survives a reload and rides a handoff from one of the
 * video's clips (Remix, Continue, a trim). With a shot the request carries `musicVideo: { projectId,
 * sceneId }` and the render returns as a candidate take; otherwise it sends `musicVideoProjectId` and
 * the server files the render into that video's collection even when no shot keeps it.
 */

export const MUSIC_VIDEO_FILING_PARAM = 'musicVideo';
/** The shot a render is a candidate take for (#24722); only meaningful beside a project. */
export const MUSIC_VIDEO_SHOT_PARAM = 'musicVideoShot';
/** `end` when the source take was a shot's end frame; absent means the start frame. */
export const MUSIC_VIDEO_SLOT_PARAM = 'musicVideoSlot';

/** The video and shot named in the URL, or null when no video is named. */
export function musicVideoShotOf(searchParams) {
  const projectId = searchParams?.get(MUSIC_VIDEO_FILING_PARAM);
  if (!projectId) return null;
  return {
    projectId,
    sceneId: searchParams.get(MUSIC_VIDEO_SHOT_PARAM) || null,
    slot: searchParams.get(MUSIC_VIDEO_SLOT_PARAM) === 'end' ? 'end' : null,
  };
}

/**
 * The request fields that file a render into the video named in the URL. A named shot sends the
 * `musicVideo` tag, so the finished render joins that shot's takes as a candidate (no
 * `replaceSelection`, the chosen take stays); otherwise the render files into the video's
 * collection only. `kind: 'image'` also carries the end-frame slot; a clip has no slot. `houseRules`
 * false leaves the house rules out of a shot's render.
 */
export function musicVideoFilingFields(searchParams, { kind = 'video', houseRules = true } = {}) {
  const target = musicVideoShotOf(searchParams);
  if (!target) return {};
  if (!target.sceneId) return { musicVideoProjectId: target.projectId };
  // A take sent from Image Gen / Video Gen is sent as typed and judged as a free-form candidate, not the shot's planned clip.
  const musicVideo = { projectId: target.projectId, sceneId: target.sceneId, promptAsTyped: true, candidate: true, ...(houseRules ? {} : { houseRules: false }) };
  if (kind === 'image' && target.slot) musicVideo.slot = target.slot;
  return { musicVideo };
}

/** The music video a gallery item or history record was made for, if any. */
export function musicVideoOf(item) {
  const projectId = (item?.raw || item)?.musicVideo?.projectId;
  return typeof projectId === 'string' && projectId ? projectId : null;
}

/**
 * The URL params that hand a record's video and shot on to a generator form: the video, plus the
 * shot when the record names one, plus the end-frame slot for an image made as one.
 */
export function musicVideoShotParamsOf(item, { keepSlot = false } = {}) {
  const projectId = musicVideoOf(item);
  if (!projectId) return {};
  const tag = (item?.raw || item).musicVideo;
  const params = { [MUSIC_VIDEO_FILING_PARAM]: projectId };
  if (typeof tag.sceneId === 'string' && tag.sceneId) {
    params[MUSIC_VIDEO_SHOT_PARAM] = tag.sceneId;
    if (keepSlot && tag.slot === 'end') params[MUSIC_VIDEO_SLOT_PARAM] = 'end';
  }
  return params;
}

/** A copy of the URL params with the music video filing dropped (project, shot and slot). */
export function withoutMusicVideoShot(searchParams) {
  const next = new URLSearchParams(searchParams);
  for (const param of [MUSIC_VIDEO_FILING_PARAM, MUSIC_VIDEO_SHOT_PARAM, MUSIC_VIDEO_SLOT_PARAM]) next.delete(param);
  return next;
}

/** The music video's page for a shot on the produce stage. */
export const musicVideoShotPath = ({ projectId, sceneId }) => `/music-video/${encodeURIComponent(projectId)}/produce#scene-${encodeURIComponent(sceneId)}`;
