import { describe, it, expect, vi, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// Point the attachments root at a throwaway temp dir but keep every real
// helper. Temp dir created inside the (hoisted) factory to avoid a TDZ.
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'portos-attachments-'));
  return { ...actual, PATHS: { ...actual.PATHS, cosAttachments: join(root, 'attachments') } };
});

import { PATHS } from '../lib/fileUtils.js';
import attachmentRoutes from './attachments.js';
import { SECRET, expectCleanAndUpright, taggedPhoto } from '../lib/image/taggedPhoto.testFixtures.js';

afterAll(() => rmSync(dirname(PATHS.cosAttachments), { recursive: true, force: true }));

const buildApp = () => {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/attachments', attachmentRoutes);
  app.use(errorMiddleware);
  return app;
};

describe('attachments routes (#2518)', () => {

  it('POST returns an API-relative URL, never an absolute FS path', async () => {
    const res = await request(buildApp())
      .post('/api/attachments')
      .send({ data: Buffer.from('hello doc').toString('base64'), filename: 'notes.txt' });

    expect(res.status).toBe(200);
    expect(res.body.path).toMatch(/^\/api\/attachments\//);
    expect(res.body.path).not.toContain(PATHS.cosAttachments);
    expect(res.body.path).toBe(`/api/attachments/${encodeURIComponent(res.body.filename)}`);
  });

  it('rejects a disallowed extension', async () => {
    const res = await request(buildApp())
      .post('/api/attachments')
      .send({ data: Buffer.from('x').toString('base64'), filename: 'evil.exe' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_FILE_TYPE');
  });
});

// Camera metadata (#28073): the Attach button's photos reach an agent, so the
// stored copy must not carry EXIF/XMP and the response must describe those bytes.
describe('attachments route strips camera metadata from photos (#28073)', () => {

  const post = (filename, bytes) => request(buildApp())
    .post('/api/attachments')
    .send({ data: bytes.toString('base64'), filename });
  const storedAt = (res) => join(PATHS.cosAttachments, res.body.filename);
  const listAttachments = () => (existsSync(PATHS.cosAttachments) ? readdirSync(PATHS.cosAttachments) : []);

  // EXIF GPS + device make and XMP, so both tag families are present to strip.
  const geoPhotoWithXmp = () => sharp(Buffer.alloc(40 * 20 * 3, 128), { raw: { width: 40, height: 20, channels: 3 } })
    .withExif({ IFD0: { Make: SECRET }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '1/1 2/1 3/1' } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>')
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();

  it('stores a GPS-tagged JPEG without EXIF or XMP, and size matches the stored file', async () => {
    const original = await geoPhotoWithXmp();
    const input = await sharp(original).metadata();
    expect(input.exif).toBeDefined();
    expect(input.xmp).toBeDefined();

    const res = await post('holiday.jpg', original);

    expect(res.status).toBe(200);
    const stored = readFileSync(storedAt(res));
    expect(stored.includes(SECRET)).toBe(false);
    expect(stored.includes('http://ns.adobe.com/xap/1.0/')).toBe(false);
    const meta = await sharp(stored).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(res.body.size).toBe(statSync(storedAt(res)).size);
    expect(res.body.size).toBe(stored.length);
    expect(res.body.mimeType).toBe('image/jpeg');
  });

  it.each(['jpeg', 'png', 'webp'])('stores a %s with an EXIF rotation upright', async (format) => {
    const res = await post(`rotated.${format === 'jpeg' ? 'jpg' : format}`, await taggedPhoto(format));

    expect(res.status).toBe(200);
    await expectCleanAndUpright(readFileSync(storedAt(res)), format);
    expect(res.body.size).toBe(statSync(storedAt(res)).size);
  });

  it('stores a PDF and a text file byte for byte', async () => {
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Title (plan) >> endobj\n%%EOF\n');
    const text = Buffer.from('plain notes\nsecond line\n');

    const pdfRes = await post('plan.pdf', pdf);
    const textRes = await post('notes.txt', text);

    expect(pdfRes.status).toBe(200);
    expect(textRes.status).toBe(200);
    expect(readFileSync(storedAt(pdfRes)).equals(pdf)).toBe(true);
    expect(readFileSync(storedAt(textRes)).equals(text)).toBe(true);
  });

  it('decides from the bytes: a PNG with GPS tags named .txt is cleaned', async () => {
    const res = await post('scan.txt', await taggedPhoto('png'));

    expect(res.status).toBe(200);
    expect(readFileSync(storedAt(res)).includes(SECRET)).toBe(false);
  });

  it('refuses a corrupt JPEG with a 400 and leaves no file behind', async () => {
    const before = listAttachments();
    const truncated = (await taggedPhoto('jpeg')).subarray(0, 200);

    const res = await post('broken.jpg', truncated);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_FILE_TYPE');
    expect(listAttachments()).toEqual(before);
  });

  it('refuses non-image bytes behind an image name, since a camera original in another container would pass through with its tags', async () => {
    const before = listAttachments();

    const res = await post('camera.jpg', Buffer.from('II*\u0000 not a jpeg, a tiff header-ish payload'));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_FILE_TYPE');
    expect(listAttachments()).toEqual(before);
  });
});

