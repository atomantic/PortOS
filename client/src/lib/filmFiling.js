/**
 * Which Film shot an Image Gen or Video Gen render is made for (#24562).
 *
 * Film's **Open Image Gen** / **Open Video Gen** put the shot in the URL
 * (`?film=<workId>&filmDraft=<draftId>&filmShot=<shotId>`), so it survives a reload,
 * and the generate request sends it as `filmShot: { workId, draftId, shotId }`. The
 * server's film take hook then appends the finished render to that shot as a TAKE
 * note. Sibling of `musicVideoFiling.js`.
 */

export const FILM_FILING_PARAMS = Object.freeze({ workId: 'film', draftId: 'filmDraft', shotId: 'filmShot' });

/** The Film shot named in the URL, or null unless all three ids are present. */
export function filmShotOf(searchParams) {
  const entries = Object.entries(FILM_FILING_PARAMS).map(([key, param]) => [key, searchParams?.get(param) || '']);
  return entries.every(([, value]) => value) ? Object.fromEntries(entries) : null;
}

/** The request field that files a render onto the Film shot named in the URL. */
export function filmFilingFields(searchParams) {
  const filmShot = filmShotOf(searchParams);
  return filmShot ? { filmShot } : {};
}

/**
 * Image Gen or Video Gen for a Film shot. A render made for an explicit shot of the saved
 * draft comes back as a TAKE note under it; Video Gen also starts from the shot's first
 * still take that isn't rejected. A provisional shot has no ID to file under.
 */
export function filmGeneratorPath(kind, workId, draftId, shot) {
  if (!shot || shot.estimated || !draftId) return `/media/${kind}`;
  const params = new URLSearchParams({
    [FILM_FILING_PARAMS.workId]: workId, [FILM_FILING_PARAMS.draftId]: draftId, [FILM_FILING_PARAMS.shotId]: shot.sceneId,
  });
  const still = kind === 'video' ? shot.takes.find(item => !item.video && item.review !== 'rejected') : null;
  if (still) params.set('sourceImageFile', still.filename);
  return `/media/${kind}?${params}`;
}

/** The Film page for a shot. */
export const filmShotPath = ({ workId, shotId }) => `/film/${encodeURIComponent(workId)}/shot/${encodeURIComponent(shotId)}`;
