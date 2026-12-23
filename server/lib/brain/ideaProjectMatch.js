/**
 * Find projects that look like they were made from a Brain idea: `matchIdeasToProjects(ideas, projects)`, by shared wording or name, with the evidence.
 *
 * A match is a proposal for a person to confirm, never a link. Pure and deterministic, no model call.
 * An idea and a project match when either
 *   - they share at least two distinct four-word phrases that together hold three different significant
 *     words ("in the middle of the night" is common wording, not evidence), or
 *   - the idea's title and the project's name are the same, or at least 60% of the title's significant
 *     words, and at least two of them, are in the name.
 * Words for the kind of thing ("song", "music video", "untitled idea") are not significant: two records that
 * share only those have nothing in common.
 * A project that is older than the idea did not come from it, so it never matches.
 */

import { STOP_WORDS } from '../bm25.js';

const PHRASE_WORDS = 4;
const MIN_SHARED_PHRASES = 2;
const MIN_SHARED_SIGNIFICANT_WORDS = 3;
const MIN_TITLE_SHARE = 0.6;
const MIN_TITLE_WORDS = 2;
const QUOTE_WORDS_MAX = 12;

// Words bm25 keeps for search that carry no subject of their own.
const FILLER = new Set(['about', 'after', 'again', 'am', 'any', 'because', 'before', 'cant', 'dont', 'down', 'get', 'go', 'got', 'her', 'here', 'him', 'his',
  'if', 'ill', 'im', 'ive', 'like', 'me', 'my', 'off', 'one', 'our', 'out', 'over', 'she', 'thats', 'their', 'them', 'then', 'there', 'theres', 'these', 'those',
  'through', 'under', 'until', 'up', 'us', 'want', 'we', 'whats', 'while', 'you', 'your', 'youre',
  'concept', 'draft', 'film', 'idea', 'ideas', 'lyric', 'lyrics', 'movie', 'music', 'new', 'note', 'notes', 'part', 'project', 'song', 'songs',
  'story', 'test', 'track', 'untitled', 'version', 'video', 'videos']);
const isSignificant = (word) => word.length > 1 && !STOP_WORDS.has(word) && !FILLER.has(word);

/** Lowercase words with their place in the text; an apostrophe neither splits nor distinguishes a word. */
const wordsOf = (text) => [...String(text ?? '').matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)]
  .map(({ 0: raw, index }) => ({ word: raw.toLowerCase().replace(/['’]/g, ''), raw, start: index, end: index + raw.length }));

const phraseKeys = (words) => words.slice(0, Math.max(0, words.length - PHRASE_WORDS + 1))
  .map((_, at) => words.slice(at, at + PHRASE_WORDS).map(({ word }) => word).join(' '));

const plainName = (text) => wordsOf(text).map(({ word }) => word).join(' ');

/** The longest run of the idea's own words that the project repeats, cut to a line. */
function longestSharedRun(texts, shared) {
  let best = { length: 0, quote: '' };
  for (const { text, words, keys } of texts) {
    for (let start = 0; start < keys.length; start += 1) {
      if (!shared.has(keys[start])) continue;
      let last = start;
      while (last + 1 < keys.length && shared.has(keys[last + 1])) last += 1;
      const length = last - start + PHRASE_WORDS;
      if (length > best.length) {
        const end = start + Math.min(length, QUOTE_WORDS_MAX) - 1;
        best = { length, quote: text.slice(words[start].start, words[end].end).replace(/\s+/g, ' ') };
      }
      start = last;
    }
  }
  return best.quote;
}

// How the names agree: `same`, or the idea's own `words` that the project's name repeats.
function nameEvidence(idea, project) {
  if (!idea.titleWords.length) return null;
  if (idea.plainTitle === project.plainName) return { same: true, words: [] };
  const words = idea.titleWords.filter(({ word }) => project.nameWords.has(word)).map(({ raw }) => raw);
  return words.length >= MIN_TITLE_WORDS && words.length / idea.titleWords.length >= MIN_TITLE_SHARE ? { same: false, words } : null;
}

/**
 * Every matching pair, strongest first: `{ ideaId, project, phrases, quote, name }`, where `quote` is the
 * shared wording as the idea has it ('' for a match by name alone) and `name` is null or how the names agree:
 * `{ same: boolean, words: string[] }`.
 * `ideas` are Brain idea records; `projects` are `{ name, createdAt, texts: string[] }` and are returned as given,
 * equal matches in the order the projects came in.
 */
export function matchIdeasToProjects(ideas, projects) {
  const readIdeas = ideas.map((idea) => {
    const texts = [idea.title, idea.oneLiner, idea.notes].filter((text) => typeof text === 'string')
      .map((text) => { const words = wordsOf(text); return { text, words, keys: phraseKeys(words) }; });
    return {
      id: idea.id,
      createdAt: idea.createdAt,
      plainTitle: plainName(idea.title),
      titleWords: [...new Map(wordsOf(idea.title).filter(({ word }) => isSignificant(word)).map((entry) => [entry.word, entry])).values()],
      texts,
      keys: new Set(texts.flatMap(({ keys }) => keys)),
    };
  });
  const matches = [];
  for (const project of projects) {
    const plain = plainName(project.name);
    const named = { plainName: plain, nameWords: new Set(plain.split(' ')) };
    const projectKeys = new Set([project.name, ...project.texts].flatMap((text) => phraseKeys(wordsOf(text))));
    for (const idea of readIdeas) {
      if (project.createdAt < idea.createdAt) continue;
      const shared = new Set([...idea.keys].filter((key) => projectKeys.has(key)));
      const sharedWords = new Set([...shared].flatMap((key) => key.split(' ')).filter(isSignificant));
      const byWording = shared.size >= MIN_SHARED_PHRASES && sharedWords.size >= MIN_SHARED_SIGNIFICANT_WORDS;
      const name = nameEvidence(idea, named);
      if (byWording || name) {
        matches.push({ ideaId: idea.id, project, phrases: byWording ? shared.size : 0, quote: byWording ? longestSharedRun(idea.texts, shared) : '', name });
      }
    }
  }
  return matches.sort((a, b) => b.phrases - a.phrases || Number(!!b.name) - Number(!!a.name));
}
