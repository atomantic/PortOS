/** World Builder's page helpers: its tabs and paths, its roles and which of them can run, when a scene run can start, and what is typed but not saved or sent. */
import { isCompositeProviderId } from './providers/providerRef.js';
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

const WRITES = 'Runs without host tools.';
const SEES = 'Needs a provider that can look at images without host tools.';
/**
 * The jobs of a World Project. `job` finishes "<provider> cannot …", and
 * `capability` is the provider flag the server demands (`worldBuilder/roles.js`).
 */
export const WORLD_ROLES = [
  { id: 'concept', label: 'Concept', job: 'design concepts', capability: 'authoringOneShot', help: `Designs new concepts on the Concepts tab now. ${WRITES}` },
  { id: 'modeler', label: 'Modeler', job: 'build models', capability: 'imageReview', help: `Builds an approved concept into a Blender model now. ${SEES}` },
  { id: 'assembler', label: 'Assembler', job: 'lay out the scene', capability: 'imageReview', help: `Lays out the scene on the Scene tab now: where each asset stands and the named anchors. ${SEES}` },
  { id: 'rigger', label: 'Rigger', job: 'rig models', capability: 'imageReview', help: `Rigs a built cast member or object now: joints on its moving parts and the actions scenes use. ${SEES}` },
  { id: 'animator', label: 'Animator', job: 'animate the scene', capability: 'authoringOneShot', help: `Writes what the cast and props do in the scene from a brief on the Scene tab now. ${WRITES}` },
  { id: 'director', label: 'Director', job: 'direct the scene', capability: 'authoringOneShot', help: `Shoots and lights the scene from an instruction on the Direct tab now. ${WRITES}` },
  { id: 'reviewer', label: 'Reviewer', job: 'review renders and images', capability: 'imageReview', help: `Reviews concepts and their maps, renders of each built model against its views, renders of the scene layout, and contact sheets of the scene's beats and shots. ${SEES}` },
  { id: 'editor', label: 'Editor', job: 'act on reviews', capability: 'authoringOneShot', help: `Acts on a review now. ${WRITES}` },
];

/** Whether the provider record can run agents here and has the `capability` flag, when one is named. */
export const canRunAgent = (provider, capability = null) => ['api', 'cli', 'tui'].includes(provider.type) && (!capability || provider[capability] === true);

/**
 * Why the provider a role would run on cannot do its job, or null. `providerId`
 * blank means the active provider. `catalog` is `{ presets, activeProvider }`
 * from `useProviderCatalog`; while it is unread nothing is refused here, and the
 * server still refuses the run itself.
 */
export const roleProblem = (roleId, providerId, { presets, activeProvider }) => {
  if (activeProvider === undefined) return null;
  const role = WORLD_ROLES.find((r) => r.id === roleId);
  const id = providerId || activeProvider;
  if (!id) return `No AI provider is active. Pick one that can ${role.job}.`;
  const provider = presets.find((p) => p.id === id);
  // A composed route is not listed with the presets, so only the server can judge it.
  if (!provider && isCompositeProviderId(id)) return null;
  const name = `${provider?.name || id}${providerId ? '' : ', the active provider,'}`;
  if (!provider || provider.enabled === false) return `${name} is not enabled. Pick another one.`;
  return canRunAgent(provider, role.capability) ? null : `${name} cannot ${role.job}. Pick another one.`;
};

// The role each run kind's agent comes from, and the kinds the reviewer role also checks.
const RUN_ROLES = {
  concept: ['concept'], build: ['modeler', 'reviewer'], rig: ['rigger', 'reviewer'], assemble: ['assembler', 'reviewer'],
  animate: ['animator', 'reviewer'], direct: ['director', 'reviewer'], review: ['reviewer'], improve: ['editor'],
};

/** Why a run of `kind` would be refused for its agents, or null. `override` is a one-run `providerId` for its main role. */
export const runRoleProblem = (project, kind, catalog, override = '') => RUN_ROLES[kind]
  .map((roleId, i) => roleProblem(roleId, (i === 0 && override) || project.roles?.[roleId]?.providerId, catalog))
  .find(Boolean) || null;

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
