/**
 * Which Film shot an Image Gen or Video Gen render is made for (#24562).
 *
 * Film's **Open Image Gen** / **Open Video Gen** put the shot in the URL
 * (`?film=<workId>&filmDraft=<draftId>&filmShot=<shotId>`), so it survives a reload,
 * and the generate request sends it as `filmShot: { workId, draftId, shotId }`. The
 * server's film take hook then appends the finished render to that shot as a TAKE
 * note. Sibling of `musicVideoFiling.js`.
 */

import { frameSize } from '../../../server/lib/film/filmFrame.js';
import { filmDefaultTake } from '../../../server/lib/film/filmScript.js';

export const FILM_FILING_PARAMS = Object.freeze({ workId: 'film', draftId: 'filmDraft', shotId: 'filmShot' });

/** The Film shot named in the URL, or null unless all three ids are present. */
export function filmShotOf(searchParams) {
  const entries = Object.entries(FILM_FILING_PARAMS).map(([key, param]) => [key, searchParams?.get(param) || '']);
  return entries.every(([, value]) => value) ? Object.fromEntries(entries) : null;
}

/** The URL params that carry the Film shot a gallery item or history record was made for, if any. */
export function filmShotParamsOf(item) {
  const tag = (item?.raw || item)?.filmShot;
  const entries = Object.entries(FILM_FILING_PARAMS).map(([key, param]) => [param, tag?.[key]]);
  return entries.every(([, value]) => typeof value === 'string' && value) ? Object.fromEntries(entries) : {};
}

/** The request field that files a render onto the Film shot named in the URL. */
export function filmFilingFields(searchParams) {
  const filmShot = filmShotOf(searchParams);
  return filmShot ? { filmShot } : {};
}

/**
 * Image Gen or Video Gen for a Film shot, opened at the film's frame size. Image Gen reads
 * `width`/`height`; Video Gen reads `w`/`h` plus `shotSec`, the shot's length, so it can pick a
 * duration that covers the shot. A render made for an explicit shot of the saved draft comes back
 * as a TAKE note under it; Video Gen also starts from the shot's first still take that isn't
 * rejected. A provisional shot has no ID to file under.
 */
export function filmGeneratorPath(kind, workId, draftId, shot, frame) {
  const { width, height } = frameSize(frame);
  const params = new URLSearchParams(kind === 'image' ? { width, height } : { w: width, h: height });
  const seconds = Number(shot?.endSec) - Number(shot?.startSec);
  if (kind === 'video' && seconds > 0) params.set('shotSec', String(Math.round(seconds * 100) / 100));
  if (shot && !shot.estimated && draftId) {
    params.set(FILM_FILING_PARAMS.workId, workId);
    params.set(FILM_FILING_PARAMS.draftId, draftId);
    params.set(FILM_FILING_PARAMS.shotId, shot.sceneId);
    const still = kind === 'video' ? filmDefaultTake(shot, { kind: 'still' }) : null;
    if (still) params.set('sourceImageFile', still.filename);
  }
  return `/media/${kind}?${params}`;
}

/** The Film page for a shot. */
export const filmShotPath = ({ workId, shotId }) => `/film/${encodeURIComponent(workId)}/shot/${encodeURIComponent(shotId)}`;
