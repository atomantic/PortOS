/**
 * `stripChatgptCitations(text)` removes opaque ChatGPT citation tokens while preserving ordinary
 * Markdown and asset links.
 *
 * `OWN_WRITING_MIN_WORDS`: a longer message of the user counts as their own writing.
 *
 * `CHATGPT_ROLE_LABELS`: the speaker names of an imported transcript, by message role.
 */

/** The `source` of an imported conversation's memory. */
export const CHATGPT_SOURCE = 'chatgpt-import';

/** Ends the preview of a conversation too long for its memory. */
export const CHATGPT_CUT_NOTE = '…(transcript truncated — open the full conversation to see everything)';

/** The header an import writes before the transcript. */
export const CHATGPT_CONTENT_HEADER = /^Source: ChatGPT export\n(?:Started: \S+\n)?(?:Updated: \S+\n)?Messages: \d+\n(?:Assets: \d+\n)?\n/;

/** A question to ChatGPT is shorter; a message above this many words is a text of the user's own. */
export const OWN_WRITING_MIN_WORDS = 200;

export const CHATGPT_ROLE_LABELS = Object.freeze({ user: 'You', assistant: 'ChatGPT', system: 'System', tool: 'Tool' });

/** Remove ChatGPT's opaque citation markup without changing ordinary Markdown. */
export function stripChatgptCitations(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\uE200cite\uE202[^\uE200\uE201\r\n]*\uE201/g, '')
    // Some exports omit the closing marker. Match only known reference IDs
    // at a line boundary, never arbitrary text after an unfinished opener.
    .replace(/\uE200cite\uE202turn\d+(?:search|view|fetch|file)\d+(?:\uE202turn\d+(?:search|view|fetch|file)\d+)*(?=\r?\n|$)/g, '')
    // Older imports could cut a token at the preview limit. Only recognize
    // that partial token immediately before the importer's truncation footer.
    .replace(/\uE200cite\uE202[^\uE200\uE201\r\n]*(?=\n\n…\(transcript truncated — open the full conversation to see everything\)$)/g, '');
}
