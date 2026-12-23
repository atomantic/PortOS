/**
 * Scheduled handler `music-video-autopilot` — turn one Brain idea into a fully
 * autonomous music video per run.
 *
 * PROGRAMMATIC: no agent is spawned. Each run picks the OLDEST active Brain idea
 * that is not a project yet (optionally limited to ideas carrying one of
 * `ideaTags`), then starts the same autonomous run the Music Video page's
 * "Autonomous" entry point starts: creative brief → lyrics → mood board → Suno
 * song → analysis → production. The task's `taskMetadata.musicVideoAutopilot`
 * carries the run settings (tools, per-tool models, budget, limits, checkpoints,
 * LLM) — see `normalizeAutopilotParams` in `lib/musicVideo/musicVideoAutonomous.js`.
 *
 * It declines (never queues a second one) while a previous autonomous run is
 * still live, so a slow Suno login or a long production cannot pile up videos.
 * An idea is a project once a thread links it to one (each run here adds that link),
 * and is left alone while a video or film that looks like it waits for the user's
 * Link or Not this. A run that failed keeps its idea: resume it from its project, or
 * delete that project to free the idea.
 *
 * `countPending` is side-effect free and makes no provider call.
 */

import { isDeepStrictEqual } from 'node:util';
import { autopilotStandingGrantSchema } from '../../lib/musicVideo/routeValidation/autopilot.js';
import { getIdeas } from '../brain/brainStorage.js';
import { listProjects } from '../musicVideo/projects/projects.js';
import { developedIdeaKeys, ideaKey, proposeIdeaMatches } from '../brain/ideaProjects.js';
import { AUTONOMOUS_LIVE_STATUSES, autonomousAttentionLink, describeAutonomousWait, ideaToPrompt, normalizeAutopilotParams, pickBrainIdea } from '../../lib/musicVideo/musicVideoAutonomous.js';

const USED_STATUSES = new Set([...AUTONOMOUS_LIVE_STATUSES, 'completed']);

/** Ideas an earlier run turned into a video (runs from before the link existed), and whether a run is still live. */
function priorRuns(projects) {
  const usedIdeaIds = [];
  let live = null;
  for (const project of projects || []) {
    const run = project?.autonomousRun;
    if (!run || project.deleted) continue;
    if (run.brief?.origin?.ideaId && USED_STATUSES.has(run.status)) usedIdeaIds.push(run.brief.origin.ideaId);
    if (run.brief?.origin?.kind === 'schedule' && AUTONOMOUS_LIVE_STATUSES.includes(run.status)) live = project;
  }
  return { usedIdeaIds, live };
}

/** The live project this task is waiting on, named for the task result and the Schedule card. */
const blockingOf = (project) => ({
  projectId: project.id,
  name: project.name,
  status: project.autonomousRun.status,
  link: autonomousAttentionLink(project.id, project.autonomousRun),
  summary: describeAutonomousWait(project.name, project.autonomousRun),
});

async function inspect(params) {
  const settings = normalizeAutopilotParams(params?.musicVideoAutopilot) || normalizeAutopilotParams({});
  const [ideas, projects, developed] = await Promise.all([getIdeas(), listProjects(), developedIdeaKeys()]);
  const { usedIdeaIds, live } = priorRuns(projects);
  const undeveloped = ideas.filter(({ id }) => !developed.has(ideaKey('brain.idea', id)));
  const lookMade = await proposeIdeaMatches({ ideas: undeveloped, developed });
  const idea = pickBrainIdea(undeveloped, { usedIdeaIds: [...usedIdeaIds, ...lookMade.map(({ ideaId }) => ideaId)], tags: settings.ideaTags });
  return { settings, idea, live };
}

export async function countPending({ params } = {}) {
  const { idea, live } = await inspect(params);
  if (live) return { count: 0, detail: `waiting on ${blockingOf(live).summary}`, blocking: blockingOf(live) };
  return { count: idea ? 1 : 0, detail: idea ? `Next idea: ${idea.title}` : 'No unused active Brain ideas' };
}

async function readApprovalGrant(settings) {
  if (!settings.autoApprove.length && !settings.orchestrator) return null;
  // Maintenance/quota jobs can override params. Read the grant from the
  // current schedule and bind it to its saved settings (including budget and
  // review pins), so an override or a stale dispatch cannot borrow authority.
  const { loadSchedule } = await import('../taskScheduleStore.js');
  const schedule = await loadSchedule();
  const saved = schedule.tasks['music-video-autopilot']?.taskMetadata?.musicVideoAutopilot;
  const grant = autopilotStandingGrantSchema.safeParse(saved?.standingGrant);
  return grant.success && isDeepStrictEqual(settings, normalizeAutopilotParams(saved)) ? grant.data : null;
}

let dispatching = false;

export async function run({ params } = {}) {
  if (dispatching) return { dispatched: false, reason: 'an autonomous music video is already starting' };
  dispatching = true;
  try {
    return await startFromBrainIdea(params);
  } finally {
    dispatching = false;
  }
}

async function startFromBrainIdea(params) {
  const { settings, idea, live } = await inspect(params);
  if (live) {
    const blocking = blockingOf(live);
    return { dispatched: false, reason: `waiting on a previous autonomous music video: ${blocking.summary}`, blocking };
  }
  if (!idea) return { dispatched: false, reason: 'no unused active Brain ideas to turn into a music video' };
  const { ideaTags: _ideaTags, autoApprove, orchestrator, ...runSettings } = settings;
  const { startAutonomousVideo } = await import('../musicVideo/autonomous/autonomousService.js');
  const grant = await readApprovalGrant(settings);
  const { project } = await startAutonomousVideo({
    ...runSettings,
    autoApprove: grant ? autoApprove : [],
    ...(grant && orchestrator ? { orchestrator } : {}),
    // The LLM pin is stored as `llm` on the normalized settings; the start
    // request takes it as providerId/model/effort.
    providerId: settings.llm?.providerId,
    model: settings.llm?.model || undefined,
    effort: settings.llm?.effort || undefined,
    prompt: ideaToPrompt(idea),
    origin: { kind: 'schedule', ideaId: idea.id, ideaTitle: idea.title },
  }, { autoApproveAuthorized: grant ? { kind: 'schedule', ...grant } : false });
  const { developIdea } = await import('../brain/developIdea.js');
  await developIdea({ source: { kind: 'brain.idea', id: idea.id }, target: 'music-video', targetId: project.id });
  return { dispatched: true, summary: `Started music video "${project.name}" from Brain idea "${idea.title}"` };
}
