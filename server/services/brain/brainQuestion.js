/**
 * The Brain's one question a day, chosen without a model call, and what each answer writes.
 *
 * Kinds take turns by local day; within a kind the record that has waited longest comes first. Every answer
 * writes the record the question is about, which is what stops it returning; `undo-<answer>` writes that record
 * back, at any later time. The only state here is which question today has (`question` in the Brain settings),
 * so an answered day asks nothing more. "Not now" is the Review Queue's snooze.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { toUserDayKey } from '../../lib/activeDays.js';
import { DEVELOP_TARGETS } from '../../lib/brain/developTargets.js';
import { answersOf } from '../../lib/brain/questionAnswers.js';
import { goalTimeline } from '../../lib/goalTimeline.js';
import { isMusicVideoCompleted } from '../../lib/musicVideo/musicVideoSummary.js';
import { threadRefUrl } from '../../lib/threadRefKinds.js';
import { getPromptSuggestions } from '../autobiography.js';
import { setIngredientPayloadKey } from '../catalogDB/ingredients.js';
import { getGoals } from '../identity.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { listProjectFields } from '../musicVideo/projects/projects.js';
import { reviewEvents } from '../review.js';
import { listReviewQueueTriage } from '../reviewQueueTriageStore.js';
import { getUserTimezone, userLocalToday } from '../userTimezone.js';
import * as brainStorage from './brainStorage.js';
import { developIdea, undevelopIdea } from './developIdea.js';
import { allowIdeaMatch, proposeIdeaMatches, refuseIdeaMatch } from './ideaProjects.js';
import { listUndecidedIdeas } from './ideaSuggestions.js';
import { isLiveBrainRecord } from './storage/liveRecord.js';

const DAY_MS = 86_400_000;
const STALE_PROJECT_DAYS = 60;
const ACTION_KEY = 'brain.question:';

const kindOf = (questionId) => questionId.split(':')[0];
const time = (value) => Date.parse(value) || 0;

// Each reader resolves its kind's questions: `{ id: '<kind>:<ref>', since, title, summary, link }`.
const KINDS = {
  match: async () => (await proposeIdeaMatches()).map(({ ideaId, ideaTitle, ideaCreatedAt, target, project, reason }) => ({
    id: `match:${ideaId}:${target}:${project.id}`, since: ideaCreatedAt,
    title: `Did “${ideaTitle}” become “${project.name}”?`, summary: reason, link: { to: project.url, label: 'Open it' },
  })),

  project: async () => (await listStaleProjects()).map(({ id, name, nextAction, updatedAt, daysUntouched }) => ({
    id: `project:${id}`, since: updatedAt,
    title: `Still working on “${name}”?`,
    summary: `Untouched for ${daysUntouched} days.${nextAction ? ` Next was: ${nextAction}` : ''}`,
    link: { to: `/brain/memory/projects/${encodeURIComponent(id)}`, label: 'Open it' },
  })),

  idea: async () => (await listUndecidedIdeas()).map(({ source, title, excerpt, createdAt }) => ({
    id: `idea:${source.kind}:${source.id}`, since: createdAt, title: `Make something from “${title}”?`, summary: excerpt,
    link: { to: source.kind === 'brain.idea' ? threadRefUrl(source.kind, source.id) : `/catalog/idea/${encodeURIComponent(source.id)}`, label: 'Open it' },
  })),

  // A creative goal with a video finished on a later day than its last update.
  goal: async () => {
    const [{ goals }, videos, timezone] = await Promise.all([getGoals(), listProjectFields('ideaText'), getUserTimezone()]);
    const dayOf = (value) => toUserDayKey(value, timezone) ?? '';
    const finished = videos.filter(isMusicVideoCompleted).sort((a, b) => time(b.createdAt) - time(a.createdAt));
    return goals.filter((goal) => goal.status === 'active' && goal.category === 'creative').flatMap((goal) => {
      const { lastUpdateAt, createdAt } = goalTimeline(goal);
      const since = dayOf(lastUpdateAt ?? createdAt);
      const [latest, ...others] = finished.filter((video) => dayOf(video.createdAt) > since);
      if (!latest) return [];
      return [{
        id: `goal:${goal.id}`, since, title: `Any news on “${goal.title}”?`,
        summary: `Since your last check-in you made “${latest.name}”${others.length ? ` and ${others.length} more` : ''}.`,
        link: { to: threadRefUrl('goal', goal.id), label: 'Update progress' },
      }];
    });
  },

  autobiography: async () => (await isInstanceFeatureEnabled('autobiography') ? await getPromptSuggestions(1) : []).map(({ id, text }) => ({
    id: `autobiography:${id}`, title: text, summary: 'A story only you can tell.', link: { to: `/digital-twin/autobiography?prompt=${encodeURIComponent(id)}`, label: 'Write' },
  })),
};

const setStatus = (type, status) => (id) => brainStorage.updateWith(type, id, () => ({ status }));
// A dropped idea is a done one. A Catalog note has no status of its own; its writes do not announce a queue change.
const setIdeaStatus = (status) => async (kind, id) => {
  if (kind === 'brain.idea') return setStatus('ideas', status)(id);
  const note = await setIngredientPayloadKey(id, 'status', status === 'done' ? status : null);
  if (note) reviewEvents.emit('queue:changed');
  return note;
};
const APPLY = {
  match: {
    link: (ideaId, target, projectId) => developIdea({ source: { kind: 'brain.idea', id: ideaId }, target, targetId: projectId }),
    'undo-link': (ideaId, target, projectId) => undevelopIdea({ source: { kind: 'brain.idea', id: ideaId }, ref: { kind: DEVELOP_TARGETS[target]?.refKind, id: projectId } }),
    'not-this': (ideaId, _target, projectId) => refuseIdeaMatch(ideaId, projectId),
    'undo-not-this': (ideaId, _target, projectId) => allowIdeaMatch(ideaId, projectId),
  },
  project: {
    // Writing the record as it is moves `updatedAt`, so it is not stale for another 60 days.
    keep: (id) => brainStorage.updateWith('projects', id, () => ({})),
    someday: setStatus('projects', 'someday'),
    done: setStatus('projects', 'done'),
    'undo-someday': setStatus('projects', 'active'),
    'undo-done': setStatus('projects', 'active'),
  },
  idea: { drop: setIdeaStatus('done'), 'undo-drop': setIdeaStatus('active') },
};

/** Active projects nobody has touched for 60 days, longest first: `[{ id, name, nextAction, updatedAt, daysUntouched }]`. */
export async function listStaleProjects(now = Date.now()) {
  return (await brainStorage.getProjects())
    .filter((project) => isLiveBrainRecord(project) && (project.status ?? 'active') === 'active')
    .map(({ id, name, nextAction, updatedAt }) => ({ id, name, nextAction, updatedAt, daysUntouched: Math.floor((now - time(updatedAt)) / DAY_MS) }))
    .filter(({ daysUntouched }) => daysUntouched >= STALE_PROJECT_DAYS)
    .sort((a, b) => b.daysUntouched - a.daysUntouched);
}

