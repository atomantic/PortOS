/**
 * Put what a commission's finished Creative Director project made in the Ideas feed: its final video, or
 * every image an image commission made. Each becomes one creative sketch with the id of the run.
 *
 * BEST-EFFORT and MUST NOT throw: the caller is a project write that has already succeeded.
 */
import { trimToClause } from '../../lib/textUtils.js';

const IMAGE_RENDER_TOOL = 'media_enqueueImageJob';
const TITLE_MAX = 90;

// A render is stored under the id of its job, as creativeDirectorPreview.js on the client reads it.
const finalVideo = ({ finalVideoId, treatment }) => [{ kind: 'clip', mediaKey: `video:${finalVideoId}`, about: treatment?.logline }];
const images = ({ plan }) => (plan?.steps ?? [])
  .filter((step) => step.toolName === IMAGE_RENDER_TOOL && step.status === 'done' && step.result?.jobId)
  .map((step) => ({ kind: 'image', mediaKey: `image:${step.result.jobId}.png`, about: step.args?.params?.prompt }));

/** @param {object} project a completed Creative Director project carrying `commissionId` */
export async function fileFinishedCommissionProject(project) {
  try {
    const [{ getCommission }, { insertFinishedSketches }] = await Promise.all([
      import('./store.js'), import('../creativeSketches/store.js'),
    ]);
    const commission = await getCommission(project.commissionId);
    const run = commission.runs.findLast((entry) => entry.projectId === project.id);
    const made = project.finalVideoId ? finalVideo(project) : commission.targetAbility === 'image' ? images(project) : [];
    if (!made.length) return;
    await insertFinishedSketches(made.map(({ kind, mediaKey, about }) => ({
      kind, mediaKey, source: 'commission', sourceId: commission.id, runId: run?.id,
      title: trimToClause(about, TITLE_MAX) || commission.name, request: { premise: about ?? '' },
    })));
  } catch (err) {
    console.error(`❌ Commission ${project.commissionId}: the finished work of project ${project.id} did not reach the Ideas feed: ${err?.message || err}`);
  }
}
