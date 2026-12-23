/**
 * What became of every Music Video and Film take, counted for rule suggestions and keep rates.
 *
 * Only slim fields are read, and each source is kept until one of its projects
 * changes, so opening a page costs one small query. No model reads any of it.
 */
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { normalizeTakeReasons } from '../../lib/productionRules/takeReasons.js';

const KINDS = { image: 'still', endImage: 'still', video: 'clip' };
const SOURCES = {
  'music-video': async () => (await import('../musicVideo/projects/projects.js')).listProjectFields('tasteChoices'),
  film: async () => (await import('../writersRoom/filmTakeUsage.js')).listFilmTakeOutcomes(),
};
const cache = new Map();

/** A take's reasons count only while it is rejected or its media is marked bad. */
function outcome({ kind, assetId, status, reasons, selected }, marks) {
  const mediaKey = `${kind === 'video' ? 'video' : 'image'}:${assetId}`;
  const faulty = status === 'rejected' || marks?.[mediaKey] === 'bad';
  return { kind: KINDS[kind], mediaKey, kept: selected, reasons: faulty ? normalizeTakeReasons(reasons) : [] };
}

async function readSource(source) {
  // The file backend (tests) has no change stamp, so nothing is kept there.
  const stamp = isFileBackend() ? null : await (await import('../mediaUsage.js')).usageSourceStamp(source);
  const held = cache.get(source);
  if (stamp !== null && held?.stamp === stamp) return held.projects;
  const projects = (await SOURCES[source]())
    .map(({ takes, assetMarks }) => takes.filter((take) => take.assetId && KINDS[take.kind]).map((take) => outcome(take, assetMarks)));
  cache.set(source, { stamp, projects });
  return projects;
}

/** One list of `{ kind: 'still' | 'clip', mediaKey, kept, reasons }` for each Music Video and each Film. */
export const readTakeOutcomes = async () => (await Promise.all(Object.keys(SOURCES).map(readSource))).flat();
