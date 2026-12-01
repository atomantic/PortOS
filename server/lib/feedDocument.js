/** Find direct RSS, RDF and Atom item elements in a structurally complete XML document. */

// Consume markup in order so comments, CDATA and nested markup cannot impersonate items.
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/(\p{L}[\w:.-]*)\s*>|<(\p{L}[\w:.-]*)(?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>|[^<]+/uy;
// A declaration is only syntax here. Neither its external identifiers nor
// internal entity declarations are resolved, expanded, or passed to the feed parser.
const QUOTED = `(?:"[^"]*"|'[^']*')`;
const DOCTYPE = new RegExp(
  `<!DOCTYPE\\s+([\\w:.-]+)(?:\\s+(?:SYSTEM\\s+${QUOTED}|PUBLIC\\s+${QUOTED}\\s+${QUOTED}))?\\s*`, 'y',
);
const DTD_TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!(?:ELEMENT|ATTLIST|ENTITY|NOTATION)\s+(?:"[^"]*"|'[^']*'|[^<>"'])*>|%[\w:.-]+;|\s+|\]\s*>/y;
const ROOTS = new Map([['rss', 'rss'], ['feed', 'atom'], ['rdf:RDF', 'rdf']]);

function readDocType(xml, offset) {
  DOCTYPE.lastIndex = offset;
  const start = DOCTYPE.exec(xml);
  if (!start) return null;
  let cursor = DOCTYPE.lastIndex;
  if (xml[cursor] === '>') return { root: start[1], end: cursor + 1 };
  if (xml[cursor] !== '[') return null;
  cursor++;
  while (cursor < xml.length) {
    DTD_TOKEN.lastIndex = cursor;
    const token = DTD_TOKEN.exec(xml);
    if (!token) return null;
    cursor = DTD_TOKEN.lastIndex;
    if (token[0].startsWith(']')) return { root: start[1], end: cursor };
  }
  return null;
}

export function readFeedDocument(xml) {
  const stack = [];
  const itemBlocks = [];
  let format;
  let declaredRoot;
  let hasChannel = false;
  let offset = xml.charCodeAt(0) === 0xFEFF ? 1 : 0;
  while (offset < xml.length) {
    if (xml.startsWith('<!DOCTYPE', offset)) {
      if (declaredRoot || format) return null;
      const docType = readDocType(xml, offset);
      if (!docType) return null;
      declaredRoot = docType.root;
      offset = docType.end;
      continue;
    }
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
        if (format || !ROOTS.has(opening) || (declaredRoot && declaredRoot !== opening)) return null;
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
