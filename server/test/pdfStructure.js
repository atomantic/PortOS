/**
 * Test-only PDF reader that validates the cross-reference table against real object offsets and summarizes pages, text runs and images.
 *
 * PDF viewers are lenient: a file whose xref offsets or stream lengths are off
 * by a byte usually still opens, so an export test that only checks `%PDF-`
 * and `%%EOF` cannot see a broken serializer. `readPdf` therefore resolves
 * every object through the classic xref table and requires it to start
 * exactly at its recorded offset with a matching number, and every stream to
 * end exactly where its `/Length` says. `summarizePdf` then interprets each
 * page's content stream into one line per text run and image draw, so parity
 * snapshots compare what a reader would actually render.
 *
 * Scope: the classic-xref, single-revision files the PDF exports produce
 * (no cross-reference streams, object streams or incremental updates).
 */

import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITERS = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)));
const XREF_ENTRY = /^(\d{10}) (\d{5}) ([nf])(?: \n| \r|\r\n)$/;
const winAnsi = new TextDecoder('windows-1252');

const name = (value) => ({ type: 'name', value });
const isName = (v, value) => v?.type === 'name' && (value === undefined || v.value === value);

function skipWhitespace(s) {
  while (s.pos < s.buf.length) {
    const c = s.buf[s.pos];
    if (WHITESPACE.has(c)) s.pos++;
    else if (c === 0x25) {
      while (s.pos < s.buf.length && s.buf[s.pos] !== 0x0a && s.buf[s.pos] !== 0x0d) s.pos++;
    } else break;
  }
}

function readRegular(s) {
  const start = s.pos;
  while (s.pos < s.buf.length && !WHITESPACE.has(s.buf[s.pos]) && !DELIMITERS.has(s.buf[s.pos])) s.pos++;
  return s.buf.toString('latin1', start, s.pos);
}

function parseName(s) {
  s.pos++; // '/'
  return name(readRegular(s).replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))));
}

const LITERAL_ESCAPES = { n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, f: 0x0c, '(': 0x28, ')': 0x29, '\\': 0x5c };

function parseLiteralString(s) {
  s.pos++; // '('
  const out = [];
  let depth = 1;
  while (s.pos < s.buf.length) {
    const c = s.buf[s.pos++];
    if (c === 0x5c) {
      const e = String.fromCharCode(s.buf[s.pos]);
      if (e in LITERAL_ESCAPES) { out.push(LITERAL_ESCAPES[e]); s.pos++; continue; }
      if (/[0-7]/.test(e)) {
        let oct = '';
        while (oct.length < 3 && /[0-7]/.test(String.fromCharCode(s.buf[s.pos]))) oct += String.fromCharCode(s.buf[s.pos++]);
        out.push(Number.parseInt(oct, 8) & 0xff);
        continue;
      }
      if (s.buf[s.pos] === 0x0d) s.pos++;
      if (s.buf[s.pos] === 0x0a) s.pos++;
      continue; // backslash-EOL is a line continuation; any other escape is dropped
    }
    if (c === 0x28) depth++;
    if (c === 0x29 && --depth === 0) return { type: 'string', bytes: Buffer.from(out) };
    out.push(c);
  }
  throw new Error('unterminated literal string');
}

function parseHexString(s) {
  const end = s.buf.indexOf(0x3e, s.pos);
  if (end < 0) throw new Error('unterminated hex string');
  let hex = s.buf.toString('latin1', s.pos + 1, end).replace(/\s+/g, '');
  if (!/^[0-9A-Fa-f]*$/.test(hex)) throw new Error(`invalid hex string <${hex}>`);
  if (hex.length % 2) hex += '0';
  s.pos = end + 1;
  return { type: 'string', bytes: Buffer.from(hex, 'hex') };
}

