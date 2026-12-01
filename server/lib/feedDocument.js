/** Find direct RSS, RDF and Atom item elements in a structurally complete XML document. */

// Consume markup in order so comments, CDATA and nested markup cannot impersonate items.
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/(\p{L}[\w:.-]*)\s*>|<(\p{L}[\w:.-]*)(?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>|[^<]+/uy;
const ROOTS = new Map([['rss', 'rss'], ['feed', 'atom'], ['rdf:RDF', 'rdf']]);

export function readFeedDocument(xml) {
  const stack = [];
  const itemBlocks = [];
  let format;
  let hasChannel = false;
  let offset = xml.charCodeAt(0) === 0xFEFF ? 1 : 0;
  while (offset < xml.length) {
    TOKEN.lastIndex = offset;
    const token = TOKEN.exec(xml);
    if (!token) return null;
    const [raw, closing, opening, selfClosing] = token;
    const parent = stack.at(-1)?.name;
    if (closing) {
      const element = stack.pop();
      if (element?.name !== closing) return null;
      if (element.item) itemBlocks.push(xml.slice(element.start, TOKEN.lastIndex));
    } else if (opening) {
      if (!parent) {
        if (format || !ROOTS.has(opening)) return null;
        format = ROOTS.get(opening);
      }
      const channel = parent === 'rss' && opening === 'channel';
      hasChannel ||= channel;
      const rssItem = parent === 'channel' && stack.length === 2 && format === 'rss' && opening === 'item';
      const rdfItem = parent === 'rdf:RDF' && opening === 'item';
      const atomEntry = parent === 'feed' && opening === 'entry';
      const item = rssItem || rdfItem || atomEntry;
      if (item && selfClosing) return null;
      if (!selfClosing) stack.push({ name: opening, start: offset, item });
    } else if (!parent && raw.trim() && !raw.startsWith('<!--') && !raw.startsWith('<?')) {
      return null;
    }
    offset = TOKEN.lastIndex;
  }
  if (stack.length || !format || (format === 'rss' && !hasChannel)) return null;
  return { format, itemBlocks };
}
