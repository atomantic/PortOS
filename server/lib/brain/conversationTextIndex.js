/**
 * Words of an imported conversation: the rows it is indexed as and the message a match opens.
 *
 * The index, the query and the message lookup share one word rule, so a message found here
 * holds what PostgreSQL matched. The browser imports it too, to find that message in a
 * conversation too large for the server to read during a search. Pure.
 */

// Punctuation separates words, so PostgreSQL never reads `and/or` or `end.Next` as one path or host.
const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const MAX_WORD_CHARS = 100;
const MAX_QUERY_WORDS = 32;
// A tsvector holds at most 1 MB. A row of this many characters of words stays far below it.
export const CHUNK_CHARS = 100_000;

const wordOf = (match) => match.toLowerCase().slice(0, MAX_WORD_CHARS);

/** The words a query asks for, the last one as a prefix. Null when it holds no word. */
export function queryTerms(query) {
  const words = (String(query ?? '').match(WORD) ?? []).map(wordOf);
  const prefix = words.pop();
  return prefix ? { words: [...new Set(words)].slice(0, MAX_QUERY_WORDS), prefix } : null;
}

/** The distinct words of a conversation, split into one string per index row. Never empty. */
export function conversationChunks({ title, messages } = {}) {
  const words = new Set();
  for (const text of [title, ...(Array.isArray(messages) ? messages.map((message) => message?.text) : [])]) {
    if (typeof text !== 'string') continue;
    for (const [match] of text.matchAll(WORD)) words.add(wordOf(match));
  }
  const chunks = [];
  let chunk = '';
  for (const word of words) {
    if (chunk.length + word.length >= CHUNK_CHARS) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += chunk ? ` ${word}` : word;
  }
  chunks.push(chunk);
  return chunks;
}

const excerpt = (text, at) => {
  const start = Math.max(0, at - 30);
  const end = Math.min(text.length, start + 120);
  return `${start > 0 ? '...' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '...' : ''}`;
};

/**
 * The first message that holds every word of the query, else the first that holds one of them
 * (the words can be spread over messages). Null when only the title matched.
 */
export function findMatch(messages, { words, prefix }) {
  const wanted = new Set(words);
  let partial = null;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (typeof message?.text !== 'string') continue;
    // Splitting into words is the costly part: skip a message that cannot hold any of them.
    const lower = message.text.toLowerCase();
    if (!lower.includes(prefix) && !words.some((word) => lower.includes(word))) continue;
    const missing = new Set(wanted);
    let prefixSeen = false;
    let at = -1;
    for (const match of message.text.matchAll(WORD)) {
      const word = wordOf(match[0]);
      const startsWith = word.startsWith(prefix);
      if (at < 0 && (startsWith || wanted.has(word))) at = match.index;
      prefixSeen ||= startsWith;
      missing.delete(word);
      if (prefixSeen && !missing.size) return { messageId: message.id, snippet: excerpt(message.text, at) };
    }
    if (at >= 0) partial ??= { messageId: message.id, snippet: excerpt(message.text, at) };
  }
  return partial;
}
