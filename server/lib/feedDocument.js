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
const ATOM = 'http://www.w3.org/2005/Atom';
const RSS_1 = 'http://purl.org/rss/1.0/';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const ATTR = /([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g;

function namespaceChanges(raw, name, bindings) {
  const changes = new Map();
  for (const [, attribute, doubleQuoted, singleQuoted] of raw.slice(name.length + 1).matchAll(ATTR)) {
    if (attribute !== 'xmlns' && !attribute.startsWith('xmlns:')) continue;
    const prefix = attribute === 'xmlns' ? '' : attribute.slice(6);
    if (!changes.has(prefix)) changes.set(prefix, bindings.get(prefix));
    bindings.set(prefix, doubleQuoted ?? singleQuoted);
  }
  return changes;
}

function restoreBindings(bindings, changes) {
  for (const [prefix, previous] of changes) {
    if (previous === undefined) bindings.delete(prefix);
    else bindings.set(prefix, previous);
  }
}

function elementName(name, bindings) {
  const split = name.indexOf(':');
  const prefix = split < 0 ? '' : name.slice(0, split);
  return { local: name.slice(split + 1), ns: bindings.get(prefix) ?? '', prefixed: split >= 0 };
}

function feedFormat({ local, ns }) {
  if (local === 'rss' && !ns) return 'rss';
  if (local === 'feed' && (!ns || ns === ATOM)) return 'atom';
  if (local === 'RDF' && ns === RDF) return 'rdf';
  return null;
}

// Feed field extraction expects unqualified native tag names. Rewrite
// only those tag names, leaving attributes and character data untouched.
function itemMarkup(xml, item, end) {
  let from = item.start;
  const pieces = [];
  for (const edit of item.edits) {
    pieces.push(xml.slice(from, edit.from), edit.local);
    from = edit.to;
  }
  pieces.push(xml.slice(from, end));
  return pieces.join('');
}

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
  const bindings = new Map();
  let currentItem;
  let nativeNamespace;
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
    const parent = stack.at(-1);
    if (closing) {
      const element = stack.pop();
      if (element?.name !== closing) return null;
      if (currentItem && element.rewrite) {
        currentItem.edits.push({ from: offset + 2, to: offset + 2 + closing.length, local: element.local });
      }
      if (element.item) {
        itemBlocks.push(itemMarkup(xml, currentItem, TOKEN.lastIndex));
        currentItem = null;
      }
      restoreBindings(bindings, element.changes);
    } else if (opening) {
      const changes = namespaceChanges(raw, opening, bindings);
      const { local, ns, prefixed } = elementName(opening, bindings);
      if (prefixed && !ns) return null;
      if (!parent) {
        if (format || (declaredRoot && declaredRoot !== opening)) return null;
        format = feedFormat({ local, ns });
        if (!format) return null;
        nativeNamespace = format === 'rdf' ? RSS_1 : ns;
      }
      const native = ns === nativeNamespace;
      const channel = stack.length === 1 && format === 'rss' && local === 'channel' && native;
      hasChannel ||= channel;
      const rssItem = parent?.channel && local === 'item' && native;
      const rdfItem = stack.length === 1 && format === 'rdf' && local === 'item' && native;
      const atomEntry = stack.length === 1 && format === 'atom' && local === 'entry' && native;
      const item = rssItem || rdfItem || atomEntry;
      if (item && selfClosing) return null;
      if (item) currentItem = { start: offset, edits: [] };
      const rewrite = native && prefixed;
      if (currentItem && rewrite) {
        currentItem.edits.push({ from: offset + 1, to: offset + 1 + opening.length, local });
      }
      if (selfClosing) restoreBindings(bindings, changes);
      else stack.push({ name: opening, local, channel, item, rewrite, changes });
    } else if (!parent && raw.trim() && !raw.startsWith('<!--') && !raw.startsWith('<?')) {
      return null;
    }
    offset = TOKEN.lastIndex;
  }
  if (stack.length || !format || (format === 'rss' && !hasChannel)) return null;
  return { format, itemBlocks };
}
