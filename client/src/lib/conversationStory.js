/**
 * Which messages of an imported conversation are probably the story.
 *
 * `storyMessages(messages)` adds a word count and marks earlier versions; `writingOf(rows, role)` picks one side's
 * writing; `defaultStorySide(rows)` says whose writing to offer first.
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

/** A long message is an earlier version when a later long message of the same side repeats most of it. */
export function storyMessages(messages) {
  const rows = messages.map((message) => ({ ...message, words: countWords(message.text), earlierVersion: false }));
  for (const role of ['user', 'assistant']) {
    const later = [];
    for (const row of rows.filter((r) => r.role === role && isLong(r)).reverse()) {
      const phrases = phrasesOf(row.text);
      row.earlierVersion = later.some((other) => {
        let shared = 0;
        for (const phrase of phrases) if (other.has(phrase)) shared += 1;
        return shared * 2 > phrases.size;
      });
      later.push(phrases);
    }
  }
  return rows;
}

/** The ids of one side's long messages without earlier versions, or all of that side's when none is long. */
export function writingOf(rows, role) {
  const all = rows.filter((row) => row.role === role);
  const long = all.filter((row) => isLong(row) && !row.earlierVersion);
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
