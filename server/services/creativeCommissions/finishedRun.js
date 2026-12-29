/**
 * Put what a commission's Creative Director project made in the Ideas feed: its final video, every image of an
 * image commission as soon as it is done, or the tune of a music commission. Each becomes one creative sketch with
 * the id of the run. A series is a project, not something to look at in ten seconds, so it gets a notification.
 *
 * BEST-EFFORT and MUST NOT throw: the caller is a project write that has already succeeded.
 */
import { productionReferenceIds } from '../../lib/creative/commissionProduction.js';
import { trimToClause } from '../../lib/textUtils.js';
import { surfaceCommissionSeriesFinished } from './surface.js';

const IMAGE_RENDER_TOOL = 'media_enqueueImageJob';
const MUSIC_RENDER_TOOL = 'media_enqueueAudioJob';
const VIDEO_RENDER_TOOL = 'media_enqueueVideoJob';
const TITLE_MAX = 90;

const doneSteps = ({ plan }, toolName) => (plan?.steps ?? []).filter((step) => step.toolName === toolName && step.status === 'done');
// A render is stored under the id of its job, as creativeDirectorPreview.js on the client reads it.
// Only a project with scenes has a treatment; a planned clip is described by its prompt.
const finalVideo = (project) => [{ kind: 'clip', mediaKey: `video:${project.finalVideoId}`,
  about: project.treatment?.logline ?? doneSteps(project, VIDEO_RENDER_TOOL).at(-1)?.args?.params?.prompt }];
function images(project) {
  const references = productionReferenceIds(project.commissionProduction);
  return doneSteps(project, IMAGE_RENDER_TOOL).filter(step => step.result?.jobId && !references.includes(step.stepId))
    .map(step => ({ kind: 'image', mediaKey: `image:${step.result.filename || `${step.result.jobId}.png`}`, about: step.args?.params?.prompt }));
}

// The feed plays a track, and the project knows only the audio file. So the tune is the track that holds
// that file, also after the user added takes to it. One whose track the user deleted does not come back.
async function tune(project, commission, run) {
  if (!project.musicBed?.filename) return [];
  const { filename: audioFilename, engine, modelId, durationSec } = project.musicBed;
  // A run on the user's music taste is rendered from its recipe, not from the planner's words.
  const about = run?.tasteRecipe ? '' : doneSteps(project, MUSIC_RENDER_TOOL).at(-1)?.args?.params?.prompt;
  const { createTrack, listTracks } = await import('../tracks/index.js');
  const track = (await listTracks({ includeDeleted: true })).find(({ renders }) => renders.some((take) => take.audioFilename === audioFilename))
    ?? await createTrack({ title: commission.name, prompt: about, audioFilename, engine, modelId, durationSec });
  return track.deleted ? [] : [{ kind: 'synth', mediaKey: `track:${track.id}`, title: track.title, about }];
}

// What this run was asked for. The commission can make something else by now.
const abilityOf = (project, commission) => project.directive?.constraints?.targetAbility ?? commission.targetAbility;

const madeBy = (project, commission, run) => {
  if (project.finalVideoId) return finalVideo(project);
  const ability = abilityOf(project, commission);
  if (ability === 'image') return images(project);
  return ability === 'music' ? tune(project, commission, run) : [];
};

/** @param {object} project a Creative Director project carrying `commissionId` that is complete, or has just made something */
export async function fileFinishedCommissionProject(project) {
  try {
    const [{ getCommission }, { insertFinishedSketches }] = await Promise.all([
      import('./store.js'), import('../creativeSketches/store.js'),
    ]);
    const commission = await getCommission(project.commissionId);
    const run = commission.runs.findLast((entry) => entry.projectId === project.id);
    if (project.status === 'complete' && abilityOf(project, commission) === 'series') await surfaceCommissionSeriesFinished(project);
    const made = await madeBy(project, commission, run);
    if (!made.length) return;
    await insertFinishedSketches(made.map(({ kind, mediaKey, title, about }) => ({
      kind, mediaKey, source: 'commission', sourceId: commission.id, runId: run?.id,
      title: title || trimToClause(about, TITLE_MAX) || commission.name, request: { premise: about ?? '' },
    })));
  } catch (err) {
    console.error(`❌ Commission ${project.commissionId}: the finished work of project ${project.id} did not reach the Ideas feed: ${err?.message || err}`);
  }
}
