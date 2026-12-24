/**
 * What became of every Music Video and Film take, counted for rule suggestions and keep rates.
 *
 * Only slim fields are read, and only from what was saved since the last read, so
 * opening a page costs two small queries. No model reads any of it.
 */
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { normalizeTakeReasons } from '../../lib/productionRules/takeReasons.js';

const KINDS = { image: 'still', endImage: 'still', video: 'clip' };

/** A take's reasons count only while it is rejected or its media is marked bad. */
function outcome({ kind, assetId, status, reasons, selected }, marks) {
  const mediaKey = `${kind === 'video' ? 'video' : 'image'}:${assetId}`;
  const faulty = status === 'rejected' || marks?.[mediaKey] === 'bad';
  return { kind: KINDS[kind], mediaKey, kept: selected, reasons: faulty ? normalizeTakeReasons(reasons) : [] };
}

const heldVideos = new Map();
async function readVideos() {
  const { refreshProjectFields } = await import('../musicVideo/projects/projects.js');
  return refreshProjectFields('tasteChoices', heldVideos);
}

let heldFilms = null;
async function readFilms() {
  const { listFilmTakeOutcomes } = await import('../writersRoom/filmTakeUsage.js');
  // The file backend (tests) has no change stamp, so nothing is kept there.
  if (isFileBackend()) return listFilmTakeOutcomes();
  const stamp = await (await import('../mediaUsage.js')).usageSourceStamp('film');
  if (heldFilms?.stamp !== stamp) heldFilms = { stamp, rows: await listFilmTakeOutcomes() };
  return heldFilms.rows;
}

/** One list of `{ kind: 'still' | 'clip', mediaKey, kept, reasons }` for each Music Video and each Film. */
export async function readTakeOutcomes() {
  const projects = (await Promise.all([readVideos(), readFilms()])).flat();
  return projects.map(({ takes, assetMarks }) => takes.filter((take) => take.assetId && KINDS[take.kind]).map((take) => outcome(take, assetMarks)));
}
