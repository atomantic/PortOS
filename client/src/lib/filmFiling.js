/**
 * Which Film shot an Image Gen or Video Gen render is made for (#24562).
 *
 * Film's **Open Image Gen** / **Open Video Gen** put the shot in the URL
 * (`?film=<workId>&filmDraft=<draftId>&filmShot=<shotId>`), so it survives a reload,
 * and the generate request sends it as `filmShot: { workId, draftId, shotId }`. The
 * server's film take hook then appends the finished render to that shot as a TAKE
 * note. Sibling of `musicVideoFiling.js`.
 */

import { frameSize, generationFrame } from '../../../server/lib/film/filmFrame.js';
import { filmShotSourceWindow } from '../../../server/lib/film/retime/shotSourceWindow.js';
import { filmDefaultTake } from './filmScript.js';
import { musicVideoShotParamsOf, musicVideoShotOf, withoutMusicVideoShot } from './musicVideoFiling.js';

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

/** A copy of the URL params with the Film shot dropped. */
function withoutFilmShot(searchParams) {
  const next = new URLSearchParams(searchParams);
  for (const param of Object.values(FILM_FILING_PARAMS)) next.delete(param);
  return next;
}

/** The URL params that hand a record's Film shot and Music Video shot on to a generator form. */
export function filingParamsOf(record, { keepSlot = false } = {}) {
  return { ...filmShotParamsOf(record), ...musicVideoShotParamsOf(record, { keepSlot }) };
}

/**
 * The URL params after a remix of `record`, so the render is filed where the record was made (#25007).
 * `replace` drops whatever shot the page named first (an in-page remix); otherwise a shot already
 * in the URL wins and is left alone (a handoff from a screen that read the full record).
 */
export function withRecordFiling(searchParams, record, { keepSlot = false, replace = false } = {}) {
  if (!replace && (filmShotOf(searchParams) || musicVideoShotOf(searchParams))) return new URLSearchParams(searchParams);
  const next = withoutMusicVideoShot(withoutFilmShot(searchParams));
  for (const [param, value] of Object.entries(filingParamsOf(record, { keepSlot }))) next.set(param, value);
  return next;
}

/** Whether a render from this page belongs to a Film or Music Video shot, so it gets the house rules. */
export const filesOntoShot = (searchParams) => Boolean(filmShotOf(searchParams) || musicVideoShotOf(searchParams)?.sceneId);

/** The request field that files a render onto the Film shot named in the URL. `houseRules` false leaves the house rules out of it. */
export function filmFilingFields(searchParams, { houseRules = true } = {}) {
  const filmShot = filmShotOf(searchParams);
  return filmShot ? { filmShot: { ...filmShot, ...(houseRules ? {} : { houseRules: false }) } } : {};
}

/**
 * Image Gen or Video Gen for a Film shot, opened at the source size. Image Gen reads
 * `width`/`height` too; Video Gen also reads `shotSec`, the take seconds the shot plays under
 * its finishing (`shotFinishing`: start offset, speed), so it can pick a duration that covers it.
 * A render made for an explicit shot of the saved draft comes back as a TAKE note under it; Video
 * Gen also starts from the shot's first still take that isn't rejected. A provisional shot has no
 * ID to file under.
 */
export function filmGeneratorPath(kind, workId, draftId, shot, frame, shotFinishing) {
  const { width, height } = frameSize(generationFrame(frame));
  const params = new URLSearchParams({ width, height });
  const seconds = shot ? filmShotSourceWindow(shot, shotFinishing).requiredEndSec : NaN;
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
