/**
 * The media a record holds beside what it uses: earlier takes of a shot, frame, panel or sheet.
 *
 * Each candidate is `{ ref, kind?, state, by, role?, href? }`. `state` is `replaced` (`by` names the file the record uses in
 * that place instead), `rejected` (marked bad, with nothing chosen in its place) or `kept` (an undecided shot's take or a
 * ★ ingredient, which cleanup must leave alone). mediaUsage.js turns `ref` and `by` into media keys and caches the result.
 */
import { TAKE_SLOT } from '../lib/musicVideo/musicVideoLayers.js';

const KIND_OF_SLOT = { image: 'image', endImage: 'image', video: 'video' };
const SLOT_NOUN = { image: 'still', endImage: 'end frame', video: 'clip' };
const list = (value) => (Array.isArray(value) ? value : []);

/** A music video's other takes, earlier Cast & sets images and marked assets. */
export function musicVideoCandidates(data, place) {
  const found = [];
  const marks = data.assetMarks && typeof data.assetMarks === 'object' ? data.assetMarks : {};
  list(data.scenes).forEach((scene, i) => {
    for (const take of list(scene?.takes)) {
      const field = TAKE_SLOT[take?.kind];
      if (!field || typeof take.assetId !== 'string' || !take.assetId || take.assetId === scene[field]) continue;
      const kind = KIND_OF_SLOT[take.kind];
      const by = typeof scene[field] === 'string' && scene[field] ? scene[field] : null;
      const bad = take.status === 'rejected' || marks[`${kind}:${take.assetId}`] === 'bad';
      const { role, href } = place(['scenes', i]) || {};
      found.push({ ref: take.assetId, kind, by, state: by ? 'replaced' : bad ? 'rejected' : 'kept', role: `${role} ${SLOT_NOUN[take.kind]}`, href });
    }
  });
  for (const image of Object.values(data.castAndSets?.images || {})) {
    for (const ref of list(image?.history)) {
      if (ref !== image.imageId) found.push({ ref, kind: 'image', by: image.imageId || null, state: image.imageId ? 'replaced' : 'kept', role: 'Cast & sets' });
    }
  }
  for (const [key, mark] of Object.entries(marks)) {
    if (mark === 'ingredient' || mark === 'bad') found.push({ ref: key, by: null, state: mark === 'bad' ? 'rejected' : 'kept', role: null });
  }
  return found;
}

/** A storyboard's panel takes besides the one each panel shows. */
export function storyboardCandidates(data, place) {
  return list(data.beats).flatMap((beat, b) => list(beat?.panels).flatMap((panel, p) => {
    const shown = list(panel?.takes).find((take) => take?.id === panel.selectedTakeId);
    return list(panel?.takes).filter((take) => take?.image && take !== shown && take.image !== shown?.image).map((take) => ({
      ref: take.image, kind: 'image', by: shown?.image || null, state: shown?.image ? 'replaced' : 'kept', ...place(['beats', b, 'panels', p]),
    }));
  }));
}

/** A film's takes that no saved version plays (`spare`, from filmTakeUsage.js). */
export function filmCandidates(data, place) {
  return list(data.shots).flatMap((shot, i) => (shot.spare
    ? [{ ref: shot.file, by: shot.spare.by, state: shot.spare.by ? 'replaced' : 'rejected', ...place(['shots', i, 'file']) }] : []));
}

const usable = (row) => !['bad', 'rejected'].includes(row.library?.review?.status);
const chosen = (row) => row.kind === 'portrait' || row.library?.guide === true || row.library?.review?.status === 'good';
// Two rows fill the same place when their role, the character compared with and the variant or angle shown all match.
// A plain plate, reference or design take is an alternate, not a re-render, so it never replaces another.
const sheetPlace = ({ id, role, library }) => (/^(?:sheet|look):/.test(role || '') || (role === 'plate' && library?.angle)
  ? JSON.stringify([id, role, library?.comparedWith ?? null, library?.variant ?? null, library?.angle ?? null]) : null);

/**
 * Which catalog media rows (`{ id, media_key, kind, role, library, created_at }`) a newer one replaced: `Map(row → { by, state })`.
 * In one place the newest usable sheet, every render guide and every sheet rated good stay; the rest are
 * replaced by the newest. An image rated bad is `rejected` wherever it is filed, except as the live portrait.
 */
export function spareCatalogRows(rows) {
  const spare = new Map();
  const places = Map.groupBy(rows.filter(sheetPlace), sheetPlace);
  for (const held of places.values()) {
    const newest = held.filter(usable).sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))[0];
    if (!newest) continue;
    for (const row of held) {
      if (row.media_key !== newest.media_key && !(usable(row) && chosen(row))) spare.set(row, { by: newest.media_key, state: 'replaced' });
    }
  }
  for (const row of rows) {
    if (!spare.has(row) && row.kind !== 'portrait' && !usable(row)) spare.set(row, { by: null, state: 'rejected' });
  }
  return spare;
}
