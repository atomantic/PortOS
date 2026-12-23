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

export const worldProjectPath = (id, tab) => `/world-builder/${encodeURIComponent(id)}${tab ? `/${tab}` : ''}`;
