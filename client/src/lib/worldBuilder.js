/** World Builder's page helpers: tabs and paths, who does which job, when a scene run can start, and what is typed but not saved. */
import { ROLE_FOR_RUN_KIND, WORLD_ROLES } from '../../../server/lib/worldBuilder/worldRoles.js';
import { boardChoiceFromRecord } from './styleSourceChoice.js';

export { WORLD_ROLES };

export const WORLD_PROJECT_EVENTS = ['world-project:changed'];

/** World Builder's workspace tabs. */
export const WORLD_BUILDER_TABS = [
  { id: 'assets', label: 'Assets' },
  { id: 'scene', label: 'Scene' },
  { id: 'direct', label: 'Camera and light' },
  { id: 'runs', label: 'Activity' },
  { id: 'settings', label: 'Settings' },
];

// Runs that rewrite the scene's world.json or render its film: the server runs one at a time per world.
export const SCENE_RUN_KINDS = new Set(['assemble', 'animate', 'direct', 'film']);
export const isRunActive = (run) => run.status === 'running' || run.status === 'queued';
/** Whether a run is assembling, animating, directing or rendering the world's scene. */
export const isSceneBusy = (project) => (project.runs || []).some((run) => SCENE_RUN_KINDS.has(run.kind) && isRunActive(run));

export const BLENDER_NOT_READY = 'Blender is not ready on this machine.';
/** Why Assemble, Animate and Direct cannot start on this scene whatever else runs, or null. */
export const sceneRunBlocker = (project, scene) => {
  if (!project.tool?.ready) return BLENDER_NOT_READY;
  return scene?.starter?.edited?.length ? 'Someone edited the scene\'s own code. Choose "Use PortOS\'s version" at the top of the Scene page first.' : null;
};

/** The scene film's page: its renders, player and files. */
export const sceneFilmPath = (filmId) => `/code-animation/production/films/${encodeURIComponent(filmId)}`;

/** The light presets the scene kit knows (server/lib/worldBuilder/sceneDirection.js). */
export const LIGHT_MOODS = [
  ['daylight', 'Daylight'], ['warm_desk_lamp', 'Warm desk lamp'], ['dusk', 'Dusk'], ['noir', 'Noir'], ['studio', 'Studio'],
];

export const worldProjectPath = (id, tab) => `/world-builder/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`;

/** The job a run did, such as "Modeling". */
export function runJob(run) {
  if (run.redraw) return `Drawing the ${run.redraw} view`;
  if (run.kind === 'film') return run.final ? 'Final video' : 'Preview';
  return WORLD_ROLES[ROLE_FOR_RUN_KIND[run.kind]].label;
}

/** A picked AI as the server takes it, or null for none. A blank model or effort is the provider's default. */
export const agentBody = (picked) => (picked?.providerId
  ? { providerId: picked.providerId, model: picked.model || null, effort: picked.effort || null } : null);

/** An AI in a few words, such as "Codex CLI, gpt-x, high effort". */
export const agentText = ({ providerName, providerId, model, effort }) =>
  [providerName || providerId, model, effort && `${effort} effort`].filter(Boolean).join(', ');

const SOURCE_LABELS = { role: 'Chosen for this job', world: 'World\'s AI', active: 'Active provider' };
/** Who does a job when nothing is picked, from the project's `agents`, such as "Active provider: Codex CLI". */
export const blankAgentLabel = (agent) => (agent.source ? `${SOURCE_LABELS[agent.source]}: ${agent.providerName}` : 'Nobody yet');

/** The jobs nobody can do now, by role. */
export const blockedJobs = ({ agents }) => Object.keys(WORLD_ROLES).filter((role) => agents[role].error);

// Runs whose result the "Checking" job looks at.
const CHECKED_RUNS = new Set(['prepare', 'build', 'rig', 'assemble', 'animate', 'direct']);
/** Why nobody can do a run of `kind`, or null. `override` is the AI picked for this run alone, which does its main job. */
export const runRoleProblem = ({ agents }, kind, override = null) =>
  (override ? null : agents[ROLE_FOR_RUN_KIND[kind]].error) || (CHECKED_RUNS.has(kind) && agents.reviewer.error) || null;

/** Who does the jobs now in one line, the AI with the most jobs last: "Modeling: Codex CLI. All other jobs: Claude Code". */
export function workSummary(agents) {
  const jobs = Object.keys(WORLD_ROLES);
  const byAgent = Map.groupBy(jobs.filter((job) => agents[job].source), (job) => agentText(agents[job]));
  const groups = [...byAgent].sort(([, a], [, b]) => a.length - b.length);
  return groups.map(([who, done], i) => {
    if (done.length === jobs.length) return `Every job: ${who}`;
    return `${i === groups.length - 1 ? 'All other jobs' : done.map((job) => WORLD_ROLES[job].label).join(', ')}: ${who}`;
  }).join('. ');
}

/** A rig's action as people say it: "look up" for `look_up`. */
export const actionWords = (id) => id.replaceAll('_', ' ');
/** What a model can do, as a list in a sentence, such as "walk, talk and look up". */
export const actionList = (ids) => new Intl.ListFormat('en').format(ids.map(actionWords));

/** Whether `briefs` (run kind, or the item whose model should change → typed text) holds one no run of its kind was started with. */
export const hasUnsentBrief = (project, briefs) => Object.entries(briefs).some(([kind, text]) => text?.trim()
  && !(project.runs || []).some((run) => run.kind === kind && run.brief === text.trim()));

/** The Settings tab's fields as saved. */
export const savedOverview = ({ name, description, style }) => ({
  name, description, universeId: style.universeId ?? '', moodBoardChoice: boardChoiceFromRecord(style.moodBoardId),
});

/** Whether `draft`, the Overview tab's edited fields, changes any of `keys`. */
export const overviewEdited = (project, draft, keys = Object.keys(draft)) => {
  const saved = savedOverview(project);
  return keys.some((key) => (draft[key] ?? saved[key]).trim() !== saved[key]);
};

export const worldItemPath = (id, catalogId) => `${worldProjectPath(id, 'assets')}/${encodeURIComponent(catalogId)}`;
export const pictureUrl = (key) => key ? `/data/images/${encodeURIComponent(key)}` : null;
