/**
 * Which ideas already became a project: the ones a thread links, and proposed matches for the rest.
 *
 * A Brain thread that references an idea and a Film work, Music Video, Storyboard or Story Builder story is
 * the link (`developIdea` writes it). For an open idea without one, `proposeIdeaMatches` compares its text with
 * every Music Video and Writers Room work and names the best candidate with its reason. Nothing is linked until
 * the user says so; "Not this" is remembered on the idea as `notDevelopedAs: [projectId]` (a Music Video's first
 * version, so deleting a version keeps the refusal). The field is server-managed, federates with the idea and
 * cannot be cleared by its edit form.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { DEVELOP_TARGETS, PLAN_SCENES_ACTION, isDevelopedRef } from '../../lib/brain/developTargets.js';
import { matchIdeasToProjects } from '../../lib/brain/ideaProjectMatch.js';
import { isMusicVideoCompleted } from '../../lib/musicVideo/musicVideoSummary.js';
import { autonomousRunHoldsIdea } from '../../lib/musicVideo/musicVideoAutonomous.js';
import { canonicalThreadRefKind, threadRefUrl } from '../../lib/threadRefKinds.js';
import { getProjectSummariesByIds, listProjectFields } from '../musicVideo/projects/projects.js';
import { resolveThreadRefsBatch } from '../threadRefs.js';
import { listTrackSearchRows } from '../tracks/index.js';
import { getWork, listWorks } from '../writersRoom/local.js';
import { readScriptText } from '../writersRoom/search/scriptText.js';
import * as brainStorage from './brainStorage.js';
import { isLiveBrainRecord } from './storage/liveRecord.js';

const IDEA_REF_KINDS = new Set(['brain.idea', 'catalog.ingredient']);
const FINISHED_WORK_STATUSES = new Set(['complete', 'archived']);

export const ideaKey = (kind, id) => `${kind}:${id}`;

/** An idea that is still open: live, and not marked done. */
export const isOpenIdea = (idea) => isLiveBrainRecord(idea) && idea.status !== 'done';

/** `ideaKey`s of every Brain and Catalog idea a thread links to a project that still exists. */
export async function developedIdeaKeys() {
  const links = (await brainStorage.getThreadListRows())
    .map(({ refs }) => ({
      ideas: (refs || []).filter((ref) => IDEA_REF_KINDS.has(canonicalThreadRefKind(ref?.kind))),
      projects: (refs || []).filter(isDevelopedRef),
    }))
    .filter(({ ideas, projects }) => ideas.length && projects.length);
  const resolved = await resolveThreadRefsBatch(links.map(({ projects }) => projects));
  return new Set(links.filter((_, index) => resolved[index].some((ref) => ref.resolved))
    .flatMap(({ ideas }) => ideas.map((ref) => ideaKey(canonicalThreadRefKind(ref.kind), ref.id))));
}

/** The next action an existing project leaves for the user; '' when it is finished, or an autonomous run is making it and asks for what it needs. */
export async function remainingAction(target, id) {
  const { nextAction } = DEVELOP_TARGETS[target];
  if (target === 'screenplay') return FINISHED_WORK_STATUSES.has((await getWork(id)).status) ? '' : nextAction;
  if (target !== 'music-video') return nextAction;
  const [project] = await getProjectSummariesByIds([id]);
  if (isMusicVideoCompleted(project) || autonomousRunHoldsIdea(project?.autonomousRun?.status)) return '';
  return project?.trackId || project?.uploadedAudioFilename ? PLAN_SCENES_ACTION : nextAction;
}

// A run that failed or was stopped gave its idea back, and its project still holds the idea's words. Until
// someone finishes that video, it is not what the idea became.
const gaveIdeaBack = (video) => !!video.runStatus && !autonomousRunHoldsIdea(video.runStatus) && !isMusicVideoCompleted(video);

