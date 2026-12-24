import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// The importer service is exercised via its own unit suite; here we only assert
// the route wiring: multipart parse → validation → service call → temp cleanup.
vi.mock('../services/spotifyImport.js', () => ({
  importSpotifyHistory: vi.fn(async (file, opts) => ({
    dryRun: Boolean(opts?.dryRun),
    parsed: 3,
    mapped: 2,
    recorded: opts?.dryRun ? 0 : 2,
    skipped: opts?.dryRun ? 0 : 1,
    summary: { plays: 2, uniqueTracks: 2, totalMs: 1000, from: null, to: null, topArtists: [] },
  })),
}));

vi.mock('../services/takeoutLocationImport.js', () => ({
  importTakeoutLocationHistory: vi.fn(async (file, opts) => ({
    dryRun: Boolean(opts?.dryRun),
    parsed: 2,
    mapped: 2,
    recorded: opts?.dryRun ? 0 : 2,
    skipped: opts?.dryRun ? 0 : 0,
    summary: { visits: 2, uniquePlaces: 2, from: null, to: null, topPlaces: [] },
  })),
}));

vi.mock('../services/discordImport.js', () => ({
  importDiscordHistory: vi.fn(async (file, opts) => ({
    dryRun: Boolean(opts?.dryRun),
    parsed: 4,
    mapped: 4,
    recorded: opts?.dryRun ? 0 : 4,
    skipped: opts?.dryRun ? 0 : 0,
    summary: { messages: 4, uniqueChannels: 2, from: null, to: null, topChannels: [] },
  })),
}));

vi.mock('../services/whatsappImport.js', () => ({
  importWhatsappHistory: vi.fn(async (file, opts) => ({
    dryRun: Boolean(opts?.dryRun),
    parsed: 3,
    mapped: 2,
    recorded: opts?.dryRun ? 0 : 2,
    skipped: opts?.dryRun ? 0 : 0,
    summary: { messages: 2, uniqueSenders: 2, from: null, to: null, topSenders: [], chatTitle: null },
  })),
}));

vi.mock('../services/browserHistoryImport.js', () => ({
  importBrowserHistory: vi.fn(async (file, opts) => ({
    dryRun: Boolean(opts?.dryRun),
    parsed: 4,
    mapped: 2,
    recorded: opts?.dryRun ? 0 : 2,
    skipped: opts?.dryRun ? 0 : 2,
    summary: { visits: 2, uniqueHosts: 2, from: null, to: null, topHosts: [] },
  })),
}));

vi.mock('../services/youtubeImport.js', () => ({
  importYoutubeHistory: vi.fn(async (file, opts) => ({
    dryRun: Boolean(opts?.dryRun),
    parsed: 3,
    mapped: 2,
    recorded: opts?.dryRun ? 0 : 2,
    skipped: opts?.dryRun ? 0 : 1,
    summary: { watches: 2, uniqueVideos: 2, from: null, to: null, topChannels: [] },
  })),
}));

vi.mock('../services/gmailMboxImport.js', () => ({
  importGmailMbox: vi.fn(async (opts) => ({
    dryRun: Boolean(opts?.dryRun),
    parsed: 6,
    mapped: 5,
    recorded: opts?.dryRun ? 0 : 5,
    skipped: opts?.dryRun ? 0 : 0,
    summary: { messages: 5, sent: 2, received: 3, from: null, to: null, uniqueCorrespondents: 3, topCorrespondents: [] },
  })),
}));

