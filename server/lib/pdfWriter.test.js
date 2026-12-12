import { describe, it, expect, vi, afterEach } from 'vitest';
import { inflateSync } from 'node:zlib';
import { createPdf, rgb } from './pdfWriter.js';
import { readPdf, summarizePdf } from '../test/pdfStructure.js';
import { encodePng } from '../test/pngFixture.js';
import { PDF_IMAGE_FIXTURES } from '../test/pdfImageFixtures.js';

const latin1 = (bytes) => Buffer.from(bytes).toString('latin1');
const contentOf = (bytes, pageIndex = 0) => {
  const doc = readPdf(bytes);
  const pages = doc.resolve(doc.resolve(doc.resolve(doc.trailer.Root).entries.Pages).entries.Kids);
  return inflateSync(doc.resolve(doc.resolve(pages[pageIndex]).entries.Contents).data).toString('latin1');
};

afterEach(() => vi.useRealTimers());

describe('createPdf — document structure', () => {
  it('writes catalog, page tree, Info, fonts, images and pages in a fixed order behind a valid xref', async () => {
    const pdf = createPdf();
    const font = pdf.embedStandardFont('Times-Roman');
    const image = await pdf.embedPng(PDF_IMAGE_FIXTURES['rgba8-alpha.png']);
    pdf.addPage([300, 400]).drawText('Hi', { x: 10, y: 20, size: 12, font });
    pdf.addPage([400, 300]).drawImage(image, { x: 1, y: 2, width: 30, height: 20 });
    const bytes = await pdf.save();

    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    expect(latin1(bytes.subarray(0, 9))).toBe('%PDF-1.7\n');
    expect(latin1(bytes.subarray(-6))).toBe('%%EOF\n');

    const doc = readPdf(bytes); // throws on any offset, number or /Length mismatch
    const kinds = [...doc.objects.values()].map((o) => o.entries?.Type?.value ?? o.dict?.Subtype?.value ?? (o.dict ? 'content' : 'info'));
    expect(kinds).toEqual(['Catalog', 'Pages', 'info', 'Font', 'Image', 'Image', 'Page', 'content', 'Page', 'content']);
    expect(pdf.getPageCount()).toBe(2);
    expect(summarizePdf(bytes).pages.map((p) => p.mediaBox)).toEqual(['0 0 300 400', '0 0 400 300']);
  });

  it('gives each page only the resources it draws with', async () => {
    const pdf = createPdf();
    const helvetica = pdf.embedStandardFont('Helvetica');
    const courier = pdf.embedStandardFont('Courier-Bold');
    pdf.addPage([100, 100]).drawText('a', { size: 9, font: helvetica });
    pdf.addPage([100, 100]).drawText('b', { size: 9, font: courier });
    pdf.addPage([100, 100]);
    const doc = readPdf(await pdf.save());
    const pages = [...doc.objects.values()].filter((o) => o.entries?.Type?.value === 'Page');
    const fontsOf = (page) => Object.keys(page.entries.Resources.entries.Font?.entries ?? {});
    expect(pages.map(fontsOf)).toEqual([['F1'], ['F2'], []]);
    expect(pages[2].entries.Contents).toBeUndefined();
  });

  it('shares one font object per face across repeat embeds', () => {
    const pdf = createPdf();
    expect(pdf.embedStandardFont('Helvetica')).toBe(pdf.embedStandardFont('Helvetica'));
    expect(() => pdf.embedStandardFont('Symbol')).toThrow(/Unknown standard font/);
  });

  it('keeps image objects in call order when embeds overlap', async () => {
    const pdf = createPdf();
    const big = encodePng({ width: 400, height: 300, colorType: 2, bitDepth: 8, samples: (x, y) => [x & 255, y & 255, 9] });
    const [first, second] = await Promise.all([pdf.embedPng(big), pdf.embedJpg(PDF_IMAGE_FIXTURES['rgb.jpg'])]);
    const page = pdf.addPage([500, 500]);
    page.drawImage(second);
    page.drawImage(first);
    const doc = readPdf(await pdf.save());
    const widths = [...doc.objects.values()].filter((o) => o.dict?.Subtype?.value === 'Image').map((o) => o.dict.Width);
    expect(widths).toEqual([400, 8]);
    expect(contentOf(await pdf.save())).toContain('/Im2 Do\nQ\nq');
  });
});

describe('createPdf — Info dictionary', () => {
  it('records what the caller set, as UTF-16, plus the creation time', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-29T01:02:03Z') });
    const pdf = createPdf();
    pdf.setTitle('Vol 1 — “Ÿes” 😀');
    pdf.setAuthor('A. Author');
    pdf.addPage([10, 10]);
    const { info } = summarizePdf(await pdf.save());
    expect(info).toEqual({
      Author: 'A. Author', CreationDate: 'D:20261129010203Z', ModDate: 'D:20261129010203Z', Title: 'Vol 1 — “Ÿes” 😀',
    });
  });
});

