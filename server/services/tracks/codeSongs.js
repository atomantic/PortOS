// Lists the songs saved as code takes on tracks, newest first, for the code studio's library picker.
//
// A track is a code song when one of its takes carries `codeProvenance` (the
// language and exact source that produced the audio). Each track appears once,
// as its newest code take. Rows carry no source: the picker fetches the one
// track it loads, so a long list stays small.

const text = (value) => (typeof value === 'string' ? value : '');

/** The newest take of `track` that records its code, or null. */
export function newestCodeTake(track) {
  const renders = Array.isArray(track?.renders) ? track.renders : [];
  let newest = null;
  for (const render of renders) {
    if (!text(render?.codeProvenance?.source).trim() || !text(render.codeProvenance.language)) continue;
    if (!newest || text(render.createdAt) >= text(newest.createdAt)) newest = render;
  }
  return newest;
}

/**
 * Library rows for every code song in `tracks`. `q` keeps rows whose title or
 * language contains every word; `language` keeps one language.
 */
export function listCodeSongs(tracks, { q = '', language = '' } = {}) {
  const words = text(q).toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  for (const track of Array.isArray(tracks) ? tracks : []) {
    const take = newestCodeTake(track);
    if (!take) continue;
    const provenance = take.codeProvenance;
    if (language && provenance.language !== language) continue;
    const title = text(track.title).trim();
    const haystack = `${title} ${provenance.language}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    rows.push({
      trackId: track.id,
      renderId: take.id,
      title,
      language: provenance.language,
      tempoBpm: provenance.settings?.tempoBpm ?? null,
      durationSec: take.durationSec ?? provenance.settings?.durationSec ?? null,
      savedAt: text(take.createdAt),
    });
  }
  return rows.sort((a, b) => (a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : 0));
}