vi.mock('../services/humanActivity.js', () => ({
  getDaySummary: vi.fn(async () => ({ date: '2026-07-07', events: [] })),
  searchEvents: vi.fn(async () => ({ events: [], eventPage: { hasMore: false } })),
  listEvents: vi.fn(async () => []),
  eraseEvents: vi.fn(async () => ({ deleted: 4 })),
  listSourceCounts: vi.fn(async () => [{ source: 'location', eventCount: 4, earliestAt: null, latestAt: null }]),
}));
vi.mock('../services/activityDigest.js', () => ({ refreshDigestsAfterErase: vi.fn(async () => {}) }));
vi.mock('../services/spotifyAuth.js', () => ({ clearAuth: vi.fn(async () => ({ cleared: true, deleted: 7 })) }));
vi.mock('../services/twinEnrichment.js', () => ({
  aggregateTwinEvidence: vi.fn(async () => ({ derivedAt: '2026-07-10T00:00:00.000Z' })),
}));
vi.mock('../services/messageDrafts.js', () => ({ deleteErasedOutreachDrafts: vi.fn(async () => {}) }));
vi.mock('../services/tribe.js', () => ({
  deleteAutoTouchpoints: vi.fn(async () => ({ touchpoints: 0, auditRows: 0 })),
}));

import { importSpotifyHistory } from '../services/spotifyImport.js';
import { importTakeoutLocationHistory } from '../services/takeoutLocationImport.js';
import { importDiscordHistory } from '../services/discordImport.js';
import { importWhatsappHistory } from '../services/whatsappImport.js';
import { importBrowserHistory } from '../services/browserHistoryImport.js';
import { importGmailMbox } from '../services/gmailMboxImport.js';
import { refreshDigestsAfterErase } from '../services/activityDigest.js';
import * as humanActivity from '../services/humanActivity.js';
import { deleteErasedOutreachDrafts } from '../services/messageDrafts.js';
import * as spotifyAuth from '../services/spotifyAuth.js';
import * as twinEnrichment from '../services/twinEnrichment.js';
import * as tribe from '../services/tribe.js';
import timelineRoutes from './timeline.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/timeline', timelineRoutes);
  app.use(errorMiddleware);
  return app;
}

// Build a minimal multipart/form-data body with one file part + optional fields.
function multipart(fields, file) {
  const boundary = '----portostest' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [name, value] of Object.entries(fields || {})) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    ));
  }
  if (file) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\n` +
      `Content-Type: ${file.contentType}\r\n\r\n`,
    ));
    parts.push(Buffer.from(file.content));
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(parts) };
}

describe('timeline read routes', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('passes optional source, hour, and keyset filters through the day route', async () => {
    const before = '2026-07-07T12:00:00.123456Z/row/with-slash';
    const params = new URLSearchParams({ date: '2026-07-07', hour: '0', before, limit: '2' });
    params.append('sources', 'gmail,calendar');
    params.append('sources', 'spotify,gmail');
    const res = await request(makeApp()).get(`/api/timeline/day?${params}`);
    expect(res.status).toBe(200);
    expect(humanActivity.getDaySummary).toHaveBeenCalledWith({
      date: '2026-07-07', hour: 0, sources: ['gmail', 'calendar', 'spotify'], limit: 2,
      before: { at: '2026-07-07T12:00:00.123456Z', id: 'row/with-slash' },
    });
  });

  it('accepts the legacy day request without filters or an explicit date', async () => {
    const res = await request(makeApp()).get('/api/timeline/day');
    expect(res.status).toBe(200);
    expect(humanActivity.getDaySummary).toHaveBeenCalledWith({});
  });

  it('validates and forwards cross-day search without caching it', async () => {
    const params = new URLSearchParams({
      q: '  Weekly % review  ', sources: 'gmail', from: '2026-07-01T00:00:00Z',
      to: '2026-07-08T00:00:00Z', limit: '3',
    });
    const res = await request(makeApp()).get(`/api/timeline/search?${params}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(humanActivity.searchEvents).toHaveBeenCalledWith({
      q: 'Weekly % review', sources: ['gmail'], from: '2026-07-01T00:00:00Z', to: '2026-07-08T00:00:00Z', limit: 3,
    });
  });

  it('keeps the search text out of rejected request logs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const res = await request(makeApp()).get('/api/timeline/search?q=fixture-secret-text&from=invalid');
      expect(res.status).toBe(400);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('[GET /api/timeline/search]'));
      expect(log.mock.calls.flat().join(' ')).not.toContain('fixture-secret-text');
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    'day?hour=24', 'day?hour=', 'day?hour=1&hour=2', 'day?before=invalid',
    'day?limit=501', 'day?sources=calendar,', 'search?q=%20', 'search?q=query&from=bad-date',
  ])('rejects invalid query parameters for %s before accessing the store', async (path) => {
    const res = await request(makeApp()).get(`/api/timeline/${path}`);
    expect(res.status).toBe(400);
    expect(humanActivity.getDaySummary).not.toHaveBeenCalled();
    expect(humanActivity.searchEvents).not.toHaveBeenCalled();
  });
});