describe('page.drawText', () => {
  const draw = async (text, options = {}) => {
    const pdf = createPdf();
    const font = pdf.embedStandardFont('Helvetica');
    pdf.addPage([200, 200]).drawText(text, { x: 1.5, y: 2.25, size: 10, font, ...options });
    return pdf.save();
  };

  it('emits one text object with color, font, position and an escaped literal string', async () => {
    const content = contentOf(await draw('(a\\b) é€', { color: rgb(0.1, 0.25, 1) }));
    expect(content).toBe('q\nBT\n0.1 0.25 1 rg\n/F1 10 Tf\n1 0 0 1 1.5 2.25 Tm\n(\\(a\\\\b\\) \\351\\200) Tj\nET\nQ');
  });

  it('splits lines like the library did, stepping down 24 points a line', async () => {
    const bytes = await draw('one\ttab\r\ntwo\u000bthree\ffour');
    expect(contentOf(bytes)).toContain('24 TL');
    expect(summarizePdf(bytes).pages[0].runs).toEqual([
      'text Helvetica 10 @1.5,2.25 rgb(0,0,0) "one    tab"',
      'text Helvetica 10 @1.5,-21.75 rgb(0,0,0) ""',
      'text Helvetica 10 @1.5,-45.75 rgb(0,0,0) "twothree"',
      'text Helvetica 10 @1.5,-69.75 rgb(0,0,0) "four"',
    ]);
  });

  it('prints unencodable characters as "?"', async () => {
    expect(summarizePdf(await draw('日本 😀 ok')).pages[0].runs[0]).toMatch(/"\?\? \? ok"$/);
  });

  it('writes reals with at most six decimals and never in exponent form', async () => {
    const content = contentOf(await draw('x', { x: 1 / 3, y: 1e-7, size: 1e6 / 3 }));
    expect(content).toContain('/F1 333333.333333 Tf');
    expect(content).toContain('1 0 0 1 0.333333 0 Tm');
  });

  it('refuses fonts, numbers and colors it cannot write', async () => {
    const other = createPdf().embedStandardFont('Helvetica');
    const pdf = createPdf();
    const font = pdf.embedStandardFont('Helvetica');
    const page = pdf.addPage([100, 100]);
    expect(() => page.drawText('x', { size: 9, font: other })).toThrow(/needs a font from this document/);
    expect(() => page.drawText('x', { size: 9, font, x: Number.NaN })).toThrow(/finite/);
    expect(() => page.drawText('x', { font, size: 0 })).toThrow(/Font size must be positive/);
    expect(() => page.drawText('x', { font })).toThrow(/Font size must be positive/);
    expect(() => rgb(0, 1.5, 0)).toThrow(/green must be a number from 0 to 1/);
    expect(() => pdf.addPage([0, 100])).toThrow(/Page size must be positive/);
  });
});

describe('images', () => {
  const embed = async (name, kind = name.endsWith('.png') ? 'embedPng' : 'embedJpg') => {
    const pdf = createPdf();
    const image = await pdf[kind](PDF_IMAGE_FIXTURES[name]);
    pdf.addPage([100, 100]).drawImage(image, { x: 3, y: 4, width: 50, height: 25 });
    return { image, run: summarizePdf(await pdf.save()).pages[0].runs[0] };
  };

  it('draws an image scaled into place', async () => {
    const { image, run } = await embed('rgb8.png');
    expect([image.width, image.height]).toEqual([4, 3]);
    expect(run).toMatch(/^image 50x25 @3,4 <- 4x3 DeviceRGB\/8 FlateDecode sha256:\w+$/);
  });

  it('adds a DeviceGray soft mask only when a pixel is not fully opaque', async () => {
    expect((await embed('rgba8-alpha.png')).run).toMatch(/ smask:3x2\/DeviceGray\/8\//);
    expect((await embed('rgba8-opaque.png')).run).not.toMatch(/smask/);
    expect((await embed('rgb8-key.png')).run).toMatch(/ smask:2x2\//);
  });

  it('passes gray, RGB and CMYK JPEGs through, inverting CMYK', async () => {
    expect((await embed('gray-progressive.jpg')).run).toMatch(/<- 6x8 DeviceGray\/8 DCTDecode /);
    expect((await embed('rgb.jpg')).run).toMatch(/<- 8x6 DeviceRGB\/8 DCTDecode /);
    expect((await embed('cmyk.jpg')).run).toMatch(/<- 4x4 DeviceCMYK\/8 DCTDecode sha256:\w+ decode:\[1 0 1 0 1 0 1 0\]$/);
  });

  it('reads the frame header past fill bytes and marker-only segments', async () => {
    const jpeg = PDF_IMAGE_FIXTURES['rgb.jpg'];
    const padded = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xd0, 0xff, 0xff]), jpeg.subarray(2)]);
    const pdf = createPdf();
    expect(await pdf.embedJpg(padded)).toEqual({ width: 8, height: 6 });
  });

  it.each([
    ['a file without SOI', Buffer.from('not a jpeg'), /missing SOI/],
    ['lossless coding', [0xc3, 8, 0, 4, 0, 4, 3], /Unsupported JPEG coding \(SOF3\)/],
    ['arithmetic coding', [0xc9, 8, 0, 4, 0, 4, 3], /Unsupported JPEG coding \(SOF9\)/],
    ['12-bit samples', [0xc1, 12, 0, 4, 0, 4, 3], /12-bit samples/],
    ['a height deferred to DNL', [0xc0, 8, 0, 0, 0, 4, 3], /deferred \(DNL\)/],
    ['two color components', [0xc0, 8, 0, 4, 0, 4, 2], /2 color components/],
  ])('refuses %s', async (_label, frame, message) => {
    const bytes = Buffer.isBuffer(frame) ? frame : Buffer.from([0xff, 0xd8, 0xff, frame[0], 0, 11, ...frame.slice(1), 1, 0x11, 0, 0xff, 0xd9]);
    await expect(createPdf().embedJpg(bytes)).rejects.toThrow(message);
  });

  it('refuses a JPEG that reaches its scan without a frame header', async () => {
    await expect(createPdf().embedJpg(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9]))).rejects.toThrow(/no frame header/);
  });

  it('refuses images from another document', async () => {
    const image = await createPdf().embedPng(PDF_IMAGE_FIXTURES['rgb8.png']);
    expect(() => createPdf().addPage([10, 10]).drawImage(image)).toThrow(/needs an image from this document/);
  });

  it('clips an overhanging image to the given rectangle', async () => {
    const pdf = createPdf();
    const image = await pdf.embedPng(PDF_IMAGE_FIXTURES['rgb8.png']);
    pdf.addPage([100, 100]).drawImage(image, { x: -5, y: 0, width: 60, height: 40, clip: { x: 0, y: 0, width: 50, height: 40 } });
    expect(contentOf(await pdf.save())).toBe('q\n0 0 50 40 re W n\n60 0 0 40 -5 0 cm\n/Im1 Do\nQ');
  });
});

