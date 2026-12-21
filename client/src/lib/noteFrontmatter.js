// Mirrors server/services/obsidian.js splitNoteFrontmatter: GET note returns the
// markdown once as `content`, so clients strip the leading YAML block themselves.
export function stripNoteFrontmatter(content) {
  if (typeof content !== 'string') return '';
  if (!content.startsWith('---')) return content;
  const endIndex = content.indexOf('---', 3);
  return endIndex === -1 ? content : content.slice(endIndex + 3).trim();
}
