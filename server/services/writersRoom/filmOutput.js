// Serialize Film exports by work and chapter while retaining standalone timeline copies.
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createFilmChapterCut, updateFilmChapterCut } from './filmChapterCut.js';
import { activeTimelineJob, listProjects, renderProject } from '../videoTimeline/local.js';

const queue = createRecordWriteQueue();

export function renderFilm(workId, input) {
  if (input.finishingRevision === undefined || (input.target === 'chapter' && !input.chapterId)) {
    throw new ServerError('Reload Film to include the saved finishing and chapter.', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const chapterId = input.chapterId ?? null;
  return queue(JSON.stringify([workId, chapterId]), async () => {
    const cuts = (await listProjects()).filter(({ source }) => source?.workId === workId && source.chapterId === chapterId && !source.independent);
    // Only adopt an unambiguous, untouched Film-generated cut. Preserve older hand edits.
    const legacy = cuts.length === 1 && cuts[0].source.namedByFilm && cuts[0].createdAt && cuts[0].updatedAt === cuts[0].createdAt ? cuts[0] : null;
    const existing = cuts.find(cut => cut.source.managed) ?? legacy;
    const running = existing && activeTimelineJob(existing.id);
    if (running) return { project: existing, jobId: running };
    const result = existing
      ? await updateFilmChapterCut(workId, existing.id, { ...input, expectedUpdatedAt: existing.updatedAt }, { manage: true })
      : { project: await createFilmChapterCut(workId, input, { managed: true }) };
    const { project } = result;
    try {
      const { jobId } = await renderProject(project.id, { refuseUnchanged: true, expectedUpdatedAt: project.updatedAt });
      return { ...result, jobId };
    } catch (error) {
      if (error.code === 'RENDER_UNCHANGED') return { project, lastRender: error.context.lastRender };
      if (error.code === 'RENDER_IN_PROGRESS') return { ...result, jobId: error.context.jobId };
      throw error;
    }
  });
}
