/**
 * Music Video project index model (#10167): the card pill, version grouping, name filter and "recently
 * touched" order.
 *
 * Pure; the pill reuses the same stage / next-action / attention derivations as the project header so
 * a card and the header never disagree about whether a project needs the director.
 */
import { deriveStages, deriveNextAction, currentProductionRun } from './musicVideoStages.js';
import { deriveAttentionItems } from './musicVideoAttention.js';

const NEEDS_YOU_ACTIONS = new Set([
  'review-production', 'approve-cast-sets', 'resume-cast-sets', 'review-autonomous',
  'resume-autonomous', 'retry-autonomous', 'resume-production',
]);
const RUNNING_ACTIONS = new Set(['stop-production', 'busy', 'render-progress']);

/** Run state for a project card: `{ id, label, tone }` or null when idle. */
export function projectRunPill(project) {
  if (!project) return null;
  const interrupted = project.autonomousRun?.interrupted
    || project.castAndSets?.interrupted
    || currentProductionRun(project)?.interrupted;
  if (interrupted) return { id: 'interrupted', label: 'Interrupted', tone: 'warn' };
  const action = deriveNextAction(project);
  if (deriveAttentionItems(project).length > 0 || NEEDS_YOU_ACTIONS.has(action?.id)) {
    return { id: 'needs-you', label: 'Needs you', tone: 'warn' };
  }
  if (RUNNING_ACTIONS.has(action?.id) || project.status === 'rendering') {
    return { id: 'running', label: 'Running', tone: 'muted' };
  }
  if (deriveStages(project).stages.every((s) => s.optional || s.state === 'done')) {
    return { id: 'done', label: 'Done', tone: 'ok' };
  }
  return null;
}

const touched = (p) => Date.parse(p?.updatedAt || p?.createdAt) || 0;

/** Most recently updated first (created time breaks ties). */
export function compareMusicVideoProjectsRecentlyTouched(a, b) {
  return touched(b) - touched(a) || (Date.parse(b?.createdAt) || 0) - (Date.parse(a?.createdAt) || 0);
}

/**
 * Collapse forks under their root project. Returns `[{ rootId, versions }]`.
 * Groups keep the order their first project arrives in, so the server's `sort`
 * (and the order of any later page) decides the position; this does not
 * re-sort. `versions` is newest version number first. A name `query` keeps only
 * matching versions.
 */
export function groupMusicVideoProjects(projects, query = '') {
  const needle = String(query || '').trim().toLowerCase();
  const groups = new Map();
  for (const project of Array.isArray(projects) ? projects : []) {
    if (needle && !String(project.name || '').toLowerCase().includes(needle)) continue;
    const rootId = project.rootProjectId || project.id;
    if (!groups.has(rootId)) groups.set(rootId, []);
    groups.get(rootId).push(project);
  }
  return [...groups.entries()].map(([rootId, versions]) => ({
    rootId,
    versions: versions.sort((a, b) => (b.version || 1) - (a.version || 1) || compareMusicVideoProjectsRecentlyTouched(a, b)),
  }));
}

/**
 * Index of the version a card shows: the user's pick when it is still in the group, otherwise the most
 * recently edited version (the fork that was worked on last, not the highest number).
 */
export function shownMusicVideoVersionIndex(versions, pickedId) {
  const picked = versions.findIndex((v) => v.id === pickedId);
  if (picked >= 0) return picked;
  const latest = versions.reduce((best, v) => (!best || compareMusicVideoProjectsRecentlyTouched(v, best) < 0 ? v : best), null);
  return Math.max(0, versions.indexOf(latest));
}

/** Use a stable copy number when the human-readable labels still collide. */
export function distinctMusicVideoLabels(projects, labelFor) {
  const groups = new Map();
  for (const project of projects) {
    const label = labelFor(project);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(project.id);
  }
  const used = new Set(groups.keys());
  const labels = new Map();
  for (const [label, ids] of groups) {
    if (ids.length === 1) {
      labels.set(ids[0], label);
      continue;
    }
    let copy = 1;
    for (const id of ids.sort()) {
      let choice;
      do { choice = `${label} · Copy ${copy++}`; } while (used.has(choice));
      used.add(choice);
      labels.set(id, choice);
    }
  }
  return labels;
}

export function musicVideoVersionLabels(versions) {
  const counts = new Map();
  for (const { version } of versions) counts.set(version || 1, (counts.get(version || 1) ?? 0) + 1);
  return distinctMusicVideoLabels(versions, (project) => {
    const number = project.version || 1;
    return counts.get(number) > 1 && project.name?.trim() ? `v${number} · ${project.name.trim()}` : `v${number}`;
  });
}