describe('timeline import routes', () => {
  let app;
  beforeEach(() => { app = makeApp(); vi.clearAllMocks(); });

  it('POST /import/spotify parses the upload and calls the importer (real import)', async () => {
    const { boundary, body } = multipart(
      { preview: 'false' },
      { filename: 'history.json', contentType: 'application/json', content: '[]' },
    );
    const r = await request(app).post('/api/timeline/import/spotify')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.recorded).toBe(2);
    expect(importSpotifyHistory).toHaveBeenCalledWith(
      expect.objectContaining({ originalname: 'history.json' }),
      { dryRun: false },
    );
  });

  it('honors preview=true as a dry run', async () => {
    const { boundary, body } = multipart(
      { preview: 'true' },
      { filename: 'history.json', contentType: 'application/json', content: '[]' },
    );
    const r = await request(app).post('/api/timeline/import/spotify')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.dryRun).toBe(true);
    expect(r.body.recorded).toBe(0);
    expect(importSpotifyHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: true });
  });

  it('defaults preview to false when the field is absent', async () => {
    const { boundary, body } = multipart(
      {},
      { filename: 'export.zip', contentType: 'application/zip', content: 'PK...' },
    );
    const r = await request(app).post('/api/timeline/import/spotify')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(importSpotifyHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: false });
  });

  it('400s on an unrecognized preview token instead of silently importing', async () => {
    const { boundary, body } = multipart(
      { preview: 'maybe' },
      { filename: 'history.json', contentType: 'application/json', content: '[]' },
    );
    const r = await request(app).post('/api/timeline/import/spotify')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(400);
    expect(importSpotifyHistory).not.toHaveBeenCalled();
  });

  it('rejects a disallowed file type with 400', async () => {
    const { boundary, body } = multipart(
      {},
      { filename: 'notes.txt', contentType: 'text/plain', content: 'hi' },
    );
    const r = await request(app).post('/api/timeline/import/spotify')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(400);
    expect(importSpotifyHistory).not.toHaveBeenCalled();
  });

  it('400s when no file part is present', async () => {
    const { boundary, body } = multipart({ preview: 'false' }, null);
    const r = await request(app).post('/api/timeline/import/spotify')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(400);
    expect(importSpotifyHistory).not.toHaveBeenCalled();
  });

  it('POST /import/takeout-location parses the upload and calls the importer', async () => {
    const { boundary, body } = multipart(
      { preview: 'false' },
      { filename: '2021_MARCH.json', contentType: 'application/json', content: '{}' },
    );
    const r = await request(app).post('/api/timeline/import/takeout-location')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.recorded).toBe(2);
    expect(importTakeoutLocationHistory).toHaveBeenCalledWith(
      expect.objectContaining({ originalname: '2021_MARCH.json' }),
      { dryRun: false },
    );
  });

  it('takeout-location honors preview=true as a dry run', async () => {
    const { boundary, body } = multipart(
      { preview: 'true' },
      { filename: 'export.zip', contentType: 'application/zip', content: 'PK...' },
    );
    const r = await request(app).post('/api/timeline/import/takeout-location')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.dryRun).toBe(true);
    expect(r.body.recorded).toBe(0);
    expect(importTakeoutLocationHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: true });
  });

  it('takeout-location 400s on an unrecognized preview token', async () => {
    const { boundary, body } = multipart(
      { preview: 'maybe' },
      { filename: 'x.json', contentType: 'application/json', content: '{}' },
    );
    const r = await request(app).post('/api/timeline/import/takeout-location')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(400);
    expect(importTakeoutLocationHistory).not.toHaveBeenCalled();
  });

  it('POST /import/discord parses the upload and calls the importer', async () => {
    const { boundary, body } = multipart(
      { preview: 'false' },
      { filename: 'package.zip', contentType: 'application/zip', content: 'PK...' },
    );
    const r = await request(app).post('/api/timeline/import/discord')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.recorded).toBe(4);
    expect(importDiscordHistory).toHaveBeenCalledWith(
      expect.objectContaining({ originalname: 'package.zip' }),
      { dryRun: false },
    );
  });

  it('discord accepts a messages.csv upload', async () => {
    const { boundary, body } = multipart(
      { preview: 'true' },
      { filename: 'messages.csv', contentType: 'text/csv', content: 'ID,Timestamp\n1,2023-01-01 00:00:00\n' },
    );
    const r = await request(app).post('/api/timeline/import/discord')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.dryRun).toBe(true);
    expect(importDiscordHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: true });
  });

  it('discord rejects a disallowed file type with 400', async () => {
    const { boundary, body } = multipart(
      {},
      { filename: 'notes.txt', contentType: 'text/plain', content: 'hi' },
    );
    const r = await request(app).post('/api/timeline/import/discord')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(400);
    expect(importDiscordHistory).not.toHaveBeenCalled();
  });

  it('POST /import/whatsapp parses a .txt upload and calls the importer', async () => {
    const { boundary, body } = multipart(
      { preview: 'false' },
      { filename: 'WhatsApp Chat with Alice.txt', contentType: 'text/plain', content: '[2024-01-15, 6:30:45 PM] Alice: hi\n' },
    );
    const r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.recorded).toBe(2);
    expect(importWhatsappHistory).toHaveBeenCalledWith(
      expect.objectContaining({ originalname: 'WhatsApp Chat with Alice.txt' }),
      { dryRun: false, yourName: null, chatLabel: null, dateOrder: null },
    );
  });

  it('whatsapp accepts a zipped export as a preview dry run', async () => {
    const { boundary, body } = multipart(
      { preview: 'true' },
      { filename: 'WhatsApp Chat - Alice.zip', contentType: 'application/zip', content: 'PK...' },
    );
    const r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body.dryRun).toBe(true);
    expect(importWhatsappHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: true, yourName: null, chatLabel: null, dateOrder: null });
  });

  it('whatsapp threads yourName through for direction inference', async () => {
    const { boundary, body } = multipart(
      { preview: 'false', yourName: 'Alice' },
      { filename: 'WhatsApp Chat with Bob.txt', contentType: 'text/plain', content: '[2024-01-15, 6:30:45 PM] Alice: hi\n' },
    );
    const r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(importWhatsappHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: false, yourName: 'Alice', chatLabel: null, dateOrder: null });
  });

  it('whatsapp treats a blank yourName field as not provided (neutral)', async () => {
    const { boundary, body } = multipart(
      { preview: 'false', yourName: '   ' },
      { filename: 'WhatsApp Chat with Bob.txt', contentType: 'text/plain', content: '[2024-01-15, 6:30:45 PM] Alice: hi\n' },
    );
    const r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(importWhatsappHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: false, yourName: null, chatLabel: null, dateOrder: null });
  });

  it('whatsapp threads chatLabel through as the dedupe scope, blank → null', async () => {
    const withLabel = multipart(
      { preview: 'false', chatLabel: 'Family group' },
      { filename: '_chat.txt', contentType: 'text/plain', content: '[2024-01-15, 6:30:45 PM] Alice: hi\n' },
    );
    let r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${withLabel.boundary}`)
      .send(withLabel.body);
    expect(r.status).toBe(200);
    expect(importWhatsappHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: false, yourName: null, chatLabel: 'Family group', dateOrder: null });

    const blankLabel = multipart(
      { preview: 'false', chatLabel: '   ' },
      { filename: '_chat.txt', contentType: 'text/plain', content: '[2024-01-15, 6:30:45 PM] Alice: hi\n' },
    );
    r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${blankLabel.boundary}`)
      .send(blankLabel.body);
    expect(r.status).toBe(200);
    expect(importWhatsappHistory).toHaveBeenLastCalledWith(expect.anything(), { dryRun: false, yourName: null, chatLabel: null, dateOrder: null });
  });

  it('whatsapp threads dateOrder through and rejects an unknown value', async () => {
    const file = { filename: 'WhatsApp Chat with Bob.txt', contentType: 'text/plain', content: '03/04/24, 18:30 - Alice: hi\n' };
    let { boundary, body } = multipart({ preview: 'false', dateOrder: 'dmy' }, file);
    let r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${boundary}`).send(body);
    expect(r.status).toBe(200);
    expect(importWhatsappHistory).toHaveBeenLastCalledWith(expect.anything(), { dryRun: false, yourName: null, chatLabel: null, dateOrder: 'dmy' });
    ({ boundary, body } = multipart({ preview: 'false', dateOrder: 'ydm' }, file));
    r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${boundary}`).send(body);
    expect(r.status).toBe(400);
  });

  it('whatsapp rejects a disallowed file type with 400', async () => {
    const { boundary, body } = multipart(
      {},
      { filename: 'data.json', contentType: 'application/json', content: '{}' },
    );
    const r = await request(app).post('/api/timeline/import/whatsapp')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(400);
    expect(importWhatsappHistory).not.toHaveBeenCalled();
  });

  it('POST /import/browser parses a History.json upload and calls the importer', async () => {
    const { boundary, body } = multipart(
      { preview: 'false' },
      { filename: 'History.json', contentType: 'application/json', content: '{"Browser History":[]}' },
    );
    const r = await request(app).post('/api/timeline/import/browser')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ recorded: 2, mapped: 2 });
    expect(importBrowserHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: false });
  });

  it('browser honors preview=true as a dry run', async () => {
    const { boundary, body } = multipart(
      { preview: 'true' },
      { filename: 'Takeout.zip', contentType: 'application/zip', content: 'PK\x03\x04zip' },
    );
    const r = await request(app).post('/api/timeline/import/browser')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dryRun: true, recorded: 0 });
    expect(importBrowserHistory).toHaveBeenCalledWith(expect.anything(), { dryRun: true });
  });

  it('browser rejects a disallowed file type with 400', async () => {
    const { boundary, body } = multipart(
      {},
      { filename: 'history.txt', contentType: 'text/plain', content: 'nope' },
    );
    const r = await request(app).post('/api/timeline/import/browser')
      .set('content-type', `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(400);
    expect(importBrowserHistory).not.toHaveBeenCalled();
  });

  // Gmail is PATH-BASED (a JSON body, not a multipart upload) because the Takeout
  // `.mbox` is multi-GB and doesn't fit the 200MB upload flow.
  it('POST /import/gmail parses a path body and calls the importer (real import)', async () => {
    const r = await request(app).post('/api/timeline/import/gmail')
      .send({ path: '~/Takeout/Mail/all.mbox', preview: false });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ recorded: 5, mapped: 5 });
    expect(importGmailMbox).toHaveBeenCalledWith({
      path: '~/Takeout/Mail/all.mbox', dryRun: false, selfEmails: [],
    });
  });

  it('gmail honors preview=true as a dry run', async () => {
    const r = await request(app).post('/api/timeline/import/gmail')
      .send({ path: '/data/Mail', preview: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dryRun: true, recorded: 0 });
    expect(importGmailMbox).toHaveBeenCalledWith({ path: '/data/Mail', dryRun: true, selfEmails: [] });
  });

  it('gmail threads yourEmail through as selfEmails for direction inference', async () => {
    const r = await request(app).post('/api/timeline/import/gmail')
      .send({ path: '/data/all.mbox', preview: false, yourEmail: 'me@gmail.com' });
    expect(r.status).toBe(200);
    expect(importGmailMbox).toHaveBeenCalledWith({
      path: '/data/all.mbox', dryRun: false, selfEmails: ['me@gmail.com'],
    });
  });

  it('gmail treats a blank yourEmail as not provided', async () => {
    const r = await request(app).post('/api/timeline/import/gmail')
      .send({ path: '/data/all.mbox', preview: false, yourEmail: '   ' });
    expect(r.status).toBe(200);
    expect(importGmailMbox).toHaveBeenCalledWith({
      path: '/data/all.mbox', dryRun: false, selfEmails: [],
    });
  });

  it('gmail 400s when path is missing', async () => {
    const r = await request(app).post('/api/timeline/import/gmail').send({ preview: false });
    expect(r.status).toBe(400);
    expect(importGmailMbox).not.toHaveBeenCalled();
  });
});

describe('timeline erase routes (#12987)', () => {
  let app;
  beforeEach(() => { app = makeApp(); vi.clearAllMocks(); });

  it('DELETE /events erases one source with its range and returns the count', async () => {
    const r = await request(app).delete('/api/timeline/events?source=location&from=2026-01-01T00:00:00.000Z');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ deleted: 4 });
    expect(humanActivity.eraseEvents).toHaveBeenCalledWith({ source: 'location', from: '2026-01-01T00:00:00.000Z' });
    expect(twinEnrichment.aggregateTwinEvidence).not.toHaveBeenCalled();
    expect(tribe.deleteAutoTouchpoints).not.toHaveBeenCalled();
  });

  it('disconnects Spotify on a full source erasure, returns its count, and leaves the evidence refresh to the disconnect', async () => {
    const response = await request(app).delete('/api/timeline/events?source=spotify');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deleted: 7 });
    expect(humanActivity.eraseEvents).not.toHaveBeenCalled();
    expect(spotifyAuth.clearAuth).toHaveBeenCalledTimes(1);
    expect(twinEnrichment.aggregateTwinEvidence).not.toHaveBeenCalled();
    expect(tribe.deleteAutoTouchpoints).not.toHaveBeenCalled();

    await request(app).delete('/api/timeline/events?source=spotify&kind=media.listen');
    await request(app).delete('/api/timeline/events?source=spotify&from=2026-01-01T00:00:00.000Z');
    expect(spotifyAuth.clearAuth).toHaveBeenCalledTimes(1);
    expect(twinEnrichment.aggregateTwinEvidence.mock.calls).toEqual([[{ erased: true, deleted: 4 }], [{ erased: true, deleted: 4 }]]);
  });

  it('also refreshes twin evidence when the digest cleanup fails, and reports that failure (#26116)', async () => {
    humanActivity.eraseEvents.mockResolvedValueOnce({ deleted: 4, days: ['2026-07-04'] });
    refreshDigestsAfterErase.mockRejectedValueOnce(new Error('Storage unavailable'));
    const r = await request(app).delete('/api/timeline/events?source=youtube');
    expect(r.status).toBe(500);
    expect(twinEnrichment.aggregateTwinEvidence).toHaveBeenCalledWith({ erased: true, deleted: 4 });
  });

  it('refreshes twin evidence with erased flag when erasing youtube', async () => {
    const r = await request(app).delete('/api/timeline/events?source=youtube');
    expect(r.status).toBe(200);
    expect(twinEnrichment.aggregateTwinEvidence).toHaveBeenCalledWith({ erased: true, deleted: 4 });
    expect(tribe.deleteAutoTouchpoints).not.toHaveBeenCalled();
  });

  it.each(['calendar', 'gmail', 'outlook', 'teams', 'imessage', 'signal'])(
    'cascades %s erasure into tribe auto-touchpoints (with range) and twin evidence',
    async (source) => {
      const from = '2026-07-01T00:00:00.000Z';
      const to = '2026-07-08T00:00:00.000Z';
      const r = await request(app).delete(`/api/timeline/events?${new URLSearchParams({ source, from, to })}`);
      expect(r.status).toBe(200);
      expect(twinEnrichment.aggregateTwinEvidence).toHaveBeenCalledWith({ erased: true, deleted: 4 });
      expect(tribe.deleteAutoTouchpoints).toHaveBeenCalledWith({ source, from, to });
      expect(deleteErasedOutreachDrafts).toHaveBeenCalledAfter(humanActivity.eraseEvents);
    },
  );

  it('skips twin evidence refresh on message.received-only erasure while still removing matching touchpoints', async () => {
    const r = await request(app).delete('/api/timeline/events?source=gmail&kind=message.received');
    expect(r.status).toBe(200);
    expect(twinEnrichment.aggregateTwinEvidence).not.toHaveBeenCalled();
    expect(tribe.deleteAutoTouchpoints).toHaveBeenCalledWith({ source: 'gmail' });
  });

  it('rejects a missing or empty source without deleting', async () => {
    expect((await request(app).delete('/api/timeline/events')).status).toBe(400);
    expect((await request(app).delete('/api/timeline/events?source=')).status).toBe(400);
    expect(humanActivity.eraseEvents).not.toHaveBeenCalled();
  });

  it('accepts every listed connector source for exact scoped erasure', async () => {
    const sources = ['location', 'imap', 'teams', `connector-${'x'.repeat(80)}`]
      .map(source => ({ source, eventCount: 4 }));
    humanActivity.listSourceCounts.mockResolvedValueOnce(sources);
    const listed = await request(app).get('/api/timeline/sources');
    expect(listed.status).toBe(200);
    expect(listed.body.sources).toEqual(sources);
    for (const { source } of listed.body.sources) {
      const erased = await request(app).delete(`/api/timeline/events?${new URLSearchParams({ source })}`);
      expect(erased.status).toBe(200);
      expect(humanActivity.eraseEvents).toHaveBeenLastCalledWith({ source });
    }
  });
});

describe('timeline Cache-Control headers (#21375)', () => {
  let app;
  beforeEach(() => { app = makeApp(); vi.clearAllMocks(); });

  it.each([
    ['GET /day', () => request(app).get('/api/timeline/day')],
    ['GET /search', () => request(app).get('/api/timeline/search?q=query')],
    ['GET /sources', () => request(app).get('/api/timeline/sources')],
    ['DELETE /events', () => request(app).delete('/api/timeline/events?source=location')],
    ['POST /import/gmail (preview)', () => request(app).post('/api/timeline/import/gmail').send({ path: '/data/all.mbox', preview: true })],
    ['POST /import/gmail (commit)', () => request(app).post('/api/timeline/import/gmail').send({ path: '/data/all.mbox', preview: false })],
  ])('%s returns Cache-Control: private, no-store', async (_label, send) => {
    const res = await send();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it.each([
    ['spotify', 'history.json', 'application/json', '[]'],
    ['takeout-location', '2021_MARCH.json', 'application/json', '{}'],
    ['discord', 'package.zip', 'application/zip', 'PK...'],
    ['whatsapp', 'chat.txt', 'text/plain', '[2024-01-15, 6:30:45 PM] Alice: hi\n'],
    ['browser', 'History.json', 'application/json', '{"Browser History":[]}'],
    ['youtube', 'watch-history.json', 'application/json', '[]'],
  ])('POST /import/%s returns Cache-Control: private, no-store on preview and commit', async (importer, filename, contentType, content) => {
    for (const preview of ['true', 'false']) {
      const { boundary, body } = multipart({ preview }, { filename, contentType, content });
      const res = await request(app).post(`/api/timeline/import/${importer}`)
        .set('content-type', `multipart/form-data; boundary=${boundary}`)
        .send(body);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });
});
