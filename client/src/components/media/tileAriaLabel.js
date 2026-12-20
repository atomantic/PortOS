// Accessible name for a tile: the verb and kind, plus the trimmed prompt capped
// so screen readers don't recite a multi-paragraph prompt on every focus.
const TILE_NAME_PROMPT_MAX = 120;
export function tileAriaLabel(verb, kind, prompt) {
  const base = `${verb} ${kind}`;
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (!text) return base;
  const capped = text.length > TILE_NAME_PROMPT_MAX ? `${text.slice(0, TILE_NAME_PROMPT_MAX).trimEnd()}…` : text;
  return `${base}: ${capped}`;
}
