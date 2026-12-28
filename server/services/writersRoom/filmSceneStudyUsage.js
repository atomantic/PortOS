/**
 * The clips and frames that each work's Film Scene Studies saved in its Development library, for the media usage index.
 *
 * A missing library holds none; one that cannot be read is reported, never read as empty.
 */
import { basename } from 'node:path';
import { createRevisionCache, fileRevision } from '../../lib/fileRevisionCache.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { filmDevelopmentModel, libraryPath, readLibrary } from './filmDevelopmentStore.js';
import { writersRoomStore } from './store.js';

const WORK_CONCURRENCY = 8;
const studyMedia = createRevisionCache();

// An app path, so a filename with a space is still recognized as media.
const appPath = (dir, name) => `/data/${dir}/${encodeURIComponent(basename(name))}`;

/**
 * `{ clips, frames, jobs }` from every version's notes on the undeleted artifacts. The note targets are written by
 * components/film/study/ in the client; a frame note reads `<file> · <time> · <role>`. A render's clip is noted only
 * once the study is opened after it finishes, so the job id (also the clip's history id) counts too.
 */
async function readStudyMedia(workId) {
  const path = libraryPath(workId);
  const revision = await fileRevision(path);
  const cached = revision === null ? undefined : studyMedia.get(path, revision);
  if (cached !== undefined) return cached;

  const studies = filmDevelopmentModel.liveDevArtifacts(await readLibrary(workId));
  const notes = studies.flatMap((artifact) => artifact.notes || []);
  const texts = (target) => notes.filter((note) => note.target === target).map((note) => note.text);
  const media = {
    clips: texts('Study clip').map((file) => appPath('videos', file)),
    frames: texts('Study frame').map((text) => appPath('images', text.split(' · ')[0])),
    jobs: texts('Study job'),
  };
  if (revision !== null) studyMedia.set(path, revision, media);
  return media;
}

async function studyRow({ id, title }) {
  const data = await readStudyMedia(id).catch((err) => {
    console.error(`❌ wr: cannot read the Development library of ${id}: ${err.message}`);
    return null;
  });
  if (data && !Object.values(data).some((list) => list.length)) return null;
  return { id, title: typeof title === 'string' ? title : null, data: data ? structuredClone(data) : {}, ...(data ? {} : { unreadable: true }) };
}

/** `[{ id, title, data: { clips, frames, jobs }, unreadable? }]` for each live work with study media or an unreadable library. */
export async function listSceneStudyUsageRows() {
  const works = await writersRoomStore().listWorkHeaders();
  return (await mapWithConcurrency(works, WORK_CONCURRENCY, studyRow)).filter(Boolean);
}
