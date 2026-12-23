/**
 * Which messages of an imported conversation are probably the story.
 *
 * `storyMessages(messages)` adds a word count and marks texts that are there twice; `writingOf(rows, role)` picks one
 * side's writing; `defaultStorySide(rows)` says whose writing to offer first.
 */

import { OWN_WRITING_MIN_WORDS } from '../../../server/lib/chatgptText.js';
import { countWords } from './textUtils.js';

const LONG_CHATGPT_WORDS = 100;
const PHRASE_WORDS = 6;

const isLong = (row) => row.words > (row.role === 'user' ? OWN_WRITING_MIN_WORDS : LONG_CHATGPT_WORDS);
const wordsIn = (rows) => rows.reduce((sum, row) => sum + row.words, 0);

const phrasesOf = (text) => {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const phrases = new Set();
  for (let i = 0; i + PHRASE_WORDS <= words.length; i += 1) phrases.add(words.slice(i, i + PHRASE_WORDS).join(' '));
  return phrases;
};

// Most of the shorter text is in the longer one.
const overlap = (a, b) => {
  const [short, long] = a.size < b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const phrase of short) if (long.has(phrase)) shared += 1;
  return shared * 2 > short.size;
};

/**
 * Two long messages of one side that share most of their text are one text, and only one of them is the story:
 * `repeats: 'later'` marks an earlier version of a later message, `repeats: 'earlier'` a passage (less than
 * half as long) quoted from an earlier one.
 */
export function storyMessages(messages) {
  const rows = messages.map((message) => ({ ...message, words: countWords(message.text), repeats: null }));
  for (const role of ['user', 'assistant']) {
    const later = [];
    for (const row of rows.filter((r) => r.role === role && isLong(r)).reverse()) {
      const phrases = phrasesOf(row.text);
      for (const other of later) {
        const passage = other.phrases.size * 2 < phrases.size;
        if (passage ? other.row.repeats : row.repeats) continue;
        if (!overlap(phrases, other.phrases)) continue;
        if (passage) other.row.repeats = 'earlier';
        else row.repeats = 'later';
      }
      later.push({ row, phrases });
    }
  }
  return rows;
}

/** The ids of one side's long messages, each text once, or all of that side's when none is long. */
export function writingOf(rows, role) {
  const all = rows.filter((row) => row.role === role);
  const long = all.filter((row) => isLong(row) && !row.repeats);
  return (long.length ? long : all).map((row) => row.id);
}

/**
 * `user` when one of their texts is clearly long, or their long texts together are at least half
 * as long as what ChatGPT wrote (a short text and its critique). Otherwise ChatGPT told the story.
 */
export function defaultStorySide(rows) {
  const long = rows.filter((row) => row.role === 'user' && isLong(row));
  const byChatgpt = wordsIn(rows.filter((row) => row.role !== 'user'));
  return long.some((row) => row.words > OWN_WRITING_MIN_WORDS * 2) || wordsIn(long) * 2 >= byChatgpt ? 'user' : 'assistant';
}
