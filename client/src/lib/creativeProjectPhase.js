/**
 * One phase vocabulary over every creative suite's projects, for the dashboard's Continue card.
 *
 * Each suite keeps its own statuses; this maps them to `waiting-on-you | active | done | parked`. It also orders
 * the projects and finds the page each one was left on (`creativeResumePath`).
 */

import { MUSIC_VIDEO_STAGES } from './musicVideoStageProgress.js';
import { STEPS, isStorySessionComplete } from './storyBuilderSteps.js';
import { isThreadOverdue, threadNextLine } from './brainThreads.js';
import { canonicalThreadRefKind, threadRefUrl } from './threadRefKinds.js';
import { filmLibrarySummary } from './filmLibrarySummary.js';
import { RECENT_KEY, recentNavIdentity } from './navWorkingSet.js';
import { safeReadJsonStorage } from './safeStorage.js';

export const CREATIVE_SUITES = Object.freeze({
  'music-video': 'Music Video',
  film: 'Film',
  'creative-director': 'Creative Director',
  'pipeline-issue': 'Pipeline issue',
  'code-animation': 'Code Animation',
  'story-builder': 'Story Builder',
  storyboard: 'Storyboard',
  'mood-board': 'Mood board',
  daw: 'Music',
});

/** What each source's list holds, for "Could not load ..." copy. */
export const CREATIVE_SOURCE_LISTS = Object.freeze({
  'music-video': 'Music Video projects',
  film: 'Film projects',
  'creative-director': 'Creative Director projects',
  'pipeline-issue': 'Pipeline issues',
  'code-animation': 'Code Animation films',
  'story-builder': 'Story Builder stories',
  storyboard: 'Storyboards',
  'mood-board': 'Mood boards',
  daw: 'DAW projects',
});

/** The Brain thread ref kind each source's records are attached under (`server/lib/threadRefKinds.js`); DAW projects have none. */
const CREATIVE_THREAD_KINDS = Object.freeze({
  'music-video': 'music-video',
  film: 'work',
  'creative-director': 'creative-director',
  'pipeline-issue': 'issue',
  'code-animation': 'code-animation-film',
  'story-builder': 'story-builder',
  storyboard: 'storyboard',
  'mood-board': 'mood-board',
});

// Pipeline issue status (`ISSUE_STATUSES` on the server): a draft or running issue is being worked, a needs-review one waits on the user.
const PIPELINE_ISSUE_LABELS = Object.freeze({ draft: 'Draft', running: 'Running', 'needs-review': 'Needs review', shipped: 'Shipped' });

const STATUS_LABELS = Object.freeze({
  idea: 'Idea', drafting: 'Drafting', revision: 'Revision', adaptation: 'Adaptation', rendering: 'Rendering',
  draft: 'Draft', planning: 'Planning', stitching: 'Stitching', paused: 'Paused', failed: 'Failed',
  complete: 'Complete', archived: 'Archived',
});

// The accept write stamps updatedAt a moment after acceptedAt; an edit later than this settle window is what brings a finished film back.
const ACCEPT_SETTLE_MS = 10_000;
const editedSinceFinish = (project) => Date.parse(project.updatedAt) - Date.parse(project.finishedAt) > ACCEPT_SETTLE_MS;

