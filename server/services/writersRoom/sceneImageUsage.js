/**
 * The storyboard scene pictures each Writers Room work keeps in its analysis files, for the media usage index and
 * auto collections. A missing file holds no pictures; one that cannot be read is reported, never read as empty.
 */
import { basename } from 'node:path';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { listAnalysisIds, loadAnalysis } from './analysisSnapshots.js';
import { writersRoomStore } from './store.js';

const WORK_CONCURRENCY = 8;

/** `{ scenes: [{ sceneId, image }], unreadable }` for one work; `image` is the stored filename. */
export async function readSceneImages(workId) {
  const analyses = await listAnalysisIds(workId)
    .then((ids) => Promise.all(ids.map((id) => loadAnalysis(workId, id))))
    .catch((err) => {
      console.error(`❌ wr: cannot read the analysis files of ${workId}: ${err.message}`);
      return [null];
    });
  const scenes = analyses.flatMap((analysis) => Object.entries(analysis?.sceneImages || {})
    .filter(([, picture]) => typeof picture?.filename === 'string' && picture.filename)
    .map(([sceneId, picture]) => ({ sceneId, image: picture.filename })));
  // `loadAnalysis` answers null for a file it cannot parse, and every id here was just listed.
  return { scenes, unreadable: analyses.includes(null) };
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
  const works = await writersRoomStore().listWorks();
  return (await mapWithConcurrency(works, WORK_CONCURRENCY, sceneImageRow)).filter(Boolean);
}