function parseValue(s) {
  skipWhitespace(s);
  const c = s.buf[s.pos];
  if (c === 0x2f) return parseName(s);
  if (c === 0x28) return parseLiteralString(s);
  if (c === 0x3c && s.buf[s.pos + 1] === 0x3c) {
    s.pos += 2;
    const entries = Object.create(null);
    for (;;) {
      skipWhitespace(s);
      if (s.buf[s.pos] === 0x3e && s.buf[s.pos + 1] === 0x3e) { s.pos += 2; return { type: 'dict', entries }; }
      const key = parseValue(s);
      if (!isName(key)) throw new Error(`dictionary key is not a name at byte ${s.pos}`);
      entries[key.value] = parseValue(s);
    }
  }
  if (c === 0x3c) return parseHexString(s);
  if (c === 0x5b) {
    s.pos++;
    const items = [];
    for (;;) {
      skipWhitespace(s);
      if (s.buf[s.pos] === 0x5d) { s.pos++; return items; }
      items.push(parseValue(s));
    }
  }
  const token = readRegular(s);
  if (token === '') throw new Error(`unexpected byte 0x${(c ?? 0).toString(16)} at ${s.pos}`);
  if (token === 'true' || token === 'false') return token === 'true';
  if (token === 'null') return null;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token)) return { type: 'operator', value: token };
  if (/^\d+$/.test(token)) {
    const save = s.pos;
    skipWhitespace(s);
    const gen = readRegular(s);
    if (/^\d+$/.test(gen)) {
      skipWhitespace(s);
      if (s.buf[s.pos] === 0x52 && (s.pos + 1 >= s.buf.length || WHITESPACE.has(s.buf[s.pos + 1]) || DELIMITERS.has(s.buf[s.pos + 1]))) {
        s.pos++;
        return { type: 'ref', num: Number(token), gen: Number(gen) };
      }
    }
    s.pos = save;
  }
  return Number(token);
}

function expectKeyword(s, keyword) {
  skipWhitespace(s);
  const token = readRegular(s);
  if (token !== keyword) throw new Error(`expected "${keyword}" at byte ${s.pos}, found "${token}"`);
}

/**
 * Parse and structurally validate a PDF. Throws on a malformed header,
 * trailer, xref table, object offset, object number or stream length.
 */
export function readPdf(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = /^%PDF-(\d\.\d)\r?\n/.exec(buf.toString('latin1', 0, 16));
  if (!header) throw new Error('missing %PDF- header line');
  const tail = /startxref\r?\n(\d+)\r?\n%%EOF\r?\n?$/.exec(buf.toString('latin1', Math.max(0, buf.length - 64)));
  if (!tail) throw new Error('file does not end with startxref / %%EOF');

  const s = { buf, pos: Number(tail[1]) };
  if (buf.toString('latin1', s.pos, s.pos + 4) !== 'xref') throw new Error(`startxref ${tail[1]} does not point at "xref"`);
  s.pos += 4;
  const entries = [];
  for (;;) {
    skipWhitespace(s);
    const word = readRegular(s);
    if (word === 'trailer') break;
    skipWhitespace(s);
    const count = Number(readRegular(s));
    if (!/^\d+$/.test(word) || !Number.isInteger(count)) throw new Error('malformed xref subsection header');
    skipWhitespace(s);
    for (let i = 0; i < count; i++) {
      const line = buf.toString('latin1', s.pos, s.pos + 20);
      const m = XREF_ENTRY.exec(line);
      if (!m) throw new Error(`xref entry ${Number(word) + i} is not a 20-byte record: ${JSON.stringify(line)}`);
      entries[Number(word) + i] = { offset: Number(m[1]), gen: Number(m[2]), inUse: m[3] === 'n' };
      s.pos += 20;
    }
  }
  const trailer = parseValue(s).entries;
  if (trailer.Size !== entries.length) throw new Error(`trailer /Size ${trailer.Size} != ${entries.length} xref entries`);
  if (entries[0]?.inUse !== false || entries[0].gen !== 65535) throw new Error('xref entry 0 must be the free-list head (65535 f)');

  const objects = new Map();
  entries.forEach((entry, num) => {
    if (!entry?.inUse) return;
    const o = { buf, pos: entry.offset };
    const header = /^(\d+) (\d+) obj\b/.exec(buf.toString('latin1', o.pos, o.pos + 24));
    if (!header || Number(header[1]) !== num || Number(header[2]) !== entry.gen) {
      throw new Error(`xref offset ${entry.offset} for object ${num} does not start "${num} ${entry.gen} obj"`);
    }
    o.pos += header[0].length;
    let value = parseValue(o);
    skipWhitespace(o);
    if (buf.toString('latin1', o.pos, o.pos + 6) === 'stream') {
      o.pos += 6;
      if (buf[o.pos] === 0x0d) o.pos++;
      if (buf[o.pos] !== 0x0a) throw new Error(`object ${num}: "stream" must be followed by an EOL`);
      o.pos++;
      const length = value.entries.Length;
      if (!Number.isInteger(length)) throw new Error(`object ${num}: stream /Length must be a direct integer`);
      const data = buf.subarray(o.pos, o.pos + length);
      o.pos += length;
      if (buf[o.pos] === 0x0d) o.pos++;
      if (buf[o.pos] === 0x0a) o.pos++;
      if (buf.toString('latin1', o.pos, o.pos + 9) !== 'endstream') {
        throw new Error(`object ${num}: stream data does not end where /Length ${length} says`);
      }
      o.pos += 9;
      value = { type: 'stream', dict: value.entries, data };
    }
    expectKeyword(o, 'endobj');
    objects.set(num, value);
  });

  const resolve = (v) => {
    if (v?.type !== 'ref') return v;
    if (!objects.has(v.num)) throw new Error(`dangling reference ${v.num} ${v.gen} R`);
    return objects.get(v.num);
  };
  return { version: header[1], trailer, objects, resolve };
}