/** Phase of one project summary from `suite` (a `CREATIVE_SUITES` key). */
export function creativeProjectPhase(suite, project) {
  if (suite === 'pipeline-issue') {
    if (project?.status === 'shipped') return 'done';
    return project?.status === 'needs-review' ? 'waiting-on-you' : 'active';
  }
  // These have no status: each is in flight until the user removes it.
  if (['storyboard', 'mood-board', 'daw'].includes(suite)) return 'active';
  // A film has no status of its own: it is in flight until the user removes it, or until its accepted final is edited away from.
  if (suite === 'code-animation') return project?.finished === true && !editedSinceFinish(project) ? 'done' : 'active';
  if (suite === 'story-builder') {
    if (isStorySessionComplete(project)) return 'done';
    // A step that was generated or imported waits for the user to review and lock it.
    return project?.steps?.[project?.currentStep]?.status === 'ready' ? 'waiting-on-you' : 'active';
  }
  if (suite === 'music-video') {
    if (project?.libraryArchived === true) return 'parked';
    if (project?.isCompleted === true) return 'done';
    // An interrupted run is stalled until the user resumes it, so it is theirs to act on.
    return project?.runAwaiting === true || project?.runInterrupted === true ? 'waiting-on-you' : 'active';
  }
  const status = project?.status;
  if (status === 'archived') return 'parked';
  if (status === 'complete') return 'done';
  if (suite === 'creative-director' && (status === 'paused' || status === 'failed')) return 'waiting-on-you';
  return 'active';
}

/** The stage (Music Video) or status (Film, Creative Director) word a row shows. */
export function creativeProjectStatusLabel(suite, project) {
  if (suite === 'music-video') {
    const stage = MUSIC_VIDEO_STAGES.find((s) => s.id === project?.stage)?.label || null;
    if (project?.runInterrupted !== true) return stage;
    return stage ? `Run interrupted · ${stage}` : 'Run interrupted';
  }
  if (suite === 'pipeline-issue') return PIPELINE_ISSUE_LABELS[project?.status] || project?.status || null;
  if (suite === 'code-animation') return null;
  if (suite === 'story-builder') return STEPS.find((step) => step.id === project?.currentStep)?.label || null;
  return STATUS_LABELS[project?.status] || project?.status || null;
}

/** Route of the project's own page. */
export function creativeProjectPath(suite, project) {
  const id = encodeURIComponent(project.id);
  if (suite === 'pipeline-issue') return threadRefUrl('issue', project.id);
  if (suite === 'code-animation') return threadRefUrl('code-animation-film', project.id);
  if (suite === 'story-builder') return threadRefUrl('story-builder', project.id);
  if (suite === 'storyboard') return threadRefUrl('storyboard', project.id);
  if (suite === 'mood-board') return `/mood-boards/${id}`;
  if (suite === 'daw') return `/music/daw/${id}`;
  if (suite === 'film') return `/film/${id}`;
  if (suite === 'creative-director') return `/creative-director/${id}/overview`;
  const stage = MUSIC_VIDEO_STAGES.some((s) => s.id === project.stage) ? `/${project.stage}` : '';
  return `/music-video/${id}${stage}`;
}

/** Where this browser was last: the sidebar's Recent paths, newest first, and the Film workspace's last shot. */
export function readCreativeVisits() {
  const recent = safeReadJsonStorage(RECENT_KEY, []);
  return {
    recent: Array.isArray(recent) ? recent.filter((path) => typeof path === 'string') : [],
    lastShot: safeReadJsonStorage('film.lastShot', null),
  };
}

const recordIdentity = (suite, project) => recentNavIdentity(creativeProjectPath(suite, project));

const visitIndex = (suite, project, visits) => {
  const identity = recordIdentity(suite, project);
  return visits.recent.findIndex((path) => recentNavIdentity(path) === identity);
};

/** Whether Recent names a record of this kind that `projects` does not hold, such as an old board opened but not edited. */
export function missesVisit(suite, projects, visits) {
  const route = recordIdentity(suite, { id: '-' }).slice(0, -1);
  const held = new Set(projects.map((project) => recordIdentity(suite, project)));
  return visits.recent.map(recentNavIdentity).some((identity) => identity.startsWith(route) && !held.has(identity));
}

