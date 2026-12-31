import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { SECRET, taggedPhoto } from '../lib/image/taggedPhoto.testFixtures.js';

// Redirect the attachment bytes directory at a per-suite temp dir. `var` +
// function declaration are hoisted (no TDZ) so the hoisted vi.mock factory can
// call getTempRoot() safely.
var tempRoot;
function getTempRoot() {
  if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), 'songbook-route-test-'));
  return tempRoot;
}
const songbookDir = () => join(getTempRoot(), 'brain', 'songbook');

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => getTempRoot() });
});

vi.mock('../services/brain/brainStorage.js', () => ({
  getSongListRows: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  updateWith: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('../services/brain/brainSongbookImport.js', () => ({
  importSongFromUrl: vi.fn(),
}));

vi.mock('../lib/databaseMaintenanceJournal.js', async (importOriginal) => ({
  ...(await importOriginal()),
  assertDatabaseAdmission: () => {},
}));

import * as brainStorage from '../services/brain/brainStorage.js';
import { importSongFromUrl } from '../services/brain/brainSongbookImport.js';
import songbookRoutes from './brainSongbook.js';
import { acquireBackupSnapshotCut } from '../lib/backupSnapshotBoundary.js';

afterAll(() => { if (tempRoot) rmSync(tempRoot, { recursive: true, force: true }); });

const SONG_ID = '11111111-1111-4111-8111-111111111111';

const buildApp = () => {
  const app = express();
  app.use(express.json({ limit: '55mb' }));
  app.use('/api/brain/songbook', songbookRoutes);
  app.use(errorMiddleware);
  return app;
};

// Mirror updateWith's contract against a given "fresh" record: run the
// route's fn, capture the partial updates it produced, and return the merged
// record (or null when the record is gone). `seen.updates` lets tests assert
// exactly what the route asked to persist.
const mockUpdateWith = (freshSong) => {
  const seen = { updates: null };
  brainStorage.updateWith.mockImplementation(async (type, id, fn) => {
    if (!freshSong) return null;
    const updates = await fn({ ...freshSong });
    seen.updates = updates;
    return updates ? { ...freshSong, ...updates } : null;
  });
  return seen;
};

const baseSong = (overrides = {}) => ({
  id: SONG_ID,
  title: 'Example Song',
  artist: 'The Placeholders',
  instrument: 'guitar',
  stage: 'new',
  tags: [],
  key: '',
  capo: 0,
  tuning: '',
  sourceUrl: '',
  content: { format: 'tab', text: 'e|--0--|' },
  notes: '',
  attachments: [],
  createdAt: '2026-07-01T00:00:00.000Z',
  updatedAt: '2026-07-01T00:00:00.000Z',
  ...overrides,
});

describe('Brain SongBook routes', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
  });

  // ===========================================================================
  // CRUD
  // ===========================================================================

  describe('GET /api/brain/songbook', () => {
    it('serves the cached metadata-only rows; text comes from GET /:id', async () => {
      const song = { ...baseSong(), content: { format: 'chordpro' } };
      brainStorage.getSongListRows.mockResolvedValue([song]);
      const res = await request(app).get('/api/brain/songbook');
      expect(res.body.songs[0].content).toEqual({ format: 'chordpro' });
      expect(brainStorage.getById).not.toHaveBeenCalled();
      expect(res.body.songs[0].title).toBe(song.title);
    });
  });

  describe('GET /api/brain/songbook/:id', () => {
    it('returns the song', async () => {
      brainStorage.getById.mockResolvedValue(baseSong());
      const res = await request(app).get(`/api/brain/songbook/${SONG_ID}`);
      expect(res.status).toBe(200);
      expect(res.body.title).toBe('Example Song');
      expect(brainStorage.getById).toHaveBeenCalledWith('songs', SONG_ID);
    });

    it('404s for an unknown id', async () => {
      brainStorage.getById.mockResolvedValue(null);
      const res = await request(app).get('/api/brain/songbook/nope');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/brain/songbook', () => {
    it('creates with schema defaults applied and attachments born empty', async () => {
      brainStorage.create.mockImplementation(async (type, data) => ({ id: SONG_ID, ...data }));
      const res = await request(app)
        .post('/api/brain/songbook')
        .send({ title: 'Example Song' });
      expect(res.status).toBe(201);
      expect(brainStorage.create).toHaveBeenCalledWith('songs', expect.objectContaining({
        title: 'Example Song',
        artist: '',
        instrument: 'guitar',
        stage: 'new',
        capo: 0,
        content: { format: 'tab', text: '' },
        attachments: [],
      }));
    });

    it('ignores client-supplied attachments on create', async () => {
      brainStorage.create.mockImplementation(async (type, data) => ({ id: SONG_ID, ...data }));
      await request(app)
        .post('/api/brain/songbook')
        .send({ title: 'X', attachments: [{ filename: 'evil.txt' }] });
      expect(brainStorage.create).toHaveBeenCalledWith('songs',
        expect.objectContaining({ attachments: [] }));
    });

    it('400s when title is missing', async () => {
      const res = await request(app).post('/api/brain/songbook').send({ artist: 'X' });
      expect(res.status).toBe(400);
      expect(brainStorage.create).not.toHaveBeenCalled();
    });

    it('400s on an invalid stage', async () => {
      const res = await request(app)
        .post('/api/brain/songbook')
        .send({ title: 'X', stage: 'mastered' });
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /api/brain/songbook/:id', () => {
    it('updates only the sent fields (no default injection) — the stage-flip path', async () => {
      const stored = baseSong({ capo: 5, key: 'Em', content: { format: 'chordpro', text: '{t: Example Song}' } });
      const seen = mockUpdateWith(stored);
      const res = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ stage: 'learning' });
      expect(res.status).toBe(200);
      expect(res.body.stage).toBe('learning');
      // Exactly the sent field — an omitted title/capo/content/etc. must not reset to defaults.
      expect(seen.updates).toEqual({ stage: 'learning' });
      expect(res.body.capo).toBe(5);
      expect(res.body.content).toEqual({ format: 'chordpro', text: '{t: Example Song}' });
    });

    it('deep-merges a partial content: { text } preserves the stored format', async () => {
      const stored = baseSong({ content: { format: 'chordpro', text: '{t: Old}' } });
      const seen = mockUpdateWith(stored);
      const res = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ content: { text: 'new text' } });
      expect(res.status).toBe(200);
      expect(seen.updates.content).toEqual({ format: 'chordpro', text: 'new text' });
      expect(res.body.content).toEqual({ format: 'chordpro', text: 'new text' });
    });

    it('deep-merges a partial content: { format } preserves the stored text', async () => {
      const stored = baseSong({ content: { format: 'chordpro', text: '{t: Keep me}' } });
      const seen = mockUpdateWith(stored);
      const res = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ content: { format: 'plain' } });
      expect(res.status).toBe(200);
      expect(seen.updates.content).toEqual({ format: 'plain', text: '{t: Keep me}' });
    });

    it('400s on an invalid stage', async () => {
      const res = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ stage: 'perfected' });
      expect(res.status).toBe(400);
      expect(brainStorage.updateWith).not.toHaveBeenCalled();
    });

    it('strips client-supplied attachments', async () => {
      const seen = mockUpdateWith(baseSong());
      await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ title: 'New Title', attachments: [{ filename: 'forged.pdf', mime: 'application/pdf', size: 1, sha256: 'x'.repeat(64) }] });
      expect(seen.updates).toEqual({ title: 'New Title' });
    });

    it('404s when the song is missing', async () => {
      brainStorage.updateWith.mockResolvedValue(null);
      const res = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ title: 'X' });
      expect(res.status).toBe(404);
    });

    // Cross-links (#4103): absent preserves, explicit [] clears.
    it('preserves stored links when the key is absent, and clears them on []', async () => {
      const links = [{ type: 'round', id: 'round-1', label: 'Example Round' }];

      const untouched = mockUpdateWith(baseSong({ links }));
      const kept = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ title: 'New Title' });
      expect(kept.status).toBe(200);
      expect('links' in untouched.updates).toBe(false);
      expect(kept.body.links).toEqual(links);

      const emptied = mockUpdateWith(baseSong({ links }));
      const cleared = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ links: [] });
      expect(cleared.status).toBe(200);
      expect(emptied.updates).toEqual({ links: [] });
      expect(cleared.body.links).toEqual([]);
    });

    it('400s on a malformed link entry', async () => {
      const res = await request(app)
        .patch(`/api/brain/songbook/${SONG_ID}`)
        .send({ links: [{ type: 'round' }] });
      expect(res.status).toBe(400);
      expect(brainStorage.updateWith).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/brain/songbook/:id', () => {
    it('tombstones and returns { id }', async () => {
      brainStorage.remove.mockResolvedValue(true);
      const res = await request(app).delete(`/api/brain/songbook/${SONG_ID}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: SONG_ID });
      expect(brainStorage.remove).toHaveBeenCalledWith('songs', SONG_ID);
    });

    it('404s when already gone', async () => {
      brainStorage.remove.mockResolvedValue(false);
      const res = await request(app).delete(`/api/brain/songbook/${SONG_ID}`);
      expect(res.status).toBe(404);
    });
  });

  // ===========================================================================
  // PRACTICE (#4102)
  // ===========================================================================

  describe('POST /api/brain/songbook/:id/practice', () => {
    it('persists a schedule + stage advance computed from the FRESH record', async () => {
      const seen = mockUpdateWith(baseSong({ stage: 'learning' }));
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/practice`)
        .send({ quality: 5 });

      expect(res.status).toBe(200);
      expect(brainStorage.updateWith).toHaveBeenCalledWith('songs', SONG_ID, expect.any(Function));
      // Only stage + practice are written — a practice log must not touch the sheet.
      expect(Object.keys(seen.updates).sort()).toEqual(['practice', 'stage']);
      expect(seen.updates.stage).toBe('learned');
      expect(seen.updates.practice).toMatchObject({ intervalDays: 1, sessions: 1, lastQuality: 5 });
      expect(res.body.stage).toBe('learned');
      expect(res.body.practice.nextReview).toEqual(expect.any(String));
      // The rest of the record survives the merge.
      expect(res.body.content).toEqual({ format: 'tab', text: 'e|--0--|' });
    });

    it('resurfaces the song and regresses the stage on a failed run', async () => {
      const seen = mockUpdateWith(baseSong({
        stage: 'memorized',
        practice: {
          ease: 2.5, intervalDays: 30, nextReview: '2026-08-01T00:00:00.000Z',
          lastReviewed: '2026-07-02T00:00:00.000Z', sessions: 3,
        },
      }));
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/practice`)
        .send({ quality: 0 });

      expect(res.status).toBe(200);
      expect(seen.updates.stage).toBe('learned');
      expect(seen.updates.practice.intervalDays).toBe(0);
      expect(seen.updates.practice.sessions).toBe(4);
    });

    it('schedules a song that predates the feature without a backfill', async () => {
      const seen = mockUpdateWith(baseSong()); // no `practice` key at all
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/practice`)
        .send({ quality: 4 });

      expect(res.status).toBe(200);
      expect(seen.updates.practice).toMatchObject({ intervalDays: 1, sessions: 1 });
      expect(seen.updates.stage).toBe('learning');
    });

    it('400s on a grade outside 0..5 or a non-integer', async () => {
      mockUpdateWith(baseSong());
      for (const quality of [6, -1, 2.5, 'good']) {
        const res = await request(app)
          .post(`/api/brain/songbook/${SONG_ID}/practice`)
          .send({ quality });
        expect(res.status).toBe(400);
      }
      expect(brainStorage.updateWith).not.toHaveBeenCalled();
    });

    it('ignores a client-supplied practice object — the schedule is server-managed', async () => {
      const seen = mockUpdateWith(baseSong({ stage: 'learning' }));
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/practice`)
        .send({ quality: 5, practice: { ease: 99, intervalDays: 9999, nextReview: '2099-01-01T00:00:00.000Z' } });

      expect(res.status).toBe(200);
      expect(seen.updates.practice.intervalDays).toBe(1);
      expect(seen.updates.practice.ease).toBeLessThanOrEqual(5);
    });

    it('404s when the song vanished mid-request', async () => {
      mockUpdateWith(null);
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/practice`)
        .send({ quality: 3 });
      expect(res.status).toBe(404);
    });
  });

  // ===========================================================================
  // IMPORT
  // ===========================================================================

  describe('POST /api/brain/songbook/import/url', () => {
    it('returns the extracted draft', async () => {
      const draft = {
        title: 'Example Song',
        artist: 'The Placeholders',
        content: { format: 'tab', text: 'e|--0--|' },
        sourceUrl: 'https://www.example.com/tab/1',
      };
      importSongFromUrl.mockResolvedValue(draft);
      const res = await request(app)
        .post('/api/brain/songbook/import/url')
        .send({ url: 'https://www.example.com/tab/1' });
      expect(res.status).toBe(200);
      expect(res.body.draft).toEqual(draft);
      expect(importSongFromUrl).toHaveBeenCalledWith('https://www.example.com/tab/1');
    });

    it('400s on a non-URL', async () => {
      const res = await request(app)
        .post('/api/brain/songbook/import/url')
        .send({ url: 'not a url' });
      expect(res.status).toBe(400);
      expect(importSongFromUrl).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // ATTACHMENTS
  // ===========================================================================

  describe('POST /api/brain/songbook/:id/attachments', () => {
    it('keeps a photo\'s camera tags: SongBook stores the original bytes', async () => {
      const song = baseSong();
      brainStorage.getById.mockResolvedValue(song);
      mockUpdateWith(song);

      const photo = await taggedPhoto('jpeg');
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/attachments`)
        .send({ filename: 'scan.jpg', data: photo.toString('base64'), label: 'Scan' });

      expect(res.status).toBe(201);
      const stored = readFileSync(join(songbookDir(), res.body.attachment.filename));
      expect(stored.equals(photo)).toBe(true);
      expect(stored.includes(SECRET)).toBe(true);
    });

    it('writes bytes, hashes them, and appends meta to the record', async () => {
      const song = baseSong();
      brainStorage.getById.mockResolvedValue(song);
      const seen = mockUpdateWith(song);

      const payload = Buffer.from('invented sheet music');
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/attachments`)
        .send({ filename: 'sheet.txt', data: payload.toString('base64'), label: 'Lead sheet' });

      expect(res.status).toBe(201);
      const { attachment } = res.body;
      expect(attachment.filename).toMatch(/^[0-9a-f]{8}-sheet\.txt$/);
      expect(attachment.label).toBe('Lead sheet');
      expect(attachment.mime).toBe('text/plain');
      expect(attachment.size).toBe(payload.length);
      expect(attachment.sha256).toBe(createHash('sha256').update(payload).digest('hex'));

      // Bytes landed in the machine-local songbook dir
      const filepath = join(songbookDir(), attachment.filename);
      expect(existsSync(filepath)).toBe(true);
      expect(readFileSync(filepath, 'utf-8')).toBe('invented sheet music');

      // Meta appended via the locked read-modify-write (federates with the record)
      expect(brainStorage.updateWith).toHaveBeenCalledWith('songs', SONG_ID, expect.any(Function));
      expect(seen.updates).toEqual({ attachments: [attachment] });
    });

    it('appends meta computed from the FRESH record, not the pre-read snapshot', async () => {
      // The route reads the song (empty attachments), but by the time updateWith
      // runs, a concurrent writer added one — the append must keep it.
      brainStorage.getById.mockResolvedValue(baseSong({ attachments: [] }));
      const concurrent = { filename: 'aaaaaaaa-concurrent.pdf', label: '', mime: 'application/pdf', size: 3, sha256: 'a'.repeat(64) };
      const seen = mockUpdateWith(baseSong({ attachments: [concurrent] }));

      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/attachments`)
        .send({ filename: 'sheet.txt', data: Buffer.from('x').toString('base64') });

      expect(res.status).toBe(201);
      expect(seen.updates.attachments).toHaveLength(2);
      expect(seen.updates.attachments[0]).toEqual(concurrent);
      expect(seen.updates.attachments[1].filename).toMatch(/-sheet\.txt$/);
    });

    it('accepts MIDI files (songbook-specific allowlist extension)', async () => {
      brainStorage.getById.mockResolvedValue(baseSong());
      mockUpdateWith(baseSong());
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/attachments`)
        .send({ filename: 'melody.mid', data: Buffer.from('MThd').toString('base64') });
      expect(res.status).toBe(201);
      expect(res.body.attachment.mime).toBe('audio/midi');
    });

    it('rejects disallowed extensions', async () => {
      brainStorage.getById.mockResolvedValue(baseSong());
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/attachments`)
        .send({ filename: 'app.exe', data: Buffer.from('nope').toString('base64') });
      expect(res.status).toBe(400);
      expect(brainStorage.updateWith).not.toHaveBeenCalled();
    });

    it('404s when the song is missing', async () => {
      brainStorage.getById.mockResolvedValue(null);
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/attachments`)
        .send({ filename: 'sheet.txt', data: Buffer.from('x').toString('base64') });
      expect(res.status).toBe(404);
    });

    it('404s (not 201) when the song is tombstoned mid-request', async () => {
      // getById saw the song, but by the time the locked write runs it's gone —
      // updateWith returns null and the route must 404, never 201 a meta that
      // was never persisted.
      brainStorage.getById.mockResolvedValue(baseSong());
      brainStorage.updateWith.mockResolvedValue(null);
      const res = await request(app)
        .post(`/api/brain/songbook/${SONG_ID}/attachments`)
        .send({ filename: 'sheet.txt', data: Buffer.from('x').toString('base64') });
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/brain/songbook/:id/attachments', () => {
    it('reports present:true only for bytes that exist locally', async () => {
      mkdirSync(songbookDir(), { recursive: true });
      writeFileSync(join(songbookDir(), 'aaaaaaaa-here.txt'), 'local bytes');
      const song = baseSong({
        attachments: [
          { filename: 'aaaaaaaa-here.txt', label: '', mime: 'text/plain', size: 11, sha256: 'a'.repeat(64) },
          { filename: 'bbbbbbbb-elsewhere.pdf', label: '', mime: 'application/pdf', size: 5, sha256: 'b'.repeat(64) },
        ],
      });
      brainStorage.getById.mockResolvedValue(song);

      const res = await request(app).get(`/api/brain/songbook/${SONG_ID}/attachments`);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(2);
      expect(res.body[0]).toMatchObject({ filename: 'aaaaaaaa-here.txt', present: true });
      expect(res.body[1]).toMatchObject({ filename: 'bbbbbbbb-elsewhere.pdf', present: false });
    });
  });

  describe('GET /api/brain/songbook/:id/attachments/:filename', () => {
    it('serves local bytes with nosniff', async () => {
      mkdirSync(songbookDir(), { recursive: true });
      writeFileSync(join(songbookDir(), 'cccccccc-serve.txt'), 'serve me');
      brainStorage.getById.mockResolvedValue(baseSong({
        attachments: [{ filename: 'cccccccc-serve.txt', label: '', mime: 'text/plain', size: 8, sha256: 'c'.repeat(64) }],
      }));

      const res = await request(app).get(`/api/brain/songbook/${SONG_ID}/attachments/cccccccc-serve.txt`);
      expect(res.status).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.text).toBe('serve me');
    });

    it('404s for a filename not on the record (even if a file exists)', async () => {
      mkdirSync(songbookDir(), { recursive: true });
      writeFileSync(join(songbookDir(), 'dddddddd-orphan.txt'), 'orphan');
      brainStorage.getById.mockResolvedValue(baseSong({ attachments: [] }));
      const res = await request(app).get(`/api/brain/songbook/${SONG_ID}/attachments/dddddddd-orphan.txt`);
      expect(res.status).toBe(404);
    });

    it('404s with NOT_ON_THIS_MACHINE when meta is synced but bytes are absent', async () => {
      brainStorage.getById.mockResolvedValue(baseSong({
        attachments: [{ filename: 'eeeeeeee-remote.pdf', label: '', mime: 'application/pdf', size: 5, sha256: 'e'.repeat(64) }],
      }));
      const res = await request(app).get(`/api/brain/songbook/${SONG_ID}/attachments/eeeeeeee-remote.pdf`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).toContain('NOT_ON_THIS_MACHINE');
    });
  });

  describe('DELETE /api/brain/songbook/:id/attachments/:filename', () => {
    it('removes the meta from the record and deletes local bytes', async () => {
      mkdirSync(songbookDir(), { recursive: true });
      const filepath = join(songbookDir(), 'ffffffff-gone.txt');
      writeFileSync(filepath, 'delete me');
      const meta = { filename: 'ffffffff-gone.txt', label: '', mime: 'text/plain', size: 9, sha256: 'f'.repeat(64) };
      const song = baseSong({ attachments: [meta] });
      brainStorage.getById.mockResolvedValue(song);
      const seen = mockUpdateWith(song);

      const res = await request(app).delete(`/api/brain/songbook/${SONG_ID}/attachments/ffffffff-gone.txt`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, filename: 'ffffffff-gone.txt', attachments: [] });
      expect(seen.updates).toEqual({ attachments: [] });
      expect(existsSync(filepath)).toBe(false);
    });

    it('filters from the FRESH record, preserving a concurrently-added meta', async () => {
      const target = { filename: 'ffffffff-gone.txt', label: '', mime: 'text/plain', size: 9, sha256: 'f'.repeat(64) };
      const concurrent = { filename: 'bbbbbbbb-new.pdf', label: '', mime: 'application/pdf', size: 4, sha256: 'b'.repeat(64) };
      brainStorage.getById.mockResolvedValue(baseSong({ attachments: [target] }));
      const seen = mockUpdateWith(baseSong({ attachments: [target, concurrent] }));

      const res = await request(app).delete(`/api/brain/songbook/${SONG_ID}/attachments/ffffffff-gone.txt`);
      expect(res.status).toBe(200);
      expect(seen.updates).toEqual({ attachments: [concurrent] });
    });

    it('404s for a meta not on the record', async () => {
      brainStorage.getById.mockResolvedValue(baseSong({ attachments: [] }));
      const res = await request(app).delete(`/api/brain/songbook/${SONG_ID}/attachments/nope.txt`);
      expect(res.status).toBe(404);
      expect(brainStorage.updateWith).not.toHaveBeenCalled();
    });

    it('404s (not 500) when the song is tombstoned mid-request', async () => {
      const meta = { filename: 'ffffffff-gone.txt', label: '', mime: 'text/plain', size: 9, sha256: 'f'.repeat(64) };
      brainStorage.getById.mockResolvedValue(baseSong({ attachments: [meta] }));
      brainStorage.updateWith.mockResolvedValue(null);
      const res = await request(app).delete(`/api/brain/songbook/${SONG_ID}/attachments/ffffffff-gone.txt`);
      expect(res.status).toBe(404);
    });
  });

  // Song records and attachment bytes are separate files under data/brain, so a
  // backup rsync pass copies them at different moments (#9982). Each attachment
  // mutation therefore waits out a held cut before touching either.
  describe('attachment mutations and a backup cut', () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

    it('writes neither the bytes nor the record of an upload until the cut releases', async () => {
      brainStorage.getById.mockResolvedValue(baseSong());
      mockUpdateWith(baseSong());
      const uploaded = () => (existsSync(songbookDir()) ? readdirSync(songbookDir()) : [])
        .filter((name) => name.endsWith('-cut-held.txt'));
      const release = await acquireBackupSnapshotCut();
      let pending;
      try {
        pending = request(app)
          .post(`/api/brain/songbook/${SONG_ID}/attachments`)
          .send({ filename: 'cut-held.txt', data: Buffer.from('example').toString('base64'), label: '' })
          .then((res) => res);
        await settle();
        expect(uploaded()).toEqual([]);
        expect(brainStorage.updateWith).not.toHaveBeenCalled();
      } finally {
        release();
      }
      expect((await pending).status).toBe(201);
      expect(uploaded()).toHaveLength(1);
    });

    it('keeps both the record entry and the bytes of a deletion until the cut releases', async () => {
      mkdirSync(songbookDir(), { recursive: true });
      const filepath = join(songbookDir(), 'cccccccc-held.txt');
      writeFileSync(filepath, 'keep me');
      const meta = { filename: 'cccccccc-held.txt', label: '', mime: 'text/plain', size: 7, sha256: 'c'.repeat(64) };
      brainStorage.getById.mockResolvedValue(baseSong({ attachments: [meta] }));
      mockUpdateWith(baseSong({ attachments: [meta] }));
      const release = await acquireBackupSnapshotCut();
      let pending;
      try {
        pending = request(app).delete(`/api/brain/songbook/${SONG_ID}/attachments/cccccccc-held.txt`).then((res) => res);
        await settle();
        expect(brainStorage.updateWith).not.toHaveBeenCalled();
        expect(existsSync(filepath)).toBe(true);
      } finally {
        release();
      }
      expect((await pending).status).toBe(200);
      expect(existsSync(filepath)).toBe(false);
    });
  });
});