// Finished before unfinished, then newest: the order equal matches are offered in. Versions of one
// Music Video are one candidate (`family`), so refusing one refuses them all.
async function listCandidateProjects() {
  const [videos, tracks, works] = await Promise.all([listProjectFields('ideaText'), listTrackSearchRows(), listWorks()]);
  const trackById = new Map(tracks.map((track) => [track.id, track]));
  const candidates = videos.filter((video) => !gaveIdeaBack(video)).map((video) => {
    const track = trackById.get(video.trackId);
    return {
      kind: 'music-video', target: 'music-video', id: video.id, name: video.name, family: video.rootProjectId || video.id, createdAt: video.createdAt,
      finished: isMusicVideoCompleted(video), url: threadRefUrl('music-video', video.id),
      texts: [video.prompt, video.description, video.lyrics, track?.title, track?.lyrics].filter(Boolean),
    };
  });
  for (const work of works) {
    candidates.push({
      kind: 'work', target: 'screenplay', id: work.id, name: work.title, family: work.id, createdAt: work.createdAt,
      finished: FINISHED_WORK_STATUSES.has(work.status), url: threadRefUrl('work', work.id, { workKind: work.kind }),
      texts: [await readScriptText(work)],
    });
  }
  return candidates.sort((a, b) => Number(b.finished) - Number(a.finished) || String(b.createdAt).localeCompare(String(a.createdAt)));
}

const reasonFor = ({ quote, name }) => {
  if (quote) return `Both say “${quote}”`;
  return name.same ? 'The names are the same' : `Both names have ${name.words.map((word) => `“${word}”`).join(' and ')}`;
};

/**
 * The best candidate for each open, undeveloped idea that has one:
 * `{ ideaId, ideaTitle, ideaCreatedAt, target, project: { kind, id, name, url }, reason }`.
 */
export async function proposeIdeaMatches({ ideas, developed } = {}) {
  const [allIdeas, developedKeys] = await Promise.all([ideas ?? brainStorage.getIdeas(), developed ?? developedIdeaKeys()]);
  const open = new Map(allIdeas.filter((idea) => isOpenIdea(idea) && !developedKeys.has(ideaKey('brain.idea', idea.id))).map((idea) => [idea.id, idea]));
  if (!open.size) return [];
  const projects = await listCandidateProjects();
  const familyOf = new Map(projects.map(({ id, family }) => [id, family]));
  const best = new Map();
  for (const match of matchIdeasToProjects([...open.values()], projects)) {
    const idea = open.get(match.ideaId);
    const refused = (idea.notDevelopedAs || []).some((id) => (familyOf.get(id) ?? id) === match.project.family);
    if (refused || best.has(idea.id)) continue;
    const { kind, id, name, url, target } = match.project;
    best.set(idea.id, { ideaId: idea.id, ideaTitle: idea.title, ideaCreatedAt: idea.createdAt, target, project: { kind, id, name, url }, reason: reasonFor(match) });
  }
  return [...best.values()];
}

// The first version of a Music Video; the id itself for a work, a first version or a project that is gone.
const familyIdOf = async (projectId) => (await getProjectSummariesByIds([projectId]))[0]?.rootProjectId || projectId;

/** "Not this": never propose this project (or another version of it) for the idea again. */
export async function refuseIdeaMatch(ideaId, projectId) {
  const family = await familyIdOf(projectId);
  const idea = await brainStorage.updateWith('ideas', ideaId, (fresh) => ({ notDevelopedAs: [...new Set([...(fresh.notDevelopedAs || []), family])] }));
  if (!idea) throw new ServerError('Idea not found', { status: 404, code: 'NOT_FOUND' });
  return idea;
}

/** Take "Not this" back: the project may be proposed again. */
export async function allowIdeaMatch(ideaId, projectId) {
  const family = await familyIdOf(projectId);
  const idea = await brainStorage.updateWith('ideas', ideaId, (fresh) => ({ notDevelopedAs: (fresh.notDevelopedAs || []).filter((id) => id !== family && id !== projectId) }));
  if (!idea) throw new ServerError('Idea not found', { status: 404, code: 'NOT_FOUND' });
  return idea;
}
