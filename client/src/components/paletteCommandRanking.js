// Normalizes search terms and ranks command palette items by query relevance.

import { isWithinEditDistance } from '../lib/boundedEditDistance.js';

// Fold alias separators on both sides: "brain ideas" also finds "brain-ideas".
export const normalizeSearchText = (value) => (value || '').toLowerCase().replace(/[\s_-]+/g, ' ').trim();

export const precompute = (command) => {
  const _label = normalizeSearchText(command.label);
  const _aliases = (command.aliases || []).map(normalizeSearchText);
  const _keywords = (command.keywords || []).map(normalizeSearchText);
  const _section = normalizeSearchText(command.section);
  const words = (fields) => fields.join(' ').split(' ').filter(Boolean);
  const _labelWords = words([_label]);
  return {
    ...command, _label, _aliases, _keywords, _section, _labelWords,
    _words: words([_label, _section, ..._aliases, ..._keywords]),
    _typoWords: [...new Set(words([_label, ..._aliases]))],
    _initials: _labelWords.map((word) => word.match(/[\p{L}\p{N}]/u)?.[0]).join(''),
  };
};

const typoMatches = (token, word) => word.length >= 4
  && isWithinEditDistance(token, word, word.length >= 8 ? 2 : 1);

// Exact, prefix, alias, substring, keyword, multi-word prefix and section
// matches all beat typo corrections and initials.
export const scoreCommand = (command, query, queryWords) => {
  if (!query) return 0;
  const { _label, _aliases, _keywords, _section, _labelWords, _words, _typoWords, _initials } = command;
  if (_label === query) return 1000;
  if (_label.startsWith(query)) return 800 - (_label.length - query.length);
  if (_aliases.includes(query)) return 750;
  if (_label.includes(query)) return 500;
  for (const alias of _aliases) if (alias.includes(query)) return 400;
  for (const keyword of _keywords) if (keyword.includes(query)) return 300;
  if (queryWords.length > 1) {
    // Match whole-word prefixes and prefer words found in the label.
    const hit = (tokens) => (word) => tokens.some((token) => token.startsWith(word));
    if (queryWords.every(hit(_words))) return 200 + queryWords.filter(hit(_labelWords)).length;
  }
  if (_section.includes(query)) return 150;
  if (queryWords.length > 1
    ? queryWords.every((word) => _words.some((token) => token.startsWith(word)) || _typoWords.some((token) => typoMatches(token, word)))
    : _typoWords.some((token) => typoMatches(token, query))) return 120;
  return query.length >= 2 && _initials.startsWith(query) ? 110 : 0;
};

// A one-edit Calendar correction should beat a two-edit Blender correction
// without promoting either above the typo tier.
const countTwoEditWords = (command, queryWords) => queryWords.filter((word) => word.length >= 8
  && !command._words.some((token) => token.startsWith(word))
  && !command._typoWords.some((token) => isWithinEditDistance(token, word, 1))).length;

export const rankCommands = (items, query, queryWords, limit) => items
  .map((command) => {
    const score = scoreCommand(command, query, queryWords);
    return { command, score, twoEditWords: score === 120 ? countTwoEditWords(command, queryWords) : 0 };
  })
  .filter(({ score }) => score > 0)
  .sort((left, right) => right.score - left.score || left.twoEditWords - right.twoEditWords)
  .slice(0, limit);
