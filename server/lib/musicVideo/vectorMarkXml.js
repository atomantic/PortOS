/** Strict XML reader for static SVG marks: elements, attributes, references and comments; every other construct is refused. */

// It accepts the documents the saxes@6.0.0 intake accepted for marks and refuses the rest with
// the same mark messages; only well-formedness messages are worded differently. Namespaces,
// DTDs, entity declarations, CDATA and text content are never read: qualified names fail the
// mark allowlist and the other constructs are refused. A version 1.1 declaration is accepted,
// but the document is still read under XML 1.0 character rules. References are decoded here
// rather than by lib/xmlEntities.js, which by design leaves unknown or malformed ones in place.

const STATIC_ONLY = 'SVG marks allow only static shapes and groups';
const NO_TEXT = 'Text content is not supported in SVG marks';
const S = '[ \\t\\n\\r]';
const NAME_START = ':A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const NAME = `[${NAME_START}][${NAME_START}.0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040-]*`;
const NAME_AT = new RegExp(NAME, 'uy');
const SPACE_RUN = new RegExp(`${S}*`, 'y');
const ATTRIBUTE = new RegExp(`(${NAME})${S}*=${S}*(?:"([^"]*)"|'([^']*)')`, 'uy');
const END_TAG = new RegExp(`</(${NAME})${S}*>`, 'uy');
const pair = (name, value) => `${S}+${name}${S}*=${S}*(?:"${value}"|'${value}')`;
const XML_DECLARATION = new RegExp(
  `<\\?xml${pair('version', '1\\.[0-9]+')}(?:${pair('encoding', '[A-Za-z][\\w.-]*')})?(?:${pair('standalone', '(?:yes|no)')})?${S}*\\?>`, 'y');