/** Today's question from each kind's questions: kinds with one left take turns by day, longest waiting first. */
export function pickQuestion(byKind, day, skipped = new Set()) {
  const open = byKind.map((questions) => questions.filter(({ id }) => !skipped.has(id))).filter((questions) => questions.length);
  if (!open.length) return null;
  return open[day % open.length].reduce((oldest, next) => (time(next.since) < time(oldest.since) ? next : oldest));
}

async function skippedQuestionIds() {
  const entries = await listReviewQueueTriage();
  return new Set(entries.filter(({ actionKey, dismissed, snoozedUntil }) => actionKey.startsWith(ACTION_KEY) && (dismissed || time(snoozedUntil) > Date.now()))
    .map(({ actionKey }) => actionKey.slice(ACTION_KEY.length)));
}

/** Today's question with its `answers: [{ id, label }]`, or null once it is answered, put off, or there is nothing to ask. */
export async function getDailyQuestion() {
  const today = await userLocalToday();
  const [{ question: asked }, skipped] = await Promise.all([brainStorage.loadMeta(), skippedQuestionIds()]);
  let question;
  if (asked?.day === today) {
    question = skipped.has(asked.id) ? null : (await KINDS[kindOf(asked.id)]()).find(({ id }) => id === asked.id);
  } else {
    question = pickQuestion(await Promise.all(Object.values(KINDS).map((read) => read())), Date.parse(today) / DAY_MS, skipped);
    if (question) await brainStorage.updateMeta({ question: { day: today, id: question.id } });
  }
  return question ? { ...question, answers: answersOf(kindOf(question.id)) } : null;
}

/** Write one answer, or its `undo-<answer>`, to the record the question (`<kind>:<ref>`) is about. Resolves null when that record is gone. */
export async function answerQuestion(questionId, answer) {
  const [kind, ...ref] = questionId.split(':');
  const apply = APPLY[kind]?.[answer];
  if (!apply) throw new ServerError(`"${answer}" does not answer this question`, { status: 400, code: 'BAD_REQUEST' });
  return apply(...ref);
}
