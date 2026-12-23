/**
 * `stripMarkdownEmphasis(text)` unwraps markdown and drops HTML comments, keeping the words; `snippetOf(text)` makes a one-line preview.
 *
 * For strings handed to something that can't read markdown (a model's text encoder, slug builder, TTS, a list row).
 */

/**
 * Leftover lone `*`/`_`/`~` become spaces so an unbalanced marker can't fuse two words.
 * Whitespace is NOT collapsed; callers that need that normalize it themselves.
 */
export function stripMarkdownEmphasis(text) {
  return String(text ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/[*_~]/g, ' ');
}

const SNIPPET_MAX = 160;

/**
 * Collapse a markdown-ish body to one line of preview text.
 */
export function snippetOf(text, max = SNIPPET_MAX) {
  if (typeof text !== 'string') return '';
  const flat = stripMarkdownEmphasis(
    text.replace(/```[\s\S]*?```/g, ' ').replace(/!\[/g, '['),
  )
    .replace(/^[#>\-\s]+/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}
