/**
 * Ideas to start a project from: a short daily set, or a search, over open Brain ideas and Catalog `idea` ingredients.
 *
 * The daily set is the newest Brain idea, then one older Brain idea and one Catalog idea that change each local
 * day. Ideas already developed, done, or waiting on a "Looks like this became" answer stay out of it. Search
 * covers every open idea that is not developed. One read over two stores; the stores stay separate.
 */

import { brainIdeaText, catalogIdeaText } from '../../lib/brain/ideaText.js';
import { snippetOf } from '../../lib/markdownText.js';
import { listIngredients } from '../catalogDB/ingredients.js';
import { userLocalToday } from '../userTimezone.js';
import * as brainStorage from './brainStorage.js';
import { developedIdeaKeys, ideaKey, isOpenIdea, proposeIdeaMatches } from './ideaProjects.js';

const CATALOG_IDEA_LIMIT = 500;
const DAY_MS = 86_400_000;

// An imported note repeats its title as the first heading; the row already shows the title.
function excerptOf(title, text) {
  const flat = snippetOf(text, title.length + 160);
  return flat.startsWith(title) ? flat.slice(title.length).trim() : snippetOf(text);
}

const suggestion = (kind, { id, createdAt }, title, text) => ({ source: { kind, id }, title, text, excerpt: excerptOf(title, text), createdAt });
const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
const rotate = (list, by) => (list.length ? [...list.slice(by % list.length), ...list.slice(0, by % list.length)] : list);

/** Resolves `[{ source: { kind, id }, title, text, excerpt, createdAt }]`, at most `limit`. */
export async function suggestIdeas({ limit = 3, q = '' } = {}) {
  const [ideas, catalog, developed] = await Promise.all([
    brainStorage.getIdeas(), listIngredients({ type: 'idea', limit: CATALOG_IDEA_LIMIT, skipDecorations: true }), developedIdeaKeys(),
  ]);
  const undeveloped = ({ source }) => !developed.has(ideaKey(source.kind, source.id));
  const fromBrain = ideas.filter(isOpenIdea).map((idea) => suggestion('brain.idea', idea, idea.title, brainIdeaText(idea))).filter(undeveloped).sort(newestFirst);
  const fromCatalog = catalog.items.map((item) => suggestion('catalog.ingredient', item, item.name, catalogIdeaText(item))).filter(undeveloped).sort(newestFirst);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    return [...fromBrain, ...fromCatalog].sort(newestFirst)
      .filter(({ title, text }) => words.every((word) => `${title}\n${text}`.toLowerCase().includes(word)))
      .slice(0, limit);
  }

  const likelyMade = new Set((await proposeIdeaMatches({ ideas, developed })).map(({ ideaId }) => ideaId));
  const [newest, ...older] = fromBrain.filter(({ source }) => !likelyMade.has(source.id));
  const day = Math.floor(Date.parse(await userLocalToday()) / DAY_MS);
  const [olderToday, ...moreOlder] = rotate(older, day);
  const [catalogToday, ...moreCatalog] = rotate(fromCatalog.filter(({ excerpt }) => excerpt), day);
  return [newest, olderToday, catalogToday, ...moreOlder, ...moreCatalog].filter(Boolean).slice(0, limit);
}
