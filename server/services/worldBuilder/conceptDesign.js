/**
 * World Builder concept design (#25619): the concept agent turns a brief and
 * the world's saved style copy into new subjects (a person, object or place
 * with how it looks and its real-world size). Nothing is created here: the
 * person saves the proposals they want as catalog items, which then get their
 * views and maps on the catalog 3D tab. Saving is idempotent per proposal.
 */
import { createHash } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { ingredientIdPrefix } from '../../lib/catalog/catalogTypes.js';
import { MAX_CONCEPT_PROPOSALS } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { createIngredient, getIngredient, getIngredientIdentityIds } from '../catalogDB/ingredients.js';
import { getWorldProject, mutateWorldProject } from './store.js';

const TYPE_WORDS = { character: 'person', object: 'object', place: 'place' };

// The saved copy of the world's universe and mood board style, as the page shows it.
function styleLines(styleSnapshot) {
  const sources = [['Universe', styleSnapshot?.universe], ['Mood board', styleSnapshot?.moodBoard]].filter(([, source]) => source?.text);
  if (!sources.length) return ['Style: none saved; follow the brief.'];
  return ['Style to match:', ...sources.map(([label, source]) => `${label} "${source.name}": ${source.text}`)];
}

/** The concept agent's prompt: the world, its style copy, what it already holds, and the brief. */
export async function buildConceptDesignPrompt(project, { brief, conceptType }) {
  const items = await Promise.all(project.concepts.map((c) => getIngredient(c.catalogId)));
  const existing = items.filter(Boolean).map((item) => `${item.name} (${TYPE_WORDS[item.type] || item.type})`);
  const kinds = conceptType ? `${TYPE_WORDS[conceptType]} subjects (type "${conceptType}")` : 'subjects: people (type "character"), objects ("object") or places ("place")';
  return [
    'You design subjects for a 3D world that will be modeled in Blender from reference images.',
    `World: ${project.name}${project.description ? `. ${project.description}` : ''}`,
    ...styleLines(project.style?.styleSnapshot),
    `Already in this world: ${existing.join('; ') || 'nothing yet'}. Do not repeat them.`,
    `Brief: ${brief}`,
    '',
    `Propose 1 to ${MAX_CONCEPT_PROPOSALS} new ${kinds} that answer the brief and fit the style.`,
    'For each give a short name, a description of how it looks that an image model can draw from (shape, proportions, materials, colours; for a person their face, build, hair and clothing; for a place its layout, architecture and light), and its real-world size in meters.',
    'Answer with JSON only: {"concepts":[{"type":"character"|"object"|"place","name":"…","description":"…","dimensions":{"heightM":0,"widthM":0,"depthM":0}}]}.',
  ].join('\n');
}

/** A proposal as a new catalog record's fields: the description goes where that type keeps its appearance. */
export function proposalRecord(proposal, universeId) {
  const descriptionKey = proposal.type === 'character' ? 'physicalDescription' : 'description';
  return {
    type: proposal.type,
    name: proposal.name,
    payload: { [descriptionKey]: proposal.description, ...(proposal.dimensions ? { dimensions: proposal.dimensions } : {}) },
    tags: [],
    ...(universeId ? { universeId } : {}),
  };
}

// A UUID fixed by the proposal (project, run, index), so every retry of one save names the same record.
function proposalUuid(projectId, runId, index) {
  const hex = createHash('sha256').update(`world-proposal:${projectId}:${runId}:${index}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function requireProposal(project, runId, index) {
  const run = project?.runs.find((r) => r.id === runId);
  const proposal = run?.kind === 'concept' ? run.proposals?.[index] : null;
  if (!proposal) throw new ServerError('Proposal not found', { status: 404, code: 'NOT_FOUND' });
  return proposal;
}

// Create the proposal's record once: a retry finds the record (or, in a universe, the create receipt) it made before.
async function ensureProposalRecord(proposal, id, operationKey) {
  const existing = await getIngredient(id);
  if (existing) return existing;
  const { record } = proposal;
  const { embedIngredient } = await import('../embeddings.js');
  const { createOwnedPrimitive, withUserCreatedLock } = await import('../catalog/catalogPrimitives.js');
  const input = { id, type: record.type, name: record.name, payload: record.payload, tags: record.tags || [], ...(await embedIngredient(record)) };
  const created = record.universeId
    ? await createOwnedPrimitive(input, record.universeId, operationKey)
    : await createIngredient(withUserCreatedLock(input)).catch(async (error) => {
      // A concurrent save of the same proposal created it first.
      const raced = await getIngredient(id);
      if (raced) return raced;
      throw error;
    });
  const { catalogEvents } = await import('../catalog/catalogEvents.js');
  catalogEvents.emit('primitive-changed', { ingredientId: created.id });
  return created;
}

/**
 * Save one proposal as a catalog item and add it to the world. Idempotent: the
 * record's id and create receipt are fixed by the proposal, so a retry after a
 * failure at any step resumes the same item. Linking and binding happen in one
 * locked write; a proposal already bound to another item is refused.
 */
export async function saveConceptProposal(projectId, runId, index) {
  const proposal = requireProposal(await getWorldProject(projectId), runId, index);
  const uuid = proposalUuid(projectId, runId, index);
  const item = proposal.catalogId ? await getIngredient(proposal.catalogId)
    : await ensureProposalRecord(proposal, `cat-${ingredientIdPrefix(proposal.record.type)}-${uuid}`, uuid);
  if (!item) throw new ServerError('The saved catalog item no longer exists.', { status: 409, code: 'WORLD_PROPOSAL_ITEM_MISSING' });
  // Once the item is merged, the proposal and the concept still name it by the id they were saved with.
  const ids = await getIngredientIdentityIds(item.id);
  return mutateWorldProject(projectId, (current) => {
    const bound = requireProposal(current, runId, index).catalogId;
    if (bound && !ids.includes(bound)) throw new ServerError('This proposal was already saved as another item.', { status: 409, code: 'WORLD_PROPOSAL_SAVED' });
    const linked = current.concepts.some((c) => ids.includes(c.catalogId));
    return {
      ...current,
      concepts: linked ? current.concepts : [...current.concepts, { catalogId: item.id, type: item.type, approved: false, modelBuildId: null }],
      runs: current.runs.map((r) => (r.id === runId ? { ...r, proposals: r.proposals.map((p, i) => (i === index ? { ...p, catalogId: item.id } : p)) } : r)),
    };
  });
}
