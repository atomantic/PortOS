/**
 * One phase vocabulary over Music Video, Film and Creative Director.
 *
 * Each suite keeps its own statuses; this maps them to `waiting-on-you |
 * active | done | parked` for the dashboard.
 */

import { MUSIC_VIDEO_STAGES } from './musicVideoStageProgress.js';
import { filmLibrarySummary } from './filmLibrarySummary.js';

export const CREATIVE_SUITES = Object.freeze({
  'music-video': 'Music Video',
  film: 'Film',
  'creative-director': 'Creative Director',
});

const STATUS_LABELS = Object.freeze({
  idea: 'Idea', drafting: 'Drafting', revision: 'Revision', adaptation: 'Adaptation', rendering: 'Rendering',
  draft: 'Draft', planning: 'Planning', stitching: 'Stitching', paused: 'Paused', failed: 'Failed',
  complete: 'Complete', archived: 'Archived',
});

/** Phase of one project summary from `suite`: 'music-video', 'film' or 'creative-director'. */
export function creativeProjectPhase(suite, project) {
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
  return STATUS_LABELS[project?.status] || project?.status || null;
}

/** Route of the project's own page. */
export function creativeProjectPath(suite, project) {
  const id = encodeURIComponent(project.id);
  if (suite === 'film') return `/film/${id}`;
  if (suite === 'creative-director') return `/creative-director/${id}/overview`;
  const stage = MUSIC_VIDEO_STAGES.some((s) => s.id === project.stage) ? `/${project.stage}` : '';
  return `/music-video/${id}${stage}`;
}

const timeOf = (project) => Date.parse(project?.updatedAt) || 0;

/**
 * Rows for the dashboard: done and parked projects dropped, waiting-on-you
 * first, then newest update first.
 */
export function buildCreativeRows(sources) {
  const rows = [];
  for (const [suite, projects] of Object.entries(sources)) {
    for (const project of projects || []) {
      const phase = creativeProjectPhase(suite, project);
      if (phase === 'done' || phase === 'parked') continue;
      rows.push({ suite, project, phase });
    }
  }
  return rows.sort((a, b) => (b.phase === 'waiting-on-you') - (a.phase === 'waiting-on-you') || timeOf(b.project) - timeOf(a.project));
}

/** A Film row's poster and progress line from its saved summary; null for a work without one. */
export function creativeFilmGlance(project) {
  const film = filmLibrarySummary(project?.film);
  return film ? { poster: film.poster, detail: film.detail } : null;
}
