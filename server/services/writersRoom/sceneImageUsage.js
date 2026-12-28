/**
 * The storyboard scene pictures each Writers Room work keeps in its analysis files, for the media usage index and
 * auto collections. A missing file holds no pictures; one that cannot be read is reported, never read as empty.
 */
import { basename } from 'node:path';
import { createRevisionCache, fileRevision } from '../../lib/fileRevisionCache.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { analysisPath, listAnalysisIds, loadAnalysis } from './analysisSnapshots.js';
import { writersRoomStore } from './store.js';

const WORK_CONCURRENCY = 8;
const sceneImages = createRevisionCache();

async function readAnalysisScenes(workId, id) {
  const path = analysisPath(workId, id);
  const revision = await fileRevision(path);
  const cached = revision === null ? undefined : sceneImages.get(path, revision);
  if (cached !== undefined) return cached;

  const analysis = await loadAnalysis(workId, id);
  if (analysis === null) return null;
  const scenes = Object.entries(analysis.sceneImages || {})
    .filter(([, picture]) => typeof picture?.filename === 'string' && picture.filename)
    .map(([sceneId, picture]) => ({ sceneId, image: picture.filename }));
  if (revision !== null) sceneImages.set(path, revision, scenes);
  return scenes;
}

/** `{ scenes: [{ sceneId, image }], unreadable }` for one work; `image` is the stored filename. */
export async function readSceneImages(workId) {
  const unreadable = (err) => {
    console.error(`❌ wr: cannot read the analysis files of ${workId}: ${err.message}`);
    return null;
  };
  const analyses = await listAnalysisIds(workId)
    .then((ids) => Promise.all(ids.map((id) => readAnalysisScenes(workId, id).catch(unreadable))))
    .catch((err) => [unreadable(err)]);
  // Every id was just listed, so a missing or unreadable snapshot makes the scan incomplete.
  return { scenes: structuredClone(analyses.filter(Boolean).flat()), unreadable: analyses.includes(null) };
}

async function sceneImageRow({ id, title }) {
  const { scenes, unreadable } = await readSceneImages(id);
  if (!scenes.length && !unreadable) return null;
  return {
    id, title: typeof title === 'string' ? title : null,
    // An app path, so a filename with a space is still recognized as media.
    data: { scenes: scenes.map((scene) => ({ ...scene, image: `/data/images/${encodeURIComponent(basename(scene.image))}` })) },
    ...(unreadable ? { unreadable } : {}),
  };
}

/** `[{ id, title, data: { scenes }, unreadable? }]` for each live work with scene pictures or an unreadable analysis. */
export async function listSceneImageUsageRows() {
  const works = await writersRoomStore().listWorkHeaders();
  return (await mapWithConcurrency(works, WORK_CONCURRENCY, sceneImageRow)).filter(Boolean);
}
