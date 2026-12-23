/**
 * Minimal PDF 1.7 writer for the PDF exports: pages, six standard fonts, PNG and JPEG images and an Info dictionary, saved with a classic xref table.
 *
 * Owned replacement for @cantoo/pdf-lib (#20675), which the volume, comic,
 * prose and legacy exports only ever used to write new documents. The API is
 * the subset they called:
 *
 *   createPdf() → { setTitle, setAuthor, setSubject, setCreator, setProducer,
 *                   embedStandardFont, embedPng, embedJpg, addPage, getPageCount, save }
 *   page.drawText(text, { x, y, size, font, color })
 *   page.drawImage(image, { x, y, width, height, clip })
 *   page.drawLine({ start, end, thickness, color })
 *   page.drawRectangle({ x, y, width, height, color, borderColor, borderWidth })
 *   font.widthOfTextAtSize(text, size) · image.width / image.height · rgb(r, g, b)
 *
 * Output: objects in a fixed order — catalog, page tree, Info, fonts, each
 * image followed by its soft mask, then each page followed by its content
 * stream — FlateDecode content and image streams, one classic
 * cross-reference table, no object streams. The Info dictionary holds what
 * the caller set plus CreationDate and ModDate, both the moment `createPdf`
 * ran; the library's own default Producer and Creator strings are not
 * reproduced, so a document names only what its caller set.
 *
 * Drawing matches the library so exports render as before. Every drawText
 * and drawImage is wrapped in q/Q. drawText turns tab, NEL, LS and PS into
 * four spaces, drops backspace and vertical tab, and starts a new line at
 * each LF, CR or form feed (so CR LF leaves an empty line), stepping down
 * 24 points as the library's default line height did; text WinAnsi cannot
 * encode prints as "?"
 * (pdfStandardFonts.js). A PNG becomes an 8-bit DeviceRGB image plus a
 * DeviceGray soft mask when any pixel is not fully opaque. A JPEG passes
 * through as DCTDecode when it is baseline or progressive with 8-bit gray,
 * RGB or CMYK samples; CMYK gets the inverted Decode array the library used,
 * since Adobe-style CMYK JPEGs store inverted ink values.
 */

import { deflate, deflateSync } from 'node:zlib';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { promisify } from 'node:util';
import { encodeWinAnsi, standardFont } from './pdfStandardFonts.js';
import { decodePng } from './pngDecode.js';

const deflateAsync = promisify(deflate);

// Line step for text with embedded line breaks; the library's default.
const LINE_HEIGHT = 24;
// Four bytes above 0x7F after the header line mark the file as binary.
const HEADER = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');
const JPEG_COLOR_SPACES = { 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' };
// Huffman-coded baseline, extended-sequential and progressive frames are what
// DCTDecode readers handle; lossless, hierarchical and arithmetic ones are refused.
const SUPPORTED_JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
const isJpegFrameMarker = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

const toBuffer = (bytes) => (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));

// A PDF real: at most six decimals, never exponent notation, no -0.
function num(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 1e9) {
    throw new RangeError(`PDF numbers must be finite and within ±1e9, got ${n}`);
  }
  if (Number.isInteger(n)) return String(n + 0);
  const fixed = n.toFixed(6).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

/** A DeviceRGB color; each component from 0 to 1. */
export function rgb(red, green, blue) {
  for (const [label, value] of Object.entries({ red, green, blue })) {
    if (typeof value !== 'number' || !(value >= 0 && value <= 1)) {
      throw new RangeError(`rgb() ${label} must be a number from 0 to 1, got ${value}`);
    }
  }
  return Object.freeze({ red, green, blue });
}

const BLACK = rgb(0, 0, 0);

// Info-dictionary text: UTF-16BE behind a byte-order mark, as a hex string.
function textString(text) {
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return `<${hex}>`;
}