const NOT_CHAR = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
// One pass decodes references and applies attribute-value normalization to raw whitespace, so
// decoded characters are never re-read.
const REFERENCE = /&(?:#x([\da-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));|&|\r\n?|[\t\n]/g;
const PREDEFINED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const isXmlChar = code => code === 0x9 || code === 0xA || code === 0xD || (code >= 0x20 && code <= 0xD7FF)
  || (code >= 0xE000 && code <= 0xFFFD) || (code >= 0x10000 && code <= 0x10FFFF);

/** Reads `svg`, calling `open(name, attributes)` and `close()` for each element in document order; throws on anything else. */
export function readVectorMarkXml(svg, { open, close }) {
  const malformed = (at, reason) => {
    const lines = svg.slice(0, at).split(/\r\n?|\n/);
    throw new Error(`Malformed SVG mark XML at line ${lines.length}, column ${lines.at(-1).length + 1}: ${reason}`);
  };
  const decode = (raw, offset) => raw.replace(REFERENCE, (match, hex, decimal, entity, index) => {
    if (entity) return PREDEFINED[entity];
    if (match === '&') malformed(offset + index, 'expected an entity or character reference');
    if (!hex && !decimal) return ' ';
    const code = Number.parseInt(hex ?? decimal, hex ? 16 : 10);
    if (!isXmlChar(code)) malformed(offset + index, `${match} is not an XML character`);
    return String.fromCodePoint(code);
  });
  const skipSpace = from => {
    SPACE_RUN.lastIndex = from;
    SPACE_RUN.test(svg);
    return SPACE_RUN.lastIndex;
  };
  const tags = [];
  let rooted = false;
  // The first disallowed character fails the document once reading passes it, so whatever the
  // mark compiler would refuse earlier in the document is still reported first, as in saxes.
  const disallowed = NOT_CHAR.exec(svg)?.index ?? Infinity;
  const reach = end => {
    if (disallowed < end) malformed(disallowed, 'disallowed character');
  };
  const refuse = (end, message) => {
    reach(end);
    throw new Error(message);
  };

  function characters(from, to, beforeMarkup) {
    const run = svg.slice(from, to);
    if (tags.length) {
      const marker = run.indexOf(']]>');
      if (marker >= 0) malformed(from + marker, '"]]>" in character data');
      // A run cut off by the end of input is reported as the unclosed element instead.
      if (decode(run, from).trim() && beforeMarkup) refuse(to, NO_TEXT);
      return;
    }
    // Outside the root only XML whitespace may appear. As in saxes, a run that reaches markup is
    // judged as text before its stray characters fail as XML.
    const reference = run.indexOf('&');
    if (reference >= 0) malformed(from + reference, 'character data outside the root element');
    if (beforeMarkup && run.trim()) refuse(to, NO_TEXT);
    const stray = run.search(/[^ \t\n\r]/);
    if (stray >= 0) malformed(from + stray, 'character data outside the root element');
  }

  function instruction(at) {
    NAME_AT.lastIndex = at + 2;
    const target = NAME_AT.exec(svg)?.[0];
    if (!target) malformed(at + 2, 'processing instruction without a target');
    const after = at + 2 + target.length;
    if (!/[ \t\n\r?]/.test(svg[after] ?? '')) malformed(after, 'invalid processing instruction target');
    if (target.toLowerCase() === 'xml') malformed(at, 'the XML declaration must start the document');
    const end = svg.indexOf('?>', after);
    if (end < 0) malformed(at, 'unterminated processing instruction');
    refuse(end + 2, STATIC_ONLY);
  }

  function endTag(at) {
    END_TAG.lastIndex = at;
    const match = END_TAG.exec(svg);
    if (!match) malformed(at, 'malformed end tag');
    if (tags.at(-1) !== match[1]) malformed(at, tags.length ? `</${match[1]}> does not close <${tags.at(-1)}>` : `</${match[1]}> closes no element`);
    tags.pop();
    close();
    return END_TAG.lastIndex;
  }

  function startTag(at) {
    NAME_AT.lastIndex = at + 1;
    const name = NAME_AT.exec(svg)?.[0];
    if (!name) malformed(at + 1, 'invalid element name');
    if (rooted && !tags.length) malformed(at, 'content after the root element');
    if (!svg.includes('>', at)) malformed(at, `<${name}> start tag is cut off`);
    rooted = true;
    const attributes = Object.create(null);
    let i = at + 1 + name.length;
    for (;;) {
      const spaced = skipSpace(i);
      if (svg[spaced] === '>' || svg.startsWith('/>', spaced)) {
        const selfClosing = svg[spaced] === '/';
        reach(spaced + 1);
        open(name, attributes);
        if (selfClosing) close();
        else tags.push(name);
        return spaced + (selfClosing ? 2 : 1);
      }
      if (spaced === i) malformed(i, 'expected whitespace, ">" or "/>"');
      ATTRIBUTE.lastIndex = spaced;
      const match = ATTRIBUTE.exec(svg);
      if (!match) malformed(spaced, 'malformed attribute');
      const [whole, key, doubleQuoted, singleQuoted] = match;
      const raw = doubleQuoted ?? singleQuoted;
      const valueAt = spaced + whole.length - raw.length - 1;
      if (raw.includes('<')) malformed(valueAt + raw.indexOf('<'), '"<" in an attribute value');
      if (key in attributes) malformed(spaced, `duplicate attribute ${key}`);
      attributes[key] = decode(raw, valueAt);
      i = ATTRIBUTE.lastIndex;
    }
  }

  function markup(at) {
    if (svg.startsWith('<!--', at)) {
      const end = svg.indexOf('--', at + 4);
      if (end < 0) malformed(at, 'unterminated comment');
      if (svg[end + 2] !== '>') malformed(end, '"--" inside a comment');
      return end + 3;
    }
    if (svg.startsWith('<![CDATA[', at)) {
      if (!tags.length) malformed(at, 'CDATA outside the root element');
      const end = svg.indexOf(']]>', at + 9);
      if (end < 0) malformed(at, 'unterminated CDATA section');
      refuse(end + 3, STATIC_ONLY);
    }
    if (svg.startsWith('<!DOCTYPE', at)) {
      if (rooted) malformed(at, 'document type declaration after the root element');
      // Refused whatever follows, including an internal subset saxes would have read to its end.
      refuse(svg.indexOf('>', at) + 1 || svg.length, STATIC_ONLY);
    }
    if (svg[at + 1] === '!') malformed(at, 'unsupported markup declaration');
    if (svg[at + 1] === '?') return instruction(at);
    if (svg[at + 1] === '/') return endTag(at);
    return startTag(at);
  }

  let i = svg.charCodeAt(0) === 0xFEFF ? 1 : 0;
  if (/^<\?xml[ \t\n\r?]/.test(svg.slice(i, i + 6))) {
    XML_DECLARATION.lastIndex = i;
    if (!XML_DECLARATION.test(svg)) malformed(i, 'invalid XML declaration');
    i = XML_DECLARATION.lastIndex;
  }
  while (i < svg.length) {
    const at = svg.indexOf('<', i);
    if (at !== i) characters(i, at < 0 ? svg.length : at, at >= 0);
    if (at < 0) break;
    i = markup(at);
  }
  reach(Infinity);
  if (!rooted) malformed(svg.length, 'no root element');
  if (tags.length) malformed(svg.length, `<${tags.at(-1)}> is never closed`);
}
