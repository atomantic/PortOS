/** Read everything a sketch can start from, live, so a deleted board or idea is simply not there. */
import { payloadSnippet } from '../../lib/catalog/catalogTypes.js';
import { musicVideoCompletionOverride } from '../../lib/musicVideo/musicVideoCompletion.js';
import { trimToClause } from '../../lib/textUtils.js';
import { parseWorkStatusFilter, workMatchesStatusFilter } from '../../lib/writersRoomPresets.js';

const SCRIPT_OPENING_CHARS = 1500;
const lines = (...parts) => parts.filter(Boolean).join('\n');

async function readIdeas() {
  const [{ getIdeas }, { listIngredients }] = await Promise.all([import('../brain/brainStorage.js'), import('../catalog/catalogDB.js')]);
  const [notes, { items }] = await Promise.all([getIdeas(), listIngredients({ type: 'idea', limit: 1000, skipDecorations: true })]);
  return [
    ...notes.filter(({ status }) => status !== 'done')
      .map(({ id, title, oneLiner, notes: detail }) => ({ kind: 'brain.idea', id, label: title, text: lines(oneLiner, detail) })),
    // The 'idea' seed is described as the owner's own writing, not the model's earlier output.
    // A save preserves both structured provenance and the visible source tag.
    ...items.filter(({ payload, tags }) => !payload?.commissionSketch?.sketchId
      && !tags?.some(tag => tag.toLowerCase() === 'creative-commission'))
      .map(({ id, name, payload }) => ({ kind: 'catalog.ingredient', id, label: name, text: payloadSnippet(payload, 'idea', Infinity) })),
  ];
}

async function readFilms() {
  const [{ listWorks }, { readScriptText }] = await Promise.all([import('../writersRoom/local.js'), import('../writersRoom/search/scriptText.js')]);
  const active = parseWorkStatusFilter('active');
  const films = (await listWorks()).filter(work => work.kind === 'screenplay' && workMatchesStatusFilter(work, active));
  return Promise.all(films.map(async (work) => {
    const opening = trimToClause(await readScriptText(work), SCRIPT_OPENING_CHARS);
    return { kind: 'work', id: work.id, label: work.title, updatedAt: work.updatedAt, text: opening && `The script opens:\n${opening}` };
  }));
}

async function readUnfinished() {
  const [{ listProjectFields }, { listStoryboards }] = await Promise.all([import('../musicVideo/projects/projects.js'), import('../storyboards/index.js')]);
  const [videos, boards, films] = await Promise.all([listProjectFields('unfinished'), listStoryboards(), readFilms()]);
  return [
    ...videos.filter(video => !video.libraryArchived && !(musicVideoCompletionOverride(video) ?? video.status === 'complete'))
      .map(({ id, name, concept, updatedAt }) => ({ kind: 'music-video', id, label: name, updatedAt, text: lines(concept.prompt, concept.style) })),
    ...films,
    ...boards.map(({ id, name, logline, updatedAt }) => ({ kind: 'storyboard', id, label: name, updatedAt, text: logline || '' })),
  ];
}

// What the owner has not told the taste questionnaire is what is unknown. A summary is optional, so it says nothing here.
async function readTasteGaps() {
  const { getTasteProfile } = await import('../taste-questionnaire.js');
  return (await getTasteProfile()).sections.filter(({ status }) => status === 'pending')
    .map(({ id, label, description }) => ({ kind: 'taste-section', id, label, text: description }));
}

/** The candidate lists `pickSeeds` takes. */
export async function readSeedCandidates() {
  const { listStyledBoards } = await import('../moodBoard/index.js');
  const [boards, ideas, unfinished, memory] = await Promise.all([listStyledBoards(), readIdeas(), readUnfinished(), readTasteGaps()]);
  return {
    boards: boards.map(({ id, name, prompt, negativePrompt }) => ({ kind: 'mood-board', id, label: name, text: lines(prompt, negativePrompt && `Avoid: ${negativePrompt}`) })),
    ideas, unfinished, memory,
  };
}