function decodeStream(stream) {
  const filter = stream.dict.Filter;
  if (filter === undefined) return stream.data;
  if (isName(filter, 'FlateDecode') && stream.dict.DecodeParms === undefined) return inflateSync(stream.data);
  throw new Error(`unsupported stream filter ${JSON.stringify(filter)}`);
}

function textString(v) {
  if (v?.type !== 'string') return v;
  const b = v.bytes;
  if (b[0] === 0xfe && b[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < b.length; i += 2) out += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return out;
  }
  return b.toString('latin1');
}

// Operands and operators of a content stream, in order.
function contentOperations(data) {
  const s = { buf: data, pos: 0 };
  const ops = [];
  let operands = [];
  for (;;) {
    skipWhitespace(s);
    if (s.pos >= data.length) break;
    const v = parseValue(s);
    if (v?.type === 'operator') {
      ops.push({ op: v.value, operands });
      operands = [];
    } else operands.push(v);
  }
  if (operands.length) throw new Error('content stream ends with dangling operands');
  return ops;
}

const multiply = ([a, b, c, d, e, f], [A, B, C, D, E, F]) => [
  a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F,
];
const IDENTITY = [1, 0, 0, 1, 0, 0];
const round = (n) => Math.round(n * 1e4) / 1e4 + 0; // + 0 folds -0 into 0
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

function describeImage(doc, xobject) {
  const d = xobject.dict;
  const filter = d.Filter?.value ?? 'none';
  const samples = filter === 'DCTDecode' ? xobject.data : decodeStream(xobject);
  const parts = [
    `${d.Width}x${d.Height}`, `${d.ColorSpace?.value ?? JSON.stringify(d.ColorSpace)}/${d.BitsPerComponent}`,
    filter, `sha256:${hash(samples)}`,
  ];
  if (d.Decode) parts.push(`decode:[${d.Decode.join(' ')}]`);
  const smask = doc.resolve(d.SMask);
  if (smask) {
    const m = smask.dict;
    parts.push(`smask:${m.Width}x${m.Height}/${m.ColorSpace?.value}/${m.BitsPerComponent}/sha256:${hash(decodeStream(smask))}`);
  }
  return parts.join(' ');
}