/** The page this project was last left on: its stage, shot or tab in Recent, else the project's own page. */
export function creativeResumePath(suite, project, visits) {
  const visited = visits.recent[visitIndex(suite, project, visits)];
  const { work, draft, shot } = visits.lastShot || {};
  // The Film board keeps its shot out of Recent, so the saved shot wins unless the script was the last page.
  if (suite === 'film' && shot && work === project.id && draft === project.activeDraftVersionId && !visited?.includes('/script')) {
    return `/film/${encodeURIComponent(project.id)}/shot/${encodeURIComponent(shot)}`;
  }
  return visited || creativeProjectPath(suite, project);
}

const timeOf = (project) => Date.parse(project?.updatedAt) || 0;

const threadKey = (kind, id) => `${canonicalThreadRefKind(kind)}:${id}`;

/**
 * Open and waiting threads indexed by `refKind:refId`. A record keeps the first thread in the server's order
 * (pinned, soonest due), except that an overdue thread always wins so the row can flag it.
 */
export function indexThreadsByRecord(threads, now = Date.now()) {
  const byRecord = new Map();
  for (const thread of Array.isArray(threads) ? threads : []) {
    for (const ref of Array.isArray(thread?.refs) ? thread.refs : []) {
      const key = threadKey(ref?.kind, ref?.id);
      const held = byRecord.get(key);
      if (!held || (!isThreadOverdue(held, now) && isThreadOverdue(thread, now))) byRecord.set(key, thread);
    }
  }
  return byRecord;
}

/** The thread holding a project's next step, or null; `index` is null while threads are unavailable. */
export const threadForProject = (index, suite, project) => index?.get(threadKey(CREATIVE_THREAD_KINDS[suite], project.id)) || null;

/** The "Next: ..." text of a thread: its next action or blocker, else the thread's own title. */
export const creativeNextStepText = (thread) => threadNextLine(thread) || thread?.title || '';

const pinned = (row) => (row.thread?.pinned === true ? 1 : 0);
const newestFirst = (a, b) => timeOf(b.project) - timeOf(a.project);

/**
 * Rows for the dashboard: done and parked projects dropped, pinned threads first, then the newest update.
 * `waiting` marks a row that needs the user (its phase, or an overdue thread) and does not move it.
 * `threads` is the `indexThreadsByRecord` index.
 */
export function buildCreativeRows(sources, threads = null, now = Date.now()) {
  const rows = [];
  for (const [suite, projects] of Object.entries(sources)) {
    for (const project of projects || []) {
      const phase = creativeProjectPhase(suite, project);
      if (phase === 'done' || phase === 'parked') continue;
      const thread = threadForProject(threads, suite, project);
      rows.push({ suite, project, thread, waiting: phase === 'waiting-on-you' || isThreadOverdue(thread, now) });
    }
  }
  return rows.sort((a, b) => pinned(b) - pinned(a) || newestFirst(a, b));
}

/**
 * The `count` rows to show first, in their own order. One kind takes at most `perKind` of them while other kinds
 * have rows left, so a run of quick sketches cannot fill the page. Pinned rows always count and are never held back.
 */
export function pickFirstRows(rows, count, perKind) {
  const taken = {};
  const [first, held] = [[], []];
  for (const row of rows) {
    const used = taken[row.suite] || 0;
    if (!pinned(row) && used >= perKind) held.push(row);
    else { taken[row.suite] = used + 1; first.push(row); }
  }
  const shown = new Set([...first, ...held].slice(0, count));
  return rows.filter((row) => shown.has(row));
}

/** The row to continue with: the one opened most recently in this browser, else the newest update. */
export function pickContinueRow(rows, visits) {
  const visited = rows.map((row) => ({ row, at: visitIndex(row.suite, row.project, visits) })).filter(({ at }) => at >= 0);
  if (visited.length > 0) return visited.reduce((best, item) => (item.at < best.at ? item : best)).row;
  return rows.toSorted(newestFirst)[0] || null;
}

/** A Film row's poster and progress line from its saved summary; null for a work without one. */
export function creativeFilmGlance(project) {
  const film = filmLibrarySummary(project?.film);
  return film ? { poster: film.picture, detail: film.detail } : null;
}
