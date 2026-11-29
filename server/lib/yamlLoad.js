/** Loads one YAML 1.2 document under the CORE schema into plain data: block and flow collections and every scalar style, without tags, anchors, aliases, directives or explicit keys. */

// Scalar resolution, folding, block-scalar chomping and the indentation rules
// follow the js-yaml 4 loader (MIT, Vitaly Puzrin) so documents it accepted
// parse to the same values. Constructs this subset omits are refused with an
// error rather than read as text, the same verdict as malformed YAML.

const NONE = Symbol('none');
const FLOW_IN = 1;
const FLOW_OUT = 2;
const BLOCK_IN = 3;
const BLOCK_OUT = 4;
const CHOMP_CLIP = 1;
const CHOMP_STRIP = 2;
const CHOMP_KEEP = 3;
const MAX_DEPTH = 100;

const NON_PRINTABLE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/;
const FLOAT = /^(?:[-+]?(?:[0-9]+)(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?|\.[0-9]+(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const FLOAT_SPECIAL = /^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const ESCAPES = new Map(Object.entries({
  0: '\x00', a: '\x07', b: '\x08', t: '\x09', '\t': '\x09', n: '\x0A', v: '\x0B', f: '\x0C', r: '\x0D', e: '\x1B',
  ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xA0', L: '\u2028', P: '\u2029',
}));
const HEX_ESCAPE_LENGTH = { x: 2, u: 4, U: 8 };

const isEol = (c) => c === 0x0A || c === 0x0D;
const isWhiteSpace = (c) => c === 0x09 || c === 0x20;
const isWsOrEol = (c) => isWhiteSpace(c) || isEol(c);
const isFlowIndicator = (c) => c === 0x2C || c === 0x5B || c === 0x5D || c === 0x7B || c === 0x7D;
const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';

const hexValue = (c) => {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  const lower = c | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1;
};

const charFromCodepoint = (code) => (code <= 0xFFFF
  ? String.fromCharCode(code)
  : String.fromCharCode(((code - 0x010000) >> 10) + 0xD800, ((code - 0x010000) & 0x03FF) + 0xDC00));

const foldedBreaks = (count) => (count === 1 ? ' ' : count > 1 ? '\n'.repeat(count - 1) : '');

/** CORE-schema integer: decimal (leading zeros allowed) or 0b / 0o / 0x after an optional sign. */
function parseInteger(text) {
  let sign = 1;
  let body = text;
  if (body[0] === '-' || body[0] === '+') {
    if (body[0] === '-') sign = -1;
    body = body.slice(1);
  }
  if (body === '0') return 0;
  const radix = body[0] === '0' ? { b: 2, x: 16, o: 8 }[body[1]] : undefined;
  return radix ? sign * Number.parseInt(body.slice(2), radix) : sign * Number.parseInt(body, 10);
}

function isInteger(text) {
  const body = text[0] === '-' || text[0] === '+' ? text.slice(1) : text;
  if (body === '0') return true;
  const pattern = body[0] === '0' && 'bxo'.includes(body[1])
    ? { b: /^0b[01]+$/, x: /^0x[0-9a-fA-F]+$/, o: /^0o[0-7]+$/ }[body[1]]
    : /^[0-9]+$/;
  return pattern.test(body) && Number.isFinite(parseInteger(text));
}

function parseFloatScalar(text) {
  let value = text.toLowerCase();
  const sign = value[0] === '-' ? -1 : 1;
  if (value[0] === '-' || value[0] === '+') value = value.slice(1);
  if (value === '.inf') return sign === 1 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  if (value === '.nan') return Number.NaN;
  return sign * Number.parseFloat(value);
}

/** Resolve an untagged plain scalar: null, bool, int, float, otherwise the string itself. */
function resolvePlainScalar(text) {
  if (text === '~' || text === 'null' || text === 'Null' || text === 'NULL') return null;
  if (text === 'true' || text === 'True' || text === 'TRUE') return true;
  if (text === 'false' || text === 'False' || text === 'FALSE') return false;
  if (isInteger(text)) return parseInteger(text);
  if (FLOAT.test(text) && (Number.isFinite(Number.parseFloat(text)) || FLOAT_SPECIAL.test(text))) return parseFloatScalar(text);
  return text;
}

/**
 * Parse a YAML document. Returns `undefined` for empty input and `null` for a
 * document holding only comments or whitespace. Throws an `Error` whose
 * `reason` names the defect (and whose message adds `line:column`) on malformed
 * YAML, on more than one document, or on an omitted construct.
 * @param {string} input
 * @returns {unknown}
 */
export function loadYaml(input) {
  let src = String(input);
  if (src.length !== 0) {
    if (!isEol(src.charCodeAt(src.length - 1))) src += '\n';
    if (src.charCodeAt(0) === 0xFEFF) src = src.slice(1);
  }
  const length = src.length;
  let pos = 0;
  let line = 0;
  let lineStart = 0;
  let lineIndent = 0;
  let firstTabInLine = -1;
  let depth = 0;

  const fail = (reason, at = pos) => {
    const before = src.slice(0, at);
    const lineNumber = (before.match(/\r\n|\r|\n/g) || []).length + 1;
    const column = at - Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r'));
    throw Object.assign(new Error(`${reason} (${lineNumber}:${column})`), { reason });
  };
  const unsupported = (feature) => fail(`YAML ${feature} are not supported`);

  const nullAt = src.indexOf('\0');
  if (nullAt !== -1) fail('null byte is not allowed in input', nullAt);
  src += '\0';
  const charAt = (index) => src.charCodeAt(index);

  function capture(start, end, quoted) {
    if (start >= end) return '';
    const text = src.slice(start, end);
    if (quoted) {
      for (let index = 0; index < text.length; index += 1) {
        const c = text.charCodeAt(index);
        if (!(c === 0x09 || c >= 0x20)) fail('expected valid JSON character');
      }
    } else if (NON_PRINTABLE.test(text)) {
      fail('the stream contains non-printable characters');
    }
    return text;
  }

  function readLineBreak() {
    const c = charAt(pos);
    if (c === 0x0A) pos += 1;
    else if (c === 0x0D) {
      pos += 1;
      if (charAt(pos) === 0x0A) pos += 1;
    } else fail('a line break is expected');
    line += 1;
    lineStart = pos;
    firstTabInLine = -1;
  }

  /** Skip white space, optionally comments, and line breaks; returns how many line breaks were crossed. */
  function skipSeparationSpace(allowComments) {
    let breaks = 0;
    let c = charAt(pos);
    while (c !== 0) {
      while (isWhiteSpace(c)) {
        if (c === 0x09 && firstTabInLine === -1) firstTabInLine = pos;
        pos += 1;
        c = charAt(pos);
      }
      if (allowComments && c === 0x23) {
        do {
          pos += 1;
          c = charAt(pos);
        } while (!isEol(c) && c !== 0);
      }
      if (!isEol(c)) break;
      readLineBreak();
      c = charAt(pos);
      breaks += 1;
      lineIndent = 0;
      while (c === 0x20) {
        lineIndent += 1;
        pos += 1;
        c = charAt(pos);
      }
    }
    return breaks;
  }

  const atDocumentSeparator = () => {
    const c = charAt(pos);
    return (c === 0x2D || c === 0x2E) && charAt(pos + 1) === c && charAt(pos + 2) === c
      && (charAt(pos + 3) === 0 || isWsOrEol(charAt(pos + 3)));
  };

  function readPlainScalar(nodeIndent, withinFlow) {
    let c = charAt(pos);
    if (isWsOrEol(c) || isFlowIndicator(c) || '#&*!|>\'"%@`'.includes(String.fromCharCode(c))) return NONE;
    if ((c === 0x3F || c === 0x2D) && (isWsOrEol(charAt(pos + 1)) || (withinFlow && isFlowIndicator(charAt(pos + 1))))) return NONE;
    let text = '';
    let captureStart = pos;
    let captureEnd = pos;
    let pendingBreak = false;
    let breakLine = line;
    while (c !== 0) {
      if (c === 0x3A) {
        const next = charAt(pos + 1);
        if (isWsOrEol(next) || (withinFlow && isFlowIndicator(next))) break;
      } else if (c === 0x23) {
        if (isWsOrEol(charAt(pos - 1))) break;
      } else if ((pos === lineStart && atDocumentSeparator()) || (withinFlow && isFlowIndicator(c))) {
        break;
      } else if (isEol(c)) {
        const saved = { line, lineStart, lineIndent };
        breakLine = line;
        skipSeparationSpace(false);
        if (lineIndent >= nodeIndent) {
          pendingBreak = true;
          c = charAt(pos);
          continue;
        }
        pos = captureEnd;
        ({ line, lineStart, lineIndent } = saved);
        break;
      }
      if (pendingBreak) {
        text += capture(captureStart, captureEnd, false) + foldedBreaks(line - breakLine);
        captureStart = captureEnd = pos;
        pendingBreak = false;
      }
      if (!isWhiteSpace(c)) captureEnd = pos + 1;
      pos += 1;
      c = charAt(pos);
    }
    text += capture(captureStart, captureEnd, false);
    return text ? text : NONE;
  }

  function readSingleQuotedScalar() {
    if (charAt(pos) !== 0x27) return NONE;
    let text = '';
    pos += 1;
    let captureStart = pos;
    let captureEnd = pos;
    let c = charAt(pos);
    while (c !== 0) {
      if (c === 0x27) {
        text += capture(captureStart, pos, true);
        pos += 1;
        if (charAt(pos) !== 0x27) return text;
        captureStart = pos;
        pos += 1;
        captureEnd = pos;
      } else if (isEol(c)) {
        text += capture(captureStart, captureEnd, true) + foldedBreaks(skipSeparationSpace(false));
        captureStart = captureEnd = pos;
      } else if (pos === lineStart && atDocumentSeparator()) {
        fail('unexpected end of the document within a single quoted scalar');
      } else {
        pos += 1;
        if (!isWhiteSpace(c)) captureEnd = pos;
      }
      c = charAt(pos);
    }
    return fail('unexpected end of the stream within a single quoted scalar');
  }

  function readDoubleQuotedScalar() {
    if (charAt(pos) !== 0x22) return NONE;
    let text = '';
    pos += 1;
    let captureStart = pos;
    let captureEnd = pos;
    let c = charAt(pos);
    while (c !== 0) {
      if (c === 0x22) {
        text += capture(captureStart, pos, true);
        pos += 1;
        return text;
      }
      if (c === 0x5C) {
        text += capture(captureStart, pos, true);
        pos += 1;
        c = charAt(pos);
        const escapeChar = String.fromCharCode(c);
        if (isEol(c)) {
          skipSeparationSpace(false);
        } else if (ESCAPES.has(escapeChar)) {
          text += ESCAPES.get(escapeChar);
          pos += 1;
        } else if (HEX_ESCAPE_LENGTH[escapeChar]) {
          let code = 0;
          for (let remaining = HEX_ESCAPE_LENGTH[escapeChar]; remaining > 0; remaining -= 1) {
            pos += 1;
            const digit = hexValue(charAt(pos));
            if (digit < 0) fail('expected hexadecimal character');
            code = (code << 4) + digit;
          }
          text += charFromCodepoint(code);
          pos += 1;
        } else {
          fail('unknown escape sequence');
        }
        captureStart = captureEnd = pos;
      } else if (isEol(c)) {
        text += capture(captureStart, captureEnd, true) + foldedBreaks(skipSeparationSpace(false));
        captureStart = captureEnd = pos;
      } else if (pos === lineStart && atDocumentSeparator()) {
        fail('unexpected end of the document within a double quoted scalar');
      } else {
        pos += 1;
        if (!isWhiteSpace(c)) captureEnd = pos;
      }
      c = charAt(pos);
    }
    return fail('unexpected end of the stream within a double quoted scalar');
  }

  function readBlockScalar(nodeIndent) {
    let c = charAt(pos);
    if (c !== 0x7C && c !== 0x3E) return NONE;
    const folding = c === 0x3E;
    let chomping = CHOMP_CLIP;
    let detectedIndent = false;
    let textIndent = nodeIndent;
    let emptyLines = 0;
    let atMoreIndented = false;
    let didReadContent = false;
    let text = '';
    for (;;) {
      pos += 1;
      c = charAt(pos);
      if (c === 0x2B || c === 0x2D) {
        if (chomping !== CHOMP_CLIP) fail('repeat of a chomping mode identifier');
        chomping = c === 0x2B ? CHOMP_KEEP : CHOMP_STRIP;
      } else if (c >= 0x30 && c <= 0x39) {
        if (c === 0x30) fail('bad explicit indentation width of a block scalar; it cannot be less than one');
        if (detectedIndent) fail('repeat of an indentation width identifier');
        textIndent = nodeIndent + (c - 0x30) - 1;
        detectedIndent = true;
      } else break;
    }
    if (isWhiteSpace(c)) {
      do {
        pos += 1;
        c = charAt(pos);
      } while (isWhiteSpace(c));
      if (c === 0x23) {
        do {
          pos += 1;
          c = charAt(pos);
        } while (!isEol(c) && c !== 0);
      }
    }
    while (c !== 0) {
      readLineBreak();
      lineIndent = 0;
      c = charAt(pos);
      while ((!detectedIndent || lineIndent < textIndent) && c === 0x20) {
        lineIndent += 1;
        pos += 1;
        c = charAt(pos);
      }
      if (!detectedIndent && lineIndent > textIndent) textIndent = lineIndent;
      if (isEol(c)) {
        emptyLines += 1;
        continue;
      }
      if (!detectedIndent && textIndent === 0) fail('missing indentation for block scalar');
      if (lineIndent < textIndent) {
        if (chomping === CHOMP_KEEP) text += '\n'.repeat(didReadContent ? 1 + emptyLines : emptyLines);
        else if (chomping === CHOMP_CLIP && didReadContent) text += '\n';
        break;
      }
      if (!folding) {
        text += '\n'.repeat(didReadContent ? 1 + emptyLines : emptyLines);
      } else if (isWhiteSpace(c)) {
        // More-indented lines keep their breaks, except before the first content line.
        atMoreIndented = true;
        text += '\n'.repeat(didReadContent ? 1 + emptyLines : emptyLines);
      } else if (atMoreIndented) {
        atMoreIndented = false;
        text += '\n'.repeat(emptyLines + 1);
      } else if (emptyLines === 0) {
        if (didReadContent) text += ' ';
      } else {
        text += '\n'.repeat(emptyLines);
      }
      didReadContent = true;
      detectedIndent = true;
      emptyLines = 0;
      const start = pos;
      while (!isEol(c) && c !== 0) {
        pos += 1;
        c = charAt(pos);
      }
      text += capture(start, pos, false);
    }
    return text;
  }

  /** Add one key/value; keys stringify like a JS property name, and duplicates are refused. */
  function storePair(target, keyNode, value, keyPos) {
    let key = keyNode;
    if (Array.isArray(key)) {
      key = key.map((item) => {
        if (Array.isArray(item)) fail('nested arrays are not supported inside keys');
        return isPlainObject(item) ? '[object Object]' : item;
      });
    }
    if (isPlainObject(key)) key = '[object Object]';
    key = String(key);
    const mapping = target ?? {};
    if (Object.hasOwn(mapping, key)) fail('duplicated mapping key', keyPos);
    // An own `__proto__` data property, never the prototype setter.
    Object.defineProperty(mapping, key, { value, enumerable: true, writable: true, configurable: true });
    return mapping;
  }

  function readFlowCollection(nodeIndent) {
    let c = charAt(pos);
    if (c !== 0x5B && c !== 0x7B) return NONE;
    const isMapping = c === 0x7B;
    const terminator = isMapping ? 0x7D : 0x5D;
    const result = isMapping ? {} : [];
    let readNext = true;
    pos += 1;
    c = charAt(pos);
    while (c !== 0) {
      skipSeparationSpace(true);
      c = charAt(pos);
      if (c === terminator) {
        pos += 1;
        return result;
      }
      if (!readNext) fail('missed comma between flow collection entries');
      if (c === 0x2C) fail("expected the node content, but found ','");
      if (c === 0x3F && isWsOrEol(charAt(pos + 1))) unsupported('explicit mapping keys');
      const entryLine = line;
      const entryPos = pos;
      const keyNode = composeNode(nodeIndent, FLOW_IN, false, true);
      const key = keyNode === NONE ? null : keyNode;
      skipSeparationSpace(true);
      c = charAt(pos);
      let isPair = false;
      let value = null;
      if (line === entryLine && c === 0x3A) {
        isPair = true;
        pos += 1;
        skipSeparationSpace(true);
        const valueNode = composeNode(nodeIndent, FLOW_IN, false, true);
        if (valueNode !== NONE) value = valueNode;
      }
      if (isMapping) storePair(result, key, value, entryPos);
      else result.push(isPair ? storePair(null, key, value, entryPos) : key);
      skipSeparationSpace(true);
      c = charAt(pos);
      readNext = c === 0x2C;
      if (readNext) {
        pos += 1;
        c = charAt(pos);
      }
    }
    return fail('unexpected end of the stream within a flow collection');
  }

  function readBlockSequence(nodeIndent) {
    if (firstTabInLine !== -1) return NONE;
    const items = [];
    let detected = false;
    let c = charAt(pos);
    while (c !== 0) {
      if (firstTabInLine !== -1) fail('tab characters must not be used in indentation', firstTabInLine);
      if (c !== 0x2D || !isWsOrEol(charAt(pos + 1))) break;
      detected = true;
      pos += 1;
      if (skipSeparationSpace(true) && lineIndent <= nodeIndent) {
        items.push(null);
        c = charAt(pos);
        continue;
      }
      const entryLine = line;
      const item = composeNode(nodeIndent, BLOCK_IN, false, true);
      items.push(item === NONE ? null : item);
      skipSeparationSpace(true);
      c = charAt(pos);
      if ((line === entryLine || lineIndent > nodeIndent) && c !== 0) fail('bad indentation of a sequence entry');
      if (lineIndent < nodeIndent) break;
    }
    return detected ? items : NONE;
  }

  /**
   * Read a block mapping whose keys sit at `nodeIndent`. When the first node is
   * not followed by `:` it is not a key at all, and that node is returned as-is.
   */
  function readBlockMapping(nodeIndent, flowIndent) {
    if (firstTabInLine !== -1) return NONE;
    const mapping = {};
    let detected = false;
    let c = charAt(pos);
    while (c !== 0) {
      if (firstTabInLine !== -1) fail('tab characters must not be used in indentation', firstTabInLine);
      const entryLine = line;
      if ((c === 0x3F || c === 0x3A) && isWsOrEol(charAt(pos + 1))) {
        if (c === 0x3F) unsupported('explicit mapping keys');
        fail('incomplete explicit mapping pair; a key node is missed; or followed by a non-tabulated empty line');
      }
      const keyPos = pos;
      const keyNode = composeNode(flowIndent, FLOW_OUT, false, true);
      if (keyNode === NONE) break;
      if (line !== entryLine) {
        if (detected) fail('can not read a block mapping entry; a multiline key may not be an implicit key');
        return keyNode;
      }
      c = charAt(pos);
      while (isWhiteSpace(c)) {
        pos += 1;
        c = charAt(pos);
      }
      if (c !== 0x3A) {
        if (detected) fail('can not read an implicit mapping pair; a colon is missed');
        return keyNode;
      }
      pos += 1;
      if (!isWsOrEol(charAt(pos))) fail('a whitespace character is expected after the key-value separator within a block mapping');
      detected = true;
      const valueNode = composeNode(nodeIndent, BLOCK_OUT, true, false);
      storePair(mapping, keyNode, valueNode === NONE ? null : valueNode, keyPos);
      skipSeparationSpace(true);
      c = charAt(pos);
      if ((line === entryLine || lineIndent > nodeIndent) && c !== 0) fail('bad indentation of a mapping entry');
      if (lineIndent < nodeIndent) break;
    }
    return detected ? mapping : NONE;
  }

  function composeNode(parentIndent, context, allowToSeek, allowCompact) {
    if (depth >= MAX_DEPTH) fail(`nesting exceeded maxDepth (${MAX_DEPTH})`);
    depth += 1;
    const blockStyles = context === BLOCK_OUT || context === BLOCK_IN;
    let indentStatus = 1;
    let atNewLine = false;
    if (allowToSeek && skipSeparationSpace(true)) {
      atNewLine = true;
      indentStatus = Math.sign(lineIndent - parentIndent);
    }
    let result = NONE;
    if (indentStatus === 1 || context === BLOCK_OUT) {
      const flowIndent = context === FLOW_IN || context === FLOW_OUT ? parentIndent : parentIndent + 1;
      const blockIndent = pos - lineStart;
      const allowBlockCollections = blockStyles && (atNewLine || allowCompact);
      if (indentStatus === 1) {
        const c = charAt(pos);
        if (c === 0x21 || c === 0x26) unsupported('tags and anchors');
        if (c === 0x2A) unsupported('aliases');
        if (allowBlockCollections) {
          result = readBlockSequence(blockIndent);
          if (result === NONE) result = readBlockMapping(blockIndent, flowIndent);
        }
        if (result === NONE) result = readFlowCollection(flowIndent);
        if (result === NONE && blockStyles) result = readBlockScalar(flowIndent);
        if (result === NONE) result = readSingleQuotedScalar();
        if (result === NONE) result = readDoubleQuotedScalar();
        if (result === NONE) {
          const plain = readPlainScalar(flowIndent, context === FLOW_IN);
          if (plain !== NONE) result = resolvePlainScalar(plain);
        }
      } else if (indentStatus === 0 && allowBlockCollections) {
        // A block sequence may sit at its parent mapping key's indentation.
        result = readBlockSequence(blockIndent);
      }
    }
    depth -= 1;
    return result;
  }

  const documents = [];
  function readDocument() {
    skipSeparationSpace(true);
    if (lineIndent === 0 && charAt(pos) === 0x25) unsupported('directives');
    if (lineIndent === 0 && charAt(pos) === 0x2D && charAt(pos + 1) === 0x2D && charAt(pos + 2) === 0x2D) {
      pos += 3;
      skipSeparationSpace(true);
    }
    const node = composeNode(lineIndent - 1, BLOCK_OUT, false, true);
    skipSeparationSpace(true);
    documents.push(node === NONE ? null : node);
    if (pos === lineStart && atDocumentSeparator()) {
      if (charAt(pos) === 0x2E) {
        pos += 3;
        skipSeparationSpace(true);
      }
      return;
    }
    if (pos < length - 1) fail('end of the stream or a document separator is expected');
  }

  while (charAt(pos) === 0x20) {
    lineIndent += 1;
    pos += 1;
  }
  while (pos < length - 1) readDocument();
  if (documents.length > 1) fail('expected a single document in the stream, but found more');
  return documents[0];
}