function summarizePage(doc, page, inherited) {
  const mediaBox = page.MediaBox ?? inherited.MediaBox;
  const resources = doc.resolve(page.Resources ?? inherited.Resources)?.entries ?? {};
  const fonts = doc.resolve(resources.Font)?.entries ?? {};
  const xobjects = doc.resolve(resources.XObject)?.entries ?? {};
  const contents = doc.resolve(page.Contents);
  const streams = contents === undefined ? [] : Array.isArray(contents) ? contents.map(doc.resolve) : [contents];
  const data = Buffer.concat(streams.map((st) => Buffer.concat([decodeStream(st), Buffer.from('\n')])));

  const runs = [];
  const stack = [];
  let gs = { ctm: IDENTITY, fill: [0, 0, 0] };
  let text = null;
  for (const { op, operands } of contentOperations(data)) {
    if (op === 'q') stack.push(gs);
    else if (op === 'Q') gs = stack.pop() ?? gs;
    else if (op === 'cm') gs = { ...gs, ctm: multiply(operands, gs.ctm) };
    else if (op === 'rg') gs = { ...gs, fill: operands };
    else if (op === 'BT') text = { tm: IDENTITY, tlm: IDENTITY, font: null, size: 0, leading: 0 };
    else if (op === 'ET') text = null;
    else if (op === 'Tf') Object.assign(text, { font: operands[0].value, size: operands[1] });
    else if (op === 'TL') text.leading = operands[0];
    else if (op === 'Tm') { text.tm = operands; text.tlm = operands; }
    else if (op === 'Td') { text.tlm = multiply([1, 0, 0, 1, operands[0], operands[1]], text.tlm); text.tm = text.tlm; }
    else if (op === 'T*') { text.tlm = multiply([1, 0, 0, 1, 0, -text.leading], text.tlm); text.tm = text.tlm; }
    else if (op === 'Tj') {
      const font = doc.resolve(fonts[text.font])?.entries;
      if (!font) throw new Error(`Tj uses font /${text.font} missing from the page resources`);
      const [, , , , x, y] = multiply(text.tm, gs.ctm);
      runs.push(
        `text ${font.BaseFont.value} ${round(text.size)} @${round(x)},${round(y)} rgb(${gs.fill.map(round).join(',')}) `
        + JSON.stringify(winAnsi.decode(operands[0].bytes)),
      );
    } else if (op === 'Do') {
      const xobject = doc.resolve(xobjects[operands[0].value]);
      if (!xobject) throw new Error(`Do uses XObject /${operands[0].value} missing from the page resources`);
      const [a, , , d, e, f] = gs.ctm;
      runs.push(`image ${round(a)}x${round(d)} @${round(e)},${round(f)} <- ${describeImage(doc, xobject)}`);
    } else if (['TJ', "'", '"', 'BI', 'sh'].includes(op)) {
      throw new Error(`operator ${op} is outside what the summarizer interprets`);
    }
  }
  return { mediaBox: mediaBox.map(round).join(' '), runs };
}

function collectPages(doc, node, inherited, out) {
  const dict = doc.resolve(node).entries;
  const next = { MediaBox: dict.MediaBox ?? inherited.MediaBox, Resources: dict.Resources ?? inherited.Resources };
  if (isName(dict.Type, 'Pages')) {
    const kids = doc.resolve(dict.Kids);
    const before = out.length;
    for (const kid of kids) collectPages(doc, kid, next, out);
    if (dict.Count !== out.length - before) throw new Error(`/Count ${dict.Count} does not match ${out.length - before} leaf pages`);
  } else if (isName(dict.Type, 'Page')) {
    out.push(summarizePage(doc, dict, next));
  } else {
    throw new Error('page tree node is neither /Pages nor /Page');
  }
}

/**
 * Validate `bytes` with `readPdf` and describe what a reader renders: the Info
 * dictionary, the standard fonts used, and per page its MediaBox plus one line
 * per text run and image draw (coordinates rounded to 1e-4 pt, image samples
 * and soft masks reduced to hash prefixes).
 */
export function summarizePdf(bytes) {
  const doc = readPdf(bytes);
  const catalog = doc.resolve(doc.trailer.Root).entries;
  if (!isName(catalog.Type, 'Catalog')) throw new Error('trailer /Root is not a /Catalog');
  const info = doc.resolve(doc.trailer.Info)?.entries ?? {};
  const pages = [];
  collectPages(doc, catalog.Pages, {}, pages);
  const fonts = new Set();
  for (const value of doc.objects.values()) {
    const d = value?.entries;
    if (isName(d?.Type, 'Font')) fonts.add(`${d.BaseFont.value} ${d.Subtype.value} ${d.Encoding?.value ?? 'builtin'}`);
  }
  return {
    version: doc.version,
    info: Object.fromEntries(Object.keys(info).sort().map((key) => [key, textString(info[key])])),
    fonts: [...fonts].sort(),
    pages,
  };
}

/** The text runs of one `summarizePdf` page, parsed back into font, size, position and string. */
export const textRuns = (page) => page.runs
  .map((run) => run.match(/^text (\S+) (\S+) @([^,]+),(\S+) rgb\(\S+\) (".*")$/))
  .filter(Boolean)
  .map(([, font, size, x, y, text]) => ({ font, size: Number(size), x: Number(x), y: Number(y), text: JSON.parse(text) }));

/**
 * Pretty JSON for `toMatchFileSnapshot`, with DEL, the C1 controls, NBSP and
 * the soft hyphen escaped so a snapshot file never carries invisible bytes.
 */
export const stableJson = (value) => `${JSON.stringify(value, null, 2)
  .replace(/[\u007f-\u00a0\u00ad]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`;

/** `summarizePdf` as stable, line-per-run JSON. */
export const pdfSnapshot = (bytes) => stableJson(summarizePdf(bytes));
