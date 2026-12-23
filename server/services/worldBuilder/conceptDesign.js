/**
 * World Builder concept design (#25619): the concept agent turns a brief and
 * the world's saved style copy into new subjects (a person, object or place
 * with how it looks and its real-world size). Nothing is created here: the
 * person saves the proposals they want as catalog items, which then get their
 * views and maps on the catalog 3D tab.
 */
import { MAX_CONCEPT_PROPOSALS } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { getIngredient } from '../catalogDB/ingredients.js';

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
