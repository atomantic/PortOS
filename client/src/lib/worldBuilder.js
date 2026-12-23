/** World Builder's page helpers: its tabs and paths, when a scene run can start, and what is typed but not saved or sent. */
import { boardChoiceFromRecord } from './styleSourceChoice.js';

export const WORLD_PROJECT_EVENTS = ['world-project:changed'];

/** World Builder's workspace tabs. */
export const WORLD_BUILDER_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'concepts', label: 'Concepts' },
  { id: 'scene', label: 'Scene' },
  { id: 'direct', label: 'Direct' },
  { id: 'runs', label: 'Runs' },
];

// Runs that rewrite the scene's world.json and render its film: the server runs one at a time per world.
export const SCENE_RUN_KINDS = new Set(['assemble', 'animate', 'direct']);
const activeRun = (run) => run.status === 'running' || run.status === 'queued';
/** Whether a run is assembling, animating or directing the world's scene. */
export const isSceneBusy = (project) => (project.runs || []).some((run) => SCENE_RUN_KINDS.has(run.kind) && activeRun(run));

/** Why Assemble, Animate and Direct cannot start on this scene whatever else runs, or null. */
export const sceneRunBlocker = (project, scene) => {
  if (!project.tool?.ready) return 'This needs Blender in Trusted local mode, which is not ready on this machine.';
  return scene?.starter?.edited?.length ? 'The scene film\'s own code was edited. Refresh its starter on the Scene tab first.' : null;
};

export const worldProjectPath = (id, tab) => `/world-builder/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`;

/** Whether `briefs` (run kind → typed text) holds one no run of its kind was started with. */
export const hasUnsentBrief = (project, briefs) => Object.entries(briefs).some(([kind, text]) => text.trim()
  && !(project.runs || []).some((run) => run.kind === kind && run.brief === text.trim()));

/** The Overview tab's fields as saved. */
export const savedOverview = ({ name, description, style }) => ({
  name, description, universeId: style.universeId ?? '', moodBoardChoice: boardChoiceFromRecord(style.moodBoardId),
});

/** Whether `draft`, the Overview tab's edited fields, changes any of `keys`. */
export const overviewEdited = (project, draft, keys = Object.keys(draft)) => {
  const saved = savedOverview(project);
  return keys.some((key) => (draft[key] ?? saved[key]).trim() !== saved[key]);
};
