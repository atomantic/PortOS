/**
 * World Projects: make, read and change one; a read adds what this machine can do for it (Blender, who does each job, what makes its maps).
 *
 * The style is a copy taken when the links to a universe and mood board are
 * saved, so a later edit to either never silently restyles a world. No provider calls.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { moodBoardSection, universeStyleLines } from '../../lib/styleSourcePrompt.js';
import { defaultMapSource, describeMapSource, worldImageSource } from '../../lib/worldBuilder/mapSource.js';
import { readBlenderTool } from '../blenderWorkspace/toolState.js';
import { resolveMoodBoardStyleSource, resolveUniverseStyleSource } from '../creativeStyleSources.js';
import { getWorldProject, insertWorldProject, mutateWorldProject } from './store.js';

const NEEDS_TRUSTED_LOCAL = 'World Builder runs Blender Python on this host, so it needs Blender in Trusted local mode. Switch the execution mode under Blender setup (Code Animation > Production) and run the execution check.';

// A read carries this machine's Blender readiness, who does each job now (`agents`) with an AI to offer
// when one has nobody (`suggestedAgent`), whether the source of the world's views and maps can run (`mapSource`) and what
// each linked catalog item holds (`conceptItems`).
// A run still marked running that this process is not running shows as stopped by the restart.
export const withTool = async (project) => {
  const [{ describeConcepts }, { settleOrphanedRuns }, { describeAgents }, { getSettings }] = await Promise.all([
    import('./concepts.js'), import('./orchestrator.js'), import('./roles.js'), import('../settings.js'),
  ]);
  const runs = settleOrphanedRuns(project.runs);
  const [tool, conceptItems, jobs, settings] = await Promise.all([
    readBlenderTool(NEEDS_TRUSTED_LOCAL), describeConcepts({ ...project, runs }), describeAgents(project), getSettings(),
  ]);
  return { ...project, runs, tool, conceptItems, ...jobs, imageSource: worldImageSource(project.depthProvider, settings), mapSource: describeMapSource(project.depthProvider, settings) };
};

async function requireWorldProject(id) {
  const project = await getWorldProject(id);
  if (!project) throw new ServerError('World Project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

export const getWorldProjectState = async (id) => withTool(await requireWorldProject(id));

const storedAgent = async (input) => (input ? (await import('./roles.js')).resolveWorldAgent(input) : null);

/** Make a project. It starts with the AI chosen last for a world, and its views and maps on the image backend this install renders with. */
export async function createWorldProject({ agent, depthProvider, ...fields }) {
  return insertWorldProject({
    ...fields,
    agent: agent === undefined ? await (await import('./roles.js')).lastWorldAgent() : await storedAgent(agent),
    depthProvider: depthProvider ?? defaultMapSource(await (await import('../settings.js')).getSettings()),
  });
}

// 400, not the resolver's 404: on these routes a 404 means the project itself is gone.
const refuseMissing = (label) => (error) => {
  if (error?.code !== 'NOT_FOUND') throw error;
  throw new ServerError(`That ${label} no longer exists. Choose another one.`, { status: 400, code: 'WORLD_STYLE_SOURCE_MISSING' });
};

async function loadBoard(moodBoardId, followed) {
  if (!moodBoardId) return null;
  const { board } = await resolveMoodBoardStyleSource(moodBoardId, { imageSlots: 0 }).catch((error) => {
    // The user picked the universe, not this board, so its stale link only means there is no board to copy.
    if (followed && error?.code === 'NOT_FOUND') return { board: null };
    return refuseMissing('mood board')(error);
  });
  return board;
}

/** The style record for these links: the links as chosen, with the linked sources' style as text. */
async function deriveWorldStyle({ universeId, moodBoardId }) {
  const universe = universeId
    ? await resolveUniverseStyleSource(universeId, { imageSlots: 0 }).catch(refuseMissing('universe')) : null;
  const followed = moodBoardId === null;
  const boardId = followed ? universe?.moodBoardId : moodBoardId;
  const board = await loadBoard(boardId, followed);
  const styleSnapshot = universe || board ? {
    universe: universe && {
      id: universeId,
      name: universe.name,
      text: [...universeStyleLines(universe), ...(universe.styleNotes ? [`Style notes: ${universe.styleNotes}`] : [])].join('\n'),
    },
    moodBoard: board && { id: boardId, name: board.name || 'Untitled board', text: moodBoardSection(board) },
    capturedAt: new Date().toISOString(),
  } : null;
  return { universeId, moodBoardId, styleSnapshot };
}

/** Apply a validated patch; an absent key stays as it is, and a null agent clears the world's. */
export async function updateWorldProject(id, { style, agent, ...fields }) {
  await requireWorldProject(id);
  // Read outside the row lock; links and copy are then written together.
  const derived = {
    ...(style ? { style: await deriveWorldStyle(style) } : {}),
    ...(agent === undefined ? {} : { agent: await storedAgent(agent) }),
  };
  return withTool(await mutateWorldProject(id, (current) => ({ ...current, ...fields, ...derived })));
}
