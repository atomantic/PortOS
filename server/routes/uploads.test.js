import { describe, it, expect, vi, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { existsSync, mkdirSync, readdirSync, rmSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { taggedPhoto } from '../lib/image/taggedPhoto.testFixtures.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// Point the uploads root at a throwaway temp dir but keep every real helper —
// this suite is here to prove the shared saveBase64Upload / serveLocalFile
// pipeline still produces uploads.js's OWN response shape (#4101), so mocking
// those helpers out would defeat the point.
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  const root = mkdtempSync(joinPath(tmpdir(), 'portos-uploads-'));
  return { ...actual, PATHS: { ...actual.PATHS, uploads: joinPath(root, 'uploads') } };
});

import { PATHS } from '../lib/fileUtils.js';
import { EXTENSION_MIME_MAP } from '../lib/mimeTypes.js';
import uploadRoutes from './uploads.js';

const buildApp = () => {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/uploads', uploadRoutes);
  app.use(errorMiddleware);
  return app;
};

const post = (app, filename, body = 'hello uploads') =>
  request(app).post('/api/uploads').send({ data: Buffer.from(body).toString('base64'), filename });

describe('uploads routes (#4101)', () => {
  it('stores a GPS-tagged photo byte for byte (generic bucket keeps the original, #28073)', async () => {
    const photo = await taggedPhoto('jpeg');
    const res = await request(buildApp()).post('/api/uploads')
      .send({ data: photo.toString('base64'), filename: 'camera.jpg' });

    expect(res.status).toBe(200);
    expect(readFileSync(join(PATHS.uploads, res.body.filename)).equals(photo)).toBe(true);
    expect(res.body.size).toBe(photo.length);
  });

  it('rejects a repeated query key with 400 (bulk delete, #16428)', async () => {
    const res = await request(buildApp()).delete('/api/uploads?confirm=true&confirm=true');
    expect(res.status).toBe(400);
  });

  afterAll(() => rmSync(dirname(PATHS.uploads), { recursive: true, force: true }));

  it('POST returns the full uploads response shape, not the attachments one', async () => {
    const app = buildApp();
    const before = Date.now();
    const res = await post(app, 'my notes.txt', 'hello uploads');

    expect(res.status).toBe(200);
    // Exact key set — the Uploads page and the gallery picker read these.
    expect(Object.keys(res.body).sort()).toEqual([
      'createdAt', 'filename', 'id', 'mimeType', 'originalName', 'path', 'size', 'sizeFormatted',
    ]);
    expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
    // `<uuid8>-<sanitized-name>`: the space in the original name is sanitized.
    expect(res.body.filename).toBe(`${res.body.id.slice(0, 8)}-my_notes.txt`);
    expect(res.body.originalName).toBe('my notes.txt');
    expect(res.body.path).toBe(`/api/uploads/${encodeURIComponent(res.body.filename)}`);
    expect(res.body.path).not.toContain(PATHS.uploads);
    expect(res.body.size).toBe(13);
    expect(res.body.sizeFormatted).toBe('13 B');
    expect(res.body.mimeType).toBe('text/plain');
    expect(Date.parse(res.body.createdAt)).toBeGreaterThanOrEqual(before);

    // The bytes actually landed under the uploads dir with that name.
    expect(readFileSync(join(PATHS.uploads, res.body.filename), 'utf8')).toBe('hello uploads');
  });

  it('formats KB with one decimal (formatBytes would say "1 KB")', async () => {
    const res = await post(buildApp(), 'padded.txt', 'x'.repeat(1536));
    expect(res.status).toBe(200);
    expect(res.body.size).toBe(1536);
    expect(res.body.sizeFormatted).toBe('1.5 KB');
  });

  it.each([255, 300])('clamps long base64 upload names and preserves the extension (%i chars)', async (length) => {
    const res = await post(buildApp(), `${'a'.repeat(length)}.txt`);
    expect(res.status).toBe(200);
    expect(Buffer.byteLength(res.body.filename)).toBeLessThanOrEqual(255);
    expect(res.body.filename.endsWith('.txt')).toBe(true);
  });

  it('accepts every extension in the shared MIME map, including audio/video/archives', async () => {
    const app = buildApp();
    for (const ext of ['.mp4', '.wav', '.mid', '.zip', '.ico', '.env']) {
      // These are exactly the families ATTACHMENT_ALLOWED_EXTENSIONS excludes,
      // so this fails the moment someone swaps in the narrow attachment set.
      const res = await post(app, `clip${ext}`);
      expect(res.status, `${ext} should be accepted`).toBe(200);
      expect(res.body.mimeType).toBe(EXTENSION_MIME_MAP[ext]);
    }
  });

  it('rejects an extension outside the MIME map with INVALID_FILE_TYPE', async () => {
    const res = await post(buildApp(), 'payload.exe');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_FILE_TYPE');
  });

  it('rejects a filename with no extension at all', async () => {
    const res = await post(buildApp(), 'README');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_FILE_TYPE');
  });

  it('rejects a missing data / filename with VALIDATION_ERROR', async () => {
    const app = buildApp();
    const noData = await request(app).post('/api/uploads').send({ filename: 'a.txt' });
    expect(noData.status).toBe(400);
    expect(noData.body.code).toBe('VALIDATION_ERROR');

    const noName = await request(app).post('/api/uploads').send({ data: 'aGk=' });
    expect(noName.status).toBe(400);
    expect(noName.body.code).toBe('VALIDATION_ERROR');
  });

  it('GET :filename serves the bytes with nosniff and no attachment disposition for safe types', async () => {
    const app = buildApp();
    const created = await post(app, 'served.txt', 'served body');

    const res = await request(app).get(`/api/uploads/${encodeURIComponent(created.body.filename)}`);
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.headers['content-disposition']).toBeUndefined();
  });

  it('GET :filename refuses file symlinks under the uploads root', async () => {
    mkdirSync(PATHS.uploads, { recursive: true });
    const target = join(PATHS.uploads, 'target.txt');
    writeFileSync(target, 'upload fixture');
    symlinkSync(target, join(PATHS.uploads, 'linked.txt'), 'file');
    try {
      const res = await request(buildApp()).get('/api/uploads/linked.txt');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NOT_FOUND');
    } finally {
      rmSync(join(PATHS.uploads, 'linked.txt'), { force: true });
      rmSync(target, { force: true });
    }
  });

  it('GET :filename forces an attachment disposition for risky types (HTML)', async () => {
    const app = buildApp();
    const created = await post(app, 'page.html', '<b>hi</b>');

    const res = await request(app).get(`/api/uploads/${encodeURIComponent(created.body.filename)}`);
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${created.body.filename}"`);
  });

  it('GET :filename 404s with this route\'s own message, not the attachment default', async () => {
    const res = await request(buildApp()).get('/api/uploads/nope.txt');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(res.body.error).toBe('File not found');
  });

  it('GET list returns API-relative paths plus the formatted totals', async () => {
    const app = buildApp();
    const created = await post(app, 'listed.txt', 'listed body');

    const res = await request(app).get('/api/uploads');
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(res.body.uploads.length);
    expect(res.body.totalSize).toBe(res.body.uploads.reduce((sum, up) => sum + up.size, 0));

    const entry = res.body.uploads.find(up => up.filename === created.body.filename);
    expect(entry).toBeDefined();
    expect(Object.keys(entry).sort()).toEqual([
      'createdAt', 'filename', 'mimeType', 'modifiedAt', 'path', 'size', 'sizeFormatted',
    ]);
    expect(entry.size).toBe(11);
    expect(entry.sizeFormatted).toBe('11 B');
    expect(entry.mimeType).toBe('text/plain');
    for (const up of res.body.uploads) {
      expect(up.path).toBe(`/api/uploads/${encodeURIComponent(up.filename)}`);
      expect(up.path).not.toContain(PATHS.uploads);
    }
  });

  it('pages the sorted upload list and keeps directory-wide size totals', async () => {
    const app = buildApp();
    await post(app, 'first.txt');
    await post(app, 'second.txt');
    const legacy = await request(app).get('/api/uploads');
    const page = await request(app).get('/api/uploads?limit=1&offset=1');
    expect(page.status).toBe(200);
    expect(page.body).toEqual({
      items: legacy.body.uploads.slice(1, 2),
      limit: 1,
      offset: 1,
      total: legacy.body.count,
      totalSize: legacy.body.totalSize,
      totalSizeFormatted: legacy.body.totalSizeFormatted,
    });
    expect((await request(app).get('/api/uploads?limit=501')).status).toBe(400);
  });

  it('DELETE :filename returns the deleted size and 404s the second time', async () => {
    const app = buildApp();
    const created = await post(app, 'doomed.txt', 'doomed');

    const res = await request(app).delete(`/api/uploads/${encodeURIComponent(created.body.filename)}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, filename: created.body.filename, size: 6 });

    const again = await request(app).delete(`/api/uploads/${encodeURIComponent(created.body.filename)}`);
    expect(again.status).toBe(404);
    expect(again.body.code).toBe('NOT_FOUND');
  });

  // Runs last on purpose: it empties the shared temp uploads dir.
  it('DELETE all requires ?confirm=true and reports freed space', async () => {
    const app = buildApp();

    const unconfirmed = await request(app).delete('/api/uploads');
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.body.code).toBe('CONFIRMATION_REQUIRED');
    // The 400 must not have deleted anything.
    expect((await request(app).get('/api/uploads')).body.count).toBeGreaterThan(0);

    // Clear whatever earlier cases left behind, then measure one known file.
    await request(app).delete('/api/uploads?confirm=true');
    await post(app, 'sweep.txt', 'sweep me');

    const res = await request(app).delete('/api/uploads?confirm=true');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      deleted: 1,
      freedSpace: 8,
      freedSpaceFormatted: '8 B',
    });

    const after = await request(app).get('/api/uploads');
    expect(after.body.uploads).toEqual([]);
    expect(after.body.totalSizeFormatted).toBe('0 B');
  });

  // Runs last on purpose: removes the temp uploads dir (PATHS.uploads is mocked
  // to a mkdtemp root above, never the real data/ directory) to hit the
  // absent-directory early returns.
  it('absent uploads dir returns the same envelope keys as the populated path', async () => {
    const app = buildApp();
    rmSync(PATHS.uploads, { recursive: true, force: true });
    expect(existsSync(PATHS.uploads)).toBe(false);

    const list = await request(app).get('/api/uploads');
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ uploads: [], count: 0, totalSize: 0, totalSizeFormatted: '0 B' });

    const cleared = await request(app).delete('/api/uploads?confirm=true');
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ success: true, deleted: 0, freedSpace: 0, freedSpaceFormatted: '0 B' });
  });
});


describe('streamed uploads', () => {
  const multipart = (filename, bytes) => Buffer.concat([
    Buffer.from(`--upload-test\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: video/mp4\r\n\r\n`),
    bytes, Buffer.from('\r\n--upload-test--\r\n'),
  ]);

  it('accepts media beyond the JSON ceiling, persists the bytes, and rejects unsupported extensions', async () => {
    const payload = Buffer.alloc(56 * 1024 * 1024, 7);
    const res = await request(buildApp()).post('/api/uploads')
      .set('Content-Type', 'multipart/form-data; boundary=upload-test').send(multipart('large.mp4', payload));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ originalName: 'large.mp4', size: payload.length, mimeType: 'video/mp4' });
    expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(readFileSync(join(PATHS.uploads, res.body.filename)).equals(payload)).toBe(true);
    const bad = await request(buildApp()).post('/api/uploads')
      .set('Content-Type', 'multipart/form-data; boundary=upload-test').send(multipart('bad.exe', Buffer.from('bad')));
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_FILE_TYPE');
  });

  // ffmpeg 4.4/5.1 open these bytes as HLS whatever the extension and read the
  // local file the playlist names into a probe, thumbnail or render.
  it('refuses media whose bytes are a playlist ffmpeg would follow, in both transports', async () => {
    const playlist = '#EXTM3U\n#EXTINF:2.0,\n../private/clip.mp4\n#EXT-X-ENDLIST\n';
    const stored = () => (existsSync(PATHS.uploads) ? readdirSync(PATHS.uploads) : []).filter((name) => /-(song\.mp3|clip\.mp4)$/.test(name));
    const before = stored();

    const json = await post(buildApp(), 'song.mp3', playlist);
    expect(json.status).toBe(400);
    expect(json.body.code).toBe('INVALID_FILE_TYPE');
    const streamed = await request(buildApp()).post('/api/uploads')
      .set('Content-Type', 'multipart/form-data; boundary=upload-test').send(multipart('clip.mp4', Buffer.from(playlist)));
    expect(streamed.status).toBe(400);
    expect(streamed.body.code).toBe('INVALID_FILE_TYPE');
    expect(stored()).toEqual(before);

    // The same text under a non-media extension never reaches ffmpeg.
    expect((await post(buildApp(), 'playlist-notes.txt', playlist)).status).toBe(200);
  });

  // ffmpeg strips a leading ID3v2 tag before probing, so a playlist behind a tag
  // is read as HLS; the disk window after the tag must be complete wherever the
  // tag ends relative to the first 1 MiB read.
  it('refuses a playlist behind an ID3v2 tag on either side of the first probe window and accepts binary audio there', async () => {
    const MiB = 1 << 20;
    const withTag = (tagLength, payload) => {
      const header = Buffer.alloc(10);
      header.write('ID3');
      header[3] = 3;
      const size = tagLength - 10;
      header[6] = (size >> 21) & 0x7f;
      header[7] = (size >> 14) & 0x7f;
      header[8] = (size >> 7) & 0x7f;
      header[9] = size & 0x7f;
      return Buffer.concat([header, Buffer.alloc(tagLength - 10), payload]);
    };
    const playlist = Buffer.from('#EXTM3U\n#EXTINF:2.0,\n../private/clip.mp4\n#EXT-X-ENDLIST\n');
    const audio = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00]), Buffer.alloc(4096, 0x41)]);
    const upload = (bytes) => request(buildApp()).post('/api/uploads')
      .set('Content-Type', 'multipart/form-data; boundary=upload-test').send(multipart('tagged.mp3', bytes));

    // One byte short of the boundary leaves only '#' of the playlist inside the first read.
    for (const tagLength of [MiB - 1, MiB, MiB + 4096]) {
      const res = await upload(withTag(tagLength, playlist));
      expect(res.status, `tag length ${tagLength}`).toBe(400);
      expect(res.body.code).toBe('INVALID_FILE_TYPE');
    }
    for (const tagLength of [MiB - 1, MiB + 4096]) {
      expect((await upload(withTag(tagLength, audio))).status, `tag length ${tagLength}`).toBe(200);
    }
  });
});
