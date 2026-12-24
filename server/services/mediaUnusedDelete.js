/**
 * Deletes media the "Unused" filter lists, and takes the deleted takes off the records that still listed them.
 *
 * Every key is checked when the batch starts and again right before its file goes, so a take someone picked meanwhile is
 * skipped (`skipped`) instead of deleted. Only files this machine owns go: a delete queued for another machine would run
 * long after these checks. One file that fails does not stop the rest.
 */
import { ServerError } from '../lib/errorHandler.js';
import { filmScript, removeFilmTake } from '../lib/film/filmScript.js';
import { assertMediaKeysDeletable } from './mediaUsage.js';
import { isStillUnused, readUnusedMedia } from './mediaUnused.js';
import { deleteAdmittedAssets, musicVideoUsedKeys } from './musicVideo/mediaPoolDelete.js';
import { isPoolDeletionReserved } from './musicVideo/mediaPoolWriteGuard.js';

const splitKey = (key) => ({ kind: key.slice(0, key.indexOf(':')), assetId: key.slice(key.indexOf(':') + 1) });

async function dropFilmTakes(workId, files) {
  const [{ getWork }, { editActiveDraftBody }, { chosenTakes }] = await Promise.all([
    import('./writersRoom/workManifest.js'), import('./writersRoom/drafts.js'), import('./writersRoom/filmTakeUsage.js')]);
  const { activeDraftVersionId } = await getWork(workId);
  await editActiveDraftBody(workId, activeDraftVersionId, (body) => filmScript(body).scenes
    // The take a shot uses keeps its note, even one chosen since the delete began.
    .flatMap((shot) => { const chosen = chosenTakes(shot); return shot.takes.filter((take) => files.has(take.filename) && !chosen.includes(take)); })
    // From the end, so the notes before each removed one keep their place.
    .sort((a, b) => b.start - a.start)
    .reduce((next, take) => removeFilmTake(next, take) ?? next, body));
}

const dropStoryboardTakes = async (id, files) => (await import('./storyboards/index.js')).removeUnusedPanelTakes(id, files);

async function dropCatalogMedia(id, files, places) {
  const { detachMedia } = await import('./catalogDB/media.js');
  for (const { ref, mediaKind } of places) await detachMedia(id, ref, mediaKind);
}

// Music videos forget their takes as part of the delete itself.
const DROP = { film: dropFilmTakes, storyboard: dropStoryboardTakes, catalog: dropCatalogMedia };

/** Best-effort: the files are gone either way, and a take left behind only shows a missing picture. */
async function dropDeletedTakes(places) {
  for (const held of Map.groupBy(places.filter((place) => DROP[place.source]), ({ source, id }) => `${source}:${id}`).values()) {
    const [{ source, id }] = held;
    await DROP[source](id, new Set(held.map((place) => place.ref)), held)
      .catch((err) => console.error(`❌ media cleanup: ${source} ${id} still lists ${held.length} deleted take(s): ${err.message}`));
  }
}

/** Resolves `{ items: [{ key, status, gone, error? }], skipped: [key] }`; `skipped` are now in use. Status `elsewhere` is a file another machine owns. */
export async function deleteUnusedMedia(keys) {
  let unused;
  const wanted = [...new Set(keys)];
  const { items } = await deleteAdmittedAssets(async () => {
    unused = await readUnusedMedia();
    if (unused?.unreadFilmTitles.length) {
      throw new ServerError(`A saved version of "${unused.unreadFilmTitles[0] || 'Untitled'}" is not on this machine yet, so PortOS cannot tell which files it uses.`,
        { status: 409, code: 'MEDIA_USE_UNKNOWN' });
    }
    if (unused?.unreadableTitles.length) {
      throw new ServerError(`A saved file of "${unused.unreadableTitles[0] || 'Untitled'}" cannot be read, so PortOS cannot tell which files it uses.`,
        { status: 409, code: 'MEDIA_USE_UNKNOWN' });
    }
    const onShots = await musicVideoUsedKeys();
    const admitted = wanted.filter((key) => unused && !unused.usedKeys.has(key) && !onShots.has(key) && !isPoolDeletionReserved(key));
    if (admitted.length) await assertMediaKeysDeletable(admitted, { ignoreSpare: true });
    return admitted.map(splitKey);
  }, { hereOnly: true, recheck: ({ kind, assetId }) => isStillUnused(`${kind}:${assetId}`, unused), onError: (item, err) => {
    if (err.code === 'MEDIA_OWNED_ELSEWHERE') return { status: 'elsewhere', error: err.message };
    console.error(`❌ media cleanup: ${item.kind} ${item.assetId} was not deleted: ${err.message}`);
    return { status: 'failed', error: err.message };
  } });
  const results = items.filter(({ status }) => status !== 'in-use').map(({ kind, assetId, status, gone, error }) => ({ key: `${kind}:${assetId}`, status, gone, ...(error ? { error } : {}) }));
  await dropDeletedTakes(results.filter((item) => item.gone).flatMap((item) => unused.places(item.key)));
  const deleted = results.filter((item) => item.gone).length;
  console.log(`🧹 media cleanup: deleted ${deleted} of ${wanted.length} unused file(s)`);
  const handled = new Set(results.map((item) => item.key));
  return { items: results, skipped: wanted.filter((key) => !handled.has(key)) };
}