// Shown text: WinAnsi codes as a literal string, delimiters escaped and
// every byte outside printable ASCII written as an octal escape.
function literalString(codes) {
  let out = '(';
  for (const c of codes) {
    if (c === 0x28 || c === 0x29 || c === 0x5c) out += `\\${String.fromCharCode(c)}`;
    else if (c < 0x20 || c > 0x7e) out += `\\${c.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(c);
  }
  return `${out})`;
}

const pdfDate = (date) => `(D:${date.toISOString().replace(/\D/g, '').slice(0, 14)}Z)`;

// Same splitting pdf-lib's drawText applied before encoding each line.
const textLines = (text) => String(text)
  .replace(/\t|\u0085|\u2028|\u2029/g, '    ')
  .replace(/[\b\v]/g, '')
  .split(/[\n\f\r\v]/);

/** Width, height and component count from a JPEG's frame header; throws for anything DCTDecode cannot show. */
function readJpegFrame(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('Not a JPEG (missing SOI marker)');
  let pos = 2;
  while (pos + 3 < bytes.length) {
    if (bytes[pos] !== 0xff) throw new Error('Corrupt JPEG: expected a marker');
    const marker = bytes[pos + 1];
    if (marker === 0xff) { pos += 1; continue; } // fill byte before a marker
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; } // TEM, RSTn carry no length
    if (marker === 0xd9 || marker === 0xda) break; // end of image or start of scan before any frame header
    const length = bytes.readUInt16BE(pos + 2);
    if (isJpegFrameMarker(marker)) {
      if (!SUPPORTED_JPEG_FRAMES.has(marker)) {
        throw new Error(`Unsupported JPEG coding (SOF${marker - 0xc0}): only baseline and progressive JPEGs embed in a PDF`);
      }
      if (length < 8 || pos + 10 > bytes.length) throw new Error('Corrupt JPEG: truncated frame header');
      const precision = bytes[pos + 4];
      const height = bytes.readUInt16BE(pos + 5);
      const width = bytes.readUInt16BE(pos + 7);
      const components = bytes[pos + 9];
      if (precision !== 8) throw new Error(`Unsupported JPEG: ${precision}-bit samples`);
      if (!width || !height) throw new Error('Unsupported JPEG: zero or deferred (DNL) dimensions');
      if (!JPEG_COLOR_SPACES[components]) throw new Error(`Unsupported JPEG: ${components} color components`);
      return { width, height, components };
    }
    pos += 2 + length;
  }
  throw new Error('Corrupt JPEG: no frame header before the image data');
}

const imageDict = ({ width, height, colorSpace, filter, decode }, smaskRef) => [
  `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${colorSpace} /BitsPerComponent 8`,
  `/Filter /${filter}`, decode && `/Decode ${decode}`, smaskRef && `/SMask ${smaskRef}`,
].filter(Boolean).join(' ');

/** A new, empty document. */
export function createPdf() {
  const createdAt = new Date();
  const info = {};
  const fonts = new Map(); // face name → font handle
  const fontKeys = new Map(); // font handle → resource name
  const images = new Map(); // image handle → record
  const pages = [];
  let imageSeq = 0;

  // Reserving the sequence number before any await keeps object order and
  // resource names in call order even when embeds overlap.
  async function embedImage(prepare) {
    const seq = ++imageSeq;
    const record = await prepare();
    const handle = Object.freeze({ width: record.width, height: record.height });
    images.set(handle, { ...record, seq, key: `Im${seq}` });
    return handle;
  }

  function addPage([width, height]) {
    num(width);
    num(height);
    if (!(width > 0 && height > 0)) throw new RangeError(`Page size must be positive, got ${width} x ${height}`);
    const page = { width, height, ops: [], fonts: new Set(), images: new Set() };
    pages.push(page);
    return Object.freeze({
      withClip({ x, y, width: w, height: h }, draw) {
        if (!(w > 0 && h > 0)) throw new RangeError(`Clip size must be positive, got ${w} x ${h}`);
        page.ops.push(`q\n${num(x)} ${num(y)} ${num(w)} ${num(h)} re W n`);
        try { draw(); }
        finally { page.ops.push('Q'); }
      },
      drawText(text, { x = 0, y = 0, size, font, color = BLACK } = {}) {
        const key = fontKeys.get(font);
        if (!key) throw new Error('drawText needs a font from this document’s embedStandardFont()');
        if (!(size > 0)) throw new RangeError(`Font size must be positive, got ${size}`);
        const lines = textLines(text);
        const ops = ['q', 'BT', `${num(color.red)} ${num(color.green)} ${num(color.blue)} rg`, `/${key} ${num(size)} Tf`];
        if (lines.length > 1) ops.push(`${LINE_HEIGHT} TL`);
        ops.push(`1 0 0 1 ${num(x)} ${num(y)} Tm`);
        lines.forEach((line, i) => {
          if (i) ops.push('T*');
          ops.push(`${literalString(encodeWinAnsi(line))} Tj`);
        });
        ops.push('ET', 'Q');
        page.ops.push(ops.join('\n'));
        page.fonts.add(font);
      },
      // `clip` limits the painted area to a rectangle, so an image scaled to
      // cover a frame can overhang it without spilling onto its neighbours.
      drawImage(image, { x = 0, y = 0, width: w = image?.width, height: h = image?.height, clip = null } = {}) {
        const record = images.get(image);
        if (!record) throw new Error('drawImage needs an image from this document’s embedPng() or embedJpg()');
        if (clip && !(clip.width > 0 && clip.height > 0)) {
          throw new RangeError(`Clip size must be positive, got ${clip.width} x ${clip.height}`);
        }
        const clipOps = clip ? `${num(clip.x)} ${num(clip.y)} ${num(clip.width)} ${num(clip.height)} re W n\n` : '';
        page.ops.push(`q\n${clipOps}${num(w)} 0 0 ${num(h)} ${num(x)} ${num(y)} cm\n/${record.key} Do\nQ`);
        page.images.add(record);
      },
      drawLine({ start, end, thickness = 1, color = BLACK } = {}) {
        if (!(thickness > 0)) throw new RangeError(`Line thickness must be positive, got ${thickness}`);
        page.ops.push([
          'q', `${num(color.red)} ${num(color.green)} ${num(color.blue)} RG`, `${num(thickness)} w`,
          `${num(start.x)} ${num(start.y)} m`, `${num(end.x)} ${num(end.y)} l`, 'S', 'Q',
        ].join('\n'));
      },
      // A filled and/or stroked rectangle; omit `color` for outline only.
      drawRectangle({ x = 0, y = 0, width: w, height: h, color = null, borderColor = null, borderWidth = 1 } = {}) {
        if (!color && !borderColor) return;
        // A zero line width is a device hairline in PDF, not "no stroke".
        if (borderColor && !(borderWidth > 0)) throw new RangeError(`Rectangle border width must be positive, got ${borderWidth}`);
        const ops = ['q'];
        if (color) ops.push(`${num(color.red)} ${num(color.green)} ${num(color.blue)} rg`);
        if (borderColor) ops.push(`${num(borderColor.red)} ${num(borderColor.green)} ${num(borderColor.blue)} RG`, `${num(borderWidth)} w`);
        ops.push(`${num(x)} ${num(y)} ${num(w)} ${num(h)} re`, color && borderColor ? 'B' : color ? 'f' : 'S', 'Q');
        page.ops.push(ops.join('\n'));
      },
    });
  }

  async function save() {
    const objects = []; // object n is objects[n - 1]: { value } or { dict, stream }
    const add = (object) => objects.push(object);
    const ref = (n) => `${n} 0 R`;
    add({ value: `<< /Type /Catalog /Pages ${ref(2)} >>` });
    add(null); // page tree, written once the pages are numbered
    const infoEntries = Object.entries(info).map(([key, value]) => `/${key} ${textString(value)}`);
    const stamp = pdfDate(createdAt);
    add({ value: `<< ${[...infoEntries, `/CreationDate ${stamp}`, `/ModDate ${stamp}`].join(' ')} >>` });

    const fontRefs = new Map();
    for (const [name, font] of fonts) {
      fontRefs.set(font, add({ value: `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>` }));
    }
    const imageRefs = new Map();
    for (const record of [...images.values()].sort((a, b) => a.seq - b.seq)) {
      const n = objects.length + 1;
      imageRefs.set(record, n);
      add({ dict: imageDict(record, record.smask && ref(n + 1)), stream: record.data });
      if (record.smask) add({ dict: imageDict({ ...record, colorSpace: 'DeviceGray', decode: null }), stream: record.smask });
    }

    // Content streams are a few KB each, so a synchronous deflate costs less than queuing them.
    // A document of thousands of pages still pauses now and then, so the server can answer.
    const contents = [];
    for (const page of pages) {
      if (contents.length % 50 === 49) await yieldToEventLoop();
      contents.push(page.ops.length ? deflateSync(Buffer.from(page.ops.join('\n'), 'latin1')) : null);
    }
    const kids = pages.map((page, i) => {
      const n = objects.length + 1;
      const fontEntries = [...page.fonts].map((font) => `/${fontKeys.get(font)} ${ref(fontRefs.get(font))}`);
      const imageEntries = [...page.images].map((record) => `/${record.key} ${ref(imageRefs.get(record))}`);
      const resources = [
        fontEntries.length && `/Font << ${fontEntries.join(' ')} >>`,
        imageEntries.length && `/XObject << ${imageEntries.join(' ')} >>`,
      ].filter(Boolean).join(' ');
      add({
        value: `<< /Type /Page /Parent ${ref(2)} /MediaBox [0 0 ${num(page.width)} ${num(page.height)}]`
          + ` /Resources << ${resources ? `${resources} ` : ''}>>${contents[i] ? ` /Contents ${ref(n + 1)}` : ''} >>`,
      });
      if (contents[i]) add({ dict: '/Filter /FlateDecode', stream: contents[i] });
      return ref(n);
    });
    objects[1] = { value: `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>` };

    const chunks = [HEADER];
    let length = HEADER.length;
    const push = (part) => {
      const bytes = typeof part === 'string' ? Buffer.from(part, 'latin1') : part;
      chunks.push(bytes);
      length += bytes.length;
    };
    const offsets = objects.map(({ value, dict, stream }, i) => {
      const at = length;
      if (stream) {
        push(`${i + 1} 0 obj\n<< ${dict} /Length ${stream.length} >>\nstream\n`);
        push(stream);
        push('\nendstream\nendobj\n');
      } else {
        push(`${i + 1} 0 obj\n${value}\nendobj\n`);
      }
      return at;
    });
    const xrefAt = length;
    push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f\r\n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n\r\n`).join('')}`);
    push(`trailer\n<< /Size ${objects.length + 1} /Root ${ref(1)} /Info ${ref(3)} >>\nstartxref\n${xrefAt}\n%%EOF\n`);

    // Unpooled and exactly sized, so `.buffer` exposes nothing but this file.
    const out = Buffer.allocUnsafeSlow(length);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }

  const setInfo = (key) => (value) => { info[key] = String(value); };
  return Object.freeze({
    setTitle: setInfo('Title'),
    setAuthor: setInfo('Author'),
    setSubject: setInfo('Subject'),
    setCreator: setInfo('Creator'),
    setProducer: setInfo('Producer'),
    /** One of the six faces in pdfStandardFonts.js, by PostScript name; repeat calls share one font. */
    embedStandardFont(name) {
      if (!fonts.has(name)) {
        // A handle per document (the metrics are shared), so drawText can
        // tell this document's fonts from another's.
        const font = Object.freeze({ name, widthOfTextAtSize: standardFont(name).widthOfTextAtSize });
        fonts.set(name, font);
        fontKeys.set(font, `F${fonts.size}`);
      }
      return fonts.get(name);
    },
    embedPng: (bytes) => embedImage(async () => {
      const { width, height, rgba } = await decodePng(bytes);
      const pixels = width * height;
      const color = new Uint8Array(pixels * 3);
      const alpha = new Uint8Array(pixels);
      let translucent = false;
      for (let p = 0; p < pixels; p++) {
        color[p * 3] = rgba[p * 4];
        color[p * 3 + 1] = rgba[p * 4 + 1];
        color[p * 3 + 2] = rgba[p * 4 + 2];
        alpha[p] = rgba[p * 4 + 3];
        if (alpha[p] !== 255) translucent = true;
      }
      const [data, smask] = await Promise.all([deflateAsync(color), translucent ? deflateAsync(alpha) : null]);
      return { width, height, colorSpace: 'DeviceRGB', filter: 'FlateDecode', data, smask };
    }),
    embedJpg: (bytes) => embedImage(async () => {
      const data = toBuffer(bytes);
      const { width, height, components } = readJpegFrame(data);
      return {
        width, height, colorSpace: JPEG_COLOR_SPACES[components], filter: 'DCTDecode', data,
        decode: components === 4 ? '[1 0 1 0 1 0 1 0]' : null,
      };
    }),
    addPage,
    getPageCount: () => pages.length,
    save,
  });
}