describe('vector drawing', () => {
  it('strokes lines and fills or outlines rectangles', async () => {
    const pdf = createPdf();
    const page = pdf.addPage([100, 100]);
    page.drawLine({ start: { x: 1, y: 2 }, end: { x: 3, y: 4 }, thickness: 0.25 });
    page.drawRectangle({ x: 5, y: 6, width: 7, height: 8, color: rgb(1, 1, 1) });
    page.drawRectangle({ x: 5, y: 6, width: 7, height: 8, borderColor: rgb(0, 0, 1), borderWidth: 0.5 });
    page.drawRectangle({ x: 5, y: 6, width: 7, height: 8 });
    expect(contentOf(await pdf.save())).toBe([
      'q\n0 0 0 RG\n0.25 w\n1 2 m\n3 4 l\nS\nQ',
      'q\n1 1 1 rg\n5 6 7 8 re\nf\nQ',
      'q\n0 0 1 RG\n0.5 w\n5 6 7 8 re\nS\nQ',
    ].join('\n'));
  });

  it('refuses a line with no thickness', () => {
    expect(() => createPdf().addPage([10, 10]).drawLine({ start: { x: 0, y: 0 }, end: { x: 1, y: 1 }, thickness: 0 })).toThrow(/thickness/);
  });

  it('refuses a zero rectangle border and a non-positive clip', async () => {
    const pdf = createPdf();
    const page = pdf.addPage([10, 10]);
    expect(() => page.drawRectangle({ x: 0, y: 0, width: 4, height: 4, borderColor: rgb(0, 0, 0), borderWidth: 0 })).toThrow(/border width/);
    const image = await pdf.embedPng(PDF_IMAGE_FIXTURES['rgb8.png']);
    expect(() => page.drawImage(image, { clip: { x: 0, y: 0, width: 0, height: 4 } })).toThrow(/Clip size/);
  });
});

describe('the structure reader the parity snapshots rely on', () => {
  const sample = async () => {
    const pdf = createPdf();
    pdf.addPage([50, 50]).drawText('x', { size: 9, font: pdf.embedStandardFont('Courier') });
    return Buffer.from(await pdf.save());
  };

  it('fails a file whose xref offset is off by one byte', async () => {
    const bytes = await sample();
    const text = bytes.toString('latin1');
    const entry = text.indexOf(' 00000 n', text.indexOf('xref')) - 10;
    const shifted = String(Number(text.slice(entry, entry + 10)) + 1).padStart(10, '0');
    bytes.write(shifted, entry, 'latin1');
    expect(() => readPdf(bytes)).toThrow(/does not start/);
  });

  it('fails a stream whose /Length is wrong', async () => {
    const text = (await sample()).toString('latin1');
    const broken = text.replace(/\/Length (\d+) >>\nstream/, (_, n) => `/Length ${Number(n) - 1} >>\nstream`);
    expect(() => readPdf(Buffer.from(broken, 'latin1'))).toThrow();
  });
});
