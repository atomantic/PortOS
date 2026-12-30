import { describe, it, expect, vi, afterEach } from 'vitest';
import { listGalleryPage, listGalleryFacets, listGalleryCollectionSummaries, listImageVariants, listUnsortedGalleryFiles } from './gallery.js';
import { imageToRow, recordSearchText } from './logic.js';
import { query } from '../../lib/db.js';
import { reconcileMediaAssets } from './db.js';

const { listAnnotations, loadHistory, loadCompactHistory, searchText, listCollections, getCollection } = vi.hoisted(() => ({
  listAnnotations: vi.fn(), loadHistory: vi.fn(), loadCompactHistory: vi.fn(), searchText: vi.fn(), listCollections: vi.fn(), getCollection: vi.fn() }));
// `searchText` stands in for the per-revision cache: unset, a row is searched as given.
vi.mock('../videoGen/history.js', () => ({ loadHistory, loadCompactHistory,
  videoSearchText: row => searchText(row) ?? JSON.stringify(row).toLowerCase() }));
const setHistory = (videos) => { loadHistory.mockResolvedValue(videos); loadCompactHistory.mockResolvedValue(videos); };
vi.mock('../mediaCollections.js', () => ({ listCollections, getCollection }));
vi.mock('../mediaAnnotations.js', () => ({ listAnnotations }));
const { resolveMediaLocations } = vi.hoisted(() => ({ resolveMediaLocations: vi.fn() }));
vi.mock('../peer/peerHostedMedia.js', () => ({ resolveMediaLocations }));

vi.mock('../../lib/db.js', () => ({ query: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

const { unusedMediaScope } = vi.hoisted(() => ({ unusedMediaScope: vi.fn() }));
vi.mock('../mediaUnused.js', () => ({ unusedMediaScope }));

describe('unused media filter', () => {
  it('narrows a page to the unused files, adds what is excluded to Unsorted, and notes where each was a take', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    query.mockImplementation(async sql => sql.includes('COUNT(*)') ? { rows: [{ count: '1' }] } : { rows: [{ kind: 'image', data: { filename: 'old.png' } }] });
    const describeKey = key => [{ label: key }];
    listCollections.mockResolvedValue([{ id: 'c', items: [{ kind: 'image', ref: 'filed.png' }] }]);
    unusedMediaScope.mockResolvedValue({ excludeKeys: new Set(['image:used.png']), describe: describeKey });
    const page = await listGalleryPage({ kind: 'all', media: true, videoSnapshot: [], use: 'unused', collectionId: 'unsorted' });
    expect(unusedMediaScope).toHaveBeenCalledWith({ use: 'unused', project: undefined });
    expect(page.items[0].data.unused).toEqual([{ label: 'image:old.png' }]);
    expect(query.mock.calls[0][1]).toContainEqual(['image:used.png', 'image:filed.png']);
    query.mockClear();
    getCollection.mockResolvedValue({ items: [{ kind: 'image', ref: 'a.png' }, { kind: 'image', ref: 'b.png' }] });
    unusedMediaScope.mockResolvedValue({ mediaKeys: new Set(['image:b.png', 'image:c.png']), describe: describeKey });
    await listGalleryPage({ kind: 'all', media: true, videoSnapshot: [], use: 'replaced', project: 'film:1', collectionId: 'c' });
    expect(query.mock.calls[0][1]).toContainEqual(['image:b.png']);
  });
});

describe('indexed gallery page', () => {
  it('projects old CLI input claims accurately in paged gallery results without changing the indexed record', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    const item = { filename: 'old.png', mode: 'codex', inputProvenance: 'provider-inputs' };
    query.mockImplementation(async sql => sql.includes('COUNT(*)')
      ? { rows: [{ count: '1' }] } : { rows: [imageToRow(item)] });
    const page = await listGalleryPage({ limit: 5 });
    expect(page.items[0].inputProvenance).toBe('cli-attachments');
    expect(item.inputProvenance).toBe('provider-inputs');
  });

  it('projects old CLI input claims for mixed pages and image variants', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    const item = { filename: 'old.png', mode: 'grok', inputProvenance: 'provider-inputs' };
    query.mockImplementation(async sql => {
      if (sql.includes('COUNT(*)')) return { rows: [{ count: '1' }] };
      if (sql.includes("data->>'cleanedFrom'")) return { rows: [] };
      return { rows: [{ kind: 'image', data: item }] };
    });
    const page = await listGalleryPage({ kind: 'all', media: true, videoSnapshot: [] });
    expect(page.items[0].data.inputProvenance).toBe('cli-requested');
    const variants = await listImageVariants('old.png');
    expect(variants[0].inputProvenance).toBe('cli-requested');
    expect(item.inputProvenance).toBe('provider-inputs');
  });

  it('bounds production SQL reads and preserves metadata without invoking disk', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    const item = { filename: 'fox.png', path: '/data/images/fox.png', prompt: '100% fox', seed: 8, hidden: false, loraNames: ['portrait'] };
    query.mockImplementation(async sql => sql.includes('COUNT(*)')
      ? { rows: [{ count: '27' }] } : { rows: [imageToRow(item)] });
    const disk = vi.fn();
    expect(await listGalleryPage({ limit: 5, offset: 10, q: '100% fox', hidden: false }, disk))
      .toEqual({ items: [item], total: 27, limit: 5, offset: 10 });
    const [sql, params] = query.mock.calls.find(([sql]) => sql.startsWith('SELECT data'));
    expect(sql).toContain('ORDER BY created_at DESC, media_key ASC LIMIT $4 OFFSET $5');
    expect(params).toEqual(['image', '100%', 'fox', 5, 10]);
    // Search and visibility read stored columns: nothing decodes `data` to filter.
    expect(sql).toContain('FROM media_assets WHERE kind = $1 AND NOT is_hidden AND strpos(search_text, $2) > 0 AND strpos(search_text, $3) > 0');
    for (const [counted] of query.mock.calls) expect(counted).not.toMatch(/data::text|lower\(|data->/);
    expect(disk).not.toHaveBeenCalled();
  });

  it('binds and serializes the synthetic video snapshot once for a mixed summary page', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    const serialize = vi.fn(function () { return { id: this.id, createdAt: this.createdAt }; });
    const videos = Array.from({ length: 200 }, (_, i) => ({
      id: `example-${i}`, createdAt: '2026-01-01', toJSON: serialize,
    }));
    setHistory(videos);
    listAnnotations.mockResolvedValue({ 'video:example-1': { own: { starred: true } } });
    query.mockResolvedValue({ rows: [{ items: [], total: '1', hiddenTotal: '0', image: '0', video: '200' }] });
    expect(await listGalleryPage({ kind: 'video', summary: true, starred: true, limit: 1, offset: 1 }))
      .toEqual({ items: [], total: 1, hiddenTotal: 0, counts: { image: 0, video: 200, all: 200 }, limit: 1, offset: 1 });
    expect(query).toHaveBeenCalledTimes(1);
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(serialize).toHaveBeenCalledTimes(200);
    const [sql, params] = query.mock.calls[0];
    expect(sql.match(/jsonb_array_elements/g)).toHaveLength(1);
    expect(sql).toContain('gallery_assets AS MATERIALIZED');
    expect(JSON.parse(params[0])).toHaveLength(200);
    expect(params.slice(-2)).toEqual([1, 1]);
  });

  // Row/count equivalence against real PostgreSQL lives in
  // galleryCollections.db.test.js; this pins what crosses into SQL (#9676).
  it('binds compact video sources for a compact page, and only the matching ones for a search', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    const video = { id: 'clip-1', filename: 'clip.mp4', thumbnail: 'clip.png', prompt: 'x'.repeat(8192), stitchedFrom: ['a', 'b'], trimmedFrom: 'original-clip', guidanceScale: 3, universeId: 'u' };
    setHistory([video]);
    const compactCard = { compact: true, id: 'clip-1', filename: 'clip.mp4', thumbnail: 'clip.png', stitchedFrom: ['a', 'b'], trimmedFrom: 'original-clip', prompt: 'x'.repeat(240) + '…' };
    const input = { kind: 'all', media: true, summary: true, hidden: false, compact: true, limit: 60 };

    query.mockImplementation(async (_sql, params) => ({ rows: [{ items: JSON.parse(params[0]).map(row => ({ kind: 'video', data: row.data })),
      total: '9', hiddenTotal: '2', image: '4', video: '5' }] }));
    const page = await listGalleryPage(input);
    expect(page).toMatchObject({ total: 9, hiddenTotal: 2, counts: { image: 4, video: 5, all: 9 } });
    expect(page.items).toEqual([{ kind: 'video', data: compactCard }]);
    const [sql, params] = query.mock.calls[0];
    expect(JSON.parse(params[0])[0].data).toEqual({ id: 'clip-1', filename: 'clip.mp4', thumbnail: 'clip.png',
      stitchedFrom: ['a', 'b'], trimmedFrom: 'original-clip', universeId: 'u', _promptPreviewSource: 'x'.repeat(241) });
    expect(sql).toMatch(/LIMIT \$\d+ OFFSET \$\d+[\s\S]+jsonb_each\(ma\.data\)/);
    expect(sql.match(/jsonb_each\(/g)).toHaveLength(1);

    // A search reads the cached compact snapshot and its search text (#18631):
    // the full history is never loaded, and only matching compact rows are bound.
    const other = { id: 'clip-2', filename: 'other.mp4', width: 640, height: 360 };
    const texts = new Map([[video, '{"sentprompt": "a needle beyond the card"} video'], [other, '{"prompt": "unrelated"} video 640x360']]);
    loadHistory.mockClear();
    loadCompactHistory.mockResolvedValue([video, other]);
    searchText.mockImplementation(row => texts.get(row));
    const boundFor = async (q) => {
      query.mockClear();
      const found = await listGalleryPage({ ...input, q });
      const [searchSql, searchParams] = query.mock.calls[0];
      // The source filter runs once, inside the CTE, not once per aggregate.
      expect(searchSql.match(/strpos\(search_text/g)).toHaveLength(q.trim().split(/\s+/).length);
      expect(searchSql).not.toMatch(/data::text|lower\(/);
      return { found, videos: JSON.parse(searchParams[0]).map(row => row.data), text: searchParams[1] };
    };
    const needle = await boundFor('Needle  BEYOND');
    expect(needle.found.items).toEqual([{ kind: 'video', data: compactCard }]);
    expect(needle.videos).toEqual([{ id: 'clip-1', filename: 'clip.mp4', thumbnail: 'clip.png',
      stitchedFrom: ['a', 'b'], trimmedFrom: 'original-clip', universeId: 'u', _promptPreviewSource: 'x'.repeat(241) }]);
    // Survivors carry the query, not their record text, as the text SQL matches.
    expect(needle.text).toBe('needle beyond');
    expect((await boundFor('640x360 video')).videos).toEqual([other]);
    expect((await boundFor('needle unrelated')).videos).toEqual([]);
    expect(loadHistory).not.toHaveBeenCalled();
  });

  it('does not turn an index failure into a full disk scan', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    query.mockRejectedValue(new Error('database unavailable'));
    const disk = vi.fn();
    await expect(listGalleryPage({}, disk)).rejects.toThrow('database unavailable');
    expect(disk).not.toHaveBeenCalled();
  });
});


describe('recent image filters', () => {
  it('filters by the local author before paging and counts hidden matches without loading rows', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    listAnnotations.mockResolvedValue({
      'image:own.png': { own: { starred: true } },
      'image:peer.png': { own: null, others: [{ starred: true }] },
    });
    query.mockImplementation(async sql => sql.includes('COUNT(*)')
      ? { rows: [{ count: sql.includes('NOT is_hidden') ? '12' : '2' }] }
      : { rows: [{ data: { filename: 'own.png' } }] });
    const disk = vi.fn();
    const page = await listGalleryPage({ limit: 5, starred: true, hidden: false, summary: true }, disk);
    expect(page).toEqual({ items: [{ filename: 'own.png' }], total: 12, hiddenTotal: 2, limit: 5, offset: 0 });
    expect(query).toHaveBeenCalledTimes(3);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('media_key = ANY($2::text[])');
      expect(params[1]).toEqual(['image:own.png']);
    }
    expect(disk).not.toHaveBeenCalled();
  });

  it('scopes a page to the local author\'s good or bad rating in the file escape hatch', async () => {
    const disk = vi.fn(async () => [{ filename: 'keep.png' }, { filename: 'junk.png' }, { filename: 'plain.png' }]);
    listAnnotations.mockResolvedValue({
      'image:keep.png': { own: { starred: false, rating: 'good' } },
      'image:junk.png': { own: { starred: true, rating: 'bad' }, others: [{ rating: 'good' }] },
      'image:plain.png': { own: null, others: [{ rating: 'bad' }] },
    });
    expect((await listGalleryPage({ limit: 5, rating: 'bad' }, disk)).items).toEqual([{ filename: 'junk.png' }]);
    expect((await listGalleryPage({ limit: 5, rating: 'good', starred: true }, disk)).items).toEqual([]);
  });

  it('uses exact filename lookup for older deep links and handles empty own favorites in the file escape hatch', async () => {
    const disk = vi.fn(async () => [
      { filename: 'new.png' }, { filename: 'older.png', hidden: true },
    ]);
    expect(await listGalleryPage({ limit: 1, filename: 'older.png' }, disk))
      .toEqual({ items: [{ filename: 'older.png', hidden: true }], total: 1, limit: 1, offset: 0 });
    listAnnotations.mockResolvedValue({ 'image:older.png': { others: [{ starred: true }] } });
    expect(await listGalleryPage({ limit: 5, starred: true, summary: true }, disk))
      .toEqual({ items: [], total: 0, hiddenTotal: 0, limit: 5, offset: 0 });

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    query.mockImplementation(async sql => sql.includes('COUNT(*)') ? { rows: [{ count: '0' }] } : { rows: [] });
    await listGalleryPage({ limit: 1, filename: 'older.png' }, disk);
    expect(query.mock.calls[0][0]).toContain('ref = $2');
    expect(query.mock.calls[0][1]).toEqual(['image', 'older.png', 1, 0]);
  });
});

describe('scoped browsing compatibility', () => {
  it('intersects collection membership, requested keys and own stars while keeping collection order and kind counts', async () => {
    const images = ['a.png', 'b.png', 'c.png', 'd.png'].map(filename => ({ filename }));
    const options = {
      kind: 'all', summary: true, starred: true, collectionId: 'col', videoSnapshot: [],
      mediaKeys: ['image:a.png', 'image:b.png', 'image:c.png', 'image:d.png'],
      collectionSnapshot: [{ id: 'col', items: [
        { kind: 'image', ref: 'a.png', addedAt: '2026-01-01' },
        { kind: 'image', ref: 'b.png', addedAt: '2026-01-03' },
        { kind: 'image', ref: 'c.png', addedAt: '2026-01-02' },
        { kind: 'image', ref: 'a.png', addedAt: '2026-01-04' },
      ] }],
    };
    listAnnotations.mockResolvedValue({
      'image:a.png': { own: { starred: true } },
      'image:b.png': { own: { starred: true } },
      'image:d.png': { own: { starred: true } },
    });
    const disk = async () => images;
    expect(await listGalleryPage(options, disk)).toMatchObject({
      items: images.slice(0, 2).map(data => ({ kind: 'image', data })),
      total: 2, counts: { image: 3, video: 0, all: 3 },
    });
    expect(await listGalleryPage({ ...options, mediaKeys: [] }, disk)).toMatchObject({
      items: [], total: 0, counts: { image: 0, video: 0, all: 0 },
    });
  });

  it('keeps search tokens, global counts, collection order and unfiled membership before paging', async () => {
    const images = [
      { filename: 'a.png', universeId: 'u', universeName: 'Example', width: 1024, height: 768, entryCategory: 'places', entryKind: 'canon', createdAt: '2026-01-03' },
      { filename: 'b.png', prompt: 'loose', hidden: true, createdAt: '2026-01-01' },
    ];
    const video = { id: 'v', filename: 'v.mp4', upscaledFrom: 'source', createdAt: '2026-01-02' };
    setHistory([video]);
    const collection = { id: 'col', name: 'Example collection', items: [
      { kind: 'image', ref: 'a.png', addedAt: '2026-01-01' },
      { kind: 'video', ref: 'v', addedAt: '2026-01-04' },
    ] };
    listCollections.mockResolvedValue([collection]); getCollection.mockResolvedValue(collection);
    const disk = async () => images;
    expect((await listGalleryPage({ q: '1024x768 image', universeId: 'u', entryCategory: 'places', entryKind: 'canon', limit: 1 }, disk)).items).toEqual([images[0]]);
    const videos = await listGalleryPage({ kind: 'video', summary: true }, disk);
    expect(videos.counts).toEqual({ image: 2, video: 1, all: 3 });
    expect(videos.items).toEqual([{ kind: 'video', data: video }]);
    expect((await listGalleryPage({ kind: 'all', collectionId: 'col', limit: 1 }, disk)).items).toEqual([{ kind: 'video', data: video }]);
    expect((await listGalleryPage({ kind: 'all', collectionId: 'unsorted', limit: 1 }, disk)).items).toEqual([{ kind: 'image', data: images[1] }]);
    expect(await listGalleryFacets(disk)).toEqual({ universes: [{ id: 'u', name: 'Example' }], categories: ['places'], kinds: ['canon'], collections: [{ id: 'col', name: 'Example collection' }] });
    resolveMediaLocations.mockImplementation(async items => items.map(() => ({ location: 'local' })));
    const summaries = await listGalleryCollectionSummaries(disk);
    expect(summaries.find(s => s.id === 'col')).toMatchObject({ total: 2, cover: '/data/image-thumbnails/a.webp' });
    expect(summaries.find(s => s.id === 'unsorted')).toMatchObject({ total: 1, counts: { image: 1, video: 0, all: 1 } });
  });
});

describe('media made before an instant', () => {
  const before = '2026-01-04T00:00:00.000Z';

  it('lists and counts nothing newer, newest first, with search, kind, collection and favorites', async () => {
    const image = (name, createdAt, extra) => ({ filename: `${name}.png`, prompt: 'fox', createdAt, ...extra });
    const images = [image('new', before), image('late', '2026-01-03T23:59:59.999Z'), image('hidden', '2026-01-02', { hidden: true }),
      image('old', '2026-01-01', { prompt: 'heron' }), image('undated')];
    setHistory([{ id: 'new-clip', prompt: 'fox', createdAt: '2026-01-05' }, { id: 'clip', prompt: 'fox', createdAt: '2026-01-02' }]);
    const items = ['old', 'late', 'new'].map((name, index) => ({ kind: 'image', ref: `${name}.png`, addedAt: `2026-02-0${3 - index}` }));
    getCollection.mockResolvedValue({ items });
    listAnnotations.mockResolvedValue({ 'image:new.png': { own: { starred: true } }, 'video:clip': { own: { starred: true } } });
    const list = async options => {
      const page = await listGalleryPage({ media: true, kind: 'all', summary: true, hidden: false, before, ...options }, async () => images);
      return { ...page, names: page.items.map(({ data }) => data.filename ?? data.id) };
    };
    expect(await list()).toMatchObject({ names: ['late.png', 'clip', 'old.png', 'undated.png'], total: 4, hiddenTotal: 1, counts: { all: 4, image: 3, video: 1 } });
    expect(await list({ q: 'heron' })).toMatchObject({ names: ['old.png'], total: 1 });
    expect(await list({ kind: 'video' })).toMatchObject({ names: ['clip'], total: 1, counts: { all: 4 } });
    expect(await list({ starred: true })).toMatchObject({ names: ['clip'], total: 1 });
    // Without a date the collection keeps its own order: the item added last comes first.
    expect((await list({ collectionId: 'c', before: undefined })).names).toEqual(['old.png', 'late.png', 'new.png']);
    expect(await list({ collectionId: 'c' })).toMatchObject({ names: ['late.png', 'old.png'], total: 2 });
  });

  it('indexes a record without a date as the oldest, as the file backend sorts it', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 });
    await reconcileMediaAssets({ listGallery: async () => [{ filename: 'undated.png' }], loadHistory: async () => [{ id: 'undated' }] });
    const [, params] = query.mock.calls.find(([sql]) => sql.startsWith('INSERT'));
    expect([params[5], params[11]]).toEqual(['1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z']);
  });
});

describe('collection cover projection', () => {
  it('returns a zero count and null cover if no Unsorted summary row is returned', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    setHistory([]);
    listCollections.mockResolvedValue([]);
    query.mockResolvedValue({ rows: [] });
    resolveMediaLocations.mockResolvedValue([]);

    expect(await listGalleryCollectionSummaries()).toEqual([
      { id: 'unsorted', counts: { image: 0, video: 0, all: 0 }, total: 0, cover: null },
    ]);
  });

  it('serves thumbnails and nulls covers whose asset is gone locally and on every peer', async () => {
    vi.stubEnv('MEMORY_BACKEND', 'file');
    setHistory([]);
    const collections = [
      { id: 'ok', items: [{ kind: 'image', ref: 'a.png', addedAt: '2026-01-01' }] },
      { id: 'gone', items: [{ kind: 'image', ref: 'b.png', addedAt: '2026-01-01' }] },
    ];
    listCollections.mockResolvedValue(collections);
    getCollection.mockImplementation(async id => collections.find(c => c.id === id));
    resolveMediaLocations.mockImplementation(async items => items.map(i => ({ location: i.ref === 'b.png' ? 'missing' : 'local' })));
    const disk = async () => [{ filename: 'a.png', createdAt: '2026-01-01' }, { filename: 'b.png', createdAt: '2026-01-01' }];
    const byId = Object.fromEntries((await listGalleryCollectionSummaries(disk)).map(s => [s.id, s.cover]));
    expect(byId.ok).toBe('/data/image-thumbnails/a.webp');
    expect(byId.gone).toBeNull();
  });
});

describe('collection cover probes', () => {
  it('probes a poster-style video thumbnail by its real filename and leaves uppercase PNG covers unprobed', async () => {
    vi.stubEnv('MEMORY_BACKEND', 'file');
    const video = { id: 'vid', filename: 'vid.mp4', thumbnail: 'vid-poster-1234.jpg', createdAt: '2026-01-02' };
    setHistory([video]);
    const collections = [
      { id: 'poster', items: [{ kind: 'video', ref: 'vid', addedAt: '2026-01-01' }] },
      { id: 'upper', items: [{ kind: 'image', ref: 'NAME.PNG', addedAt: '2026-01-01' }] },
    ];
    listCollections.mockResolvedValue(collections);
    getCollection.mockImplementation(async id => collections.find(c => c.id === id));
    resolveMediaLocations.mockImplementation(async items => items.map(() => ({ location: 'local' })));
    const byId = Object.fromEntries((await listGalleryCollectionSummaries(async () => [{ filename: 'NAME.PNG', createdAt: '2026-01-01' }])).map(s => [s.id, s.cover]));
    expect(byId.poster).toBe('/data/video-thumbnails/vid-poster-1234.jpg');
    expect(byId.upper).toBe('/data/images/NAME.PNG');
    const probed = resolveMediaLocations.mock.calls.flatMap(([items]) => items);
    expect(probed).toContainEqual(expect.objectContaining({ kind: 'video', ref: 'vid.mp4' }));
    expect(probed.some(p => /NAME/i.test(p.ref))).toBe(false);
  });
});

// The route test (routes/imageGen.clean.test.js) owns the both-directions
// contract end to end against a real clean. What only lives here: the SQL the
// indexed path emits, and the disk path the route test cannot reach because
// the test runner always takes the escape hatch.
describe('image variant lookup', () => {
  const original = { filename: 'fox.png', path: '/data/images/fox.png', prompt: 'a fox' };
  const cleaned = { filename: 'fox_clean-resize-squeeze.png', path: '/data/images/fox_clean-resize-squeeze.png', cleanedFrom: 'fox.png', cleanLevel: 'resize-squeeze' };

  it.each([
    ['the original', 'fox.png'],
    ['a cleaned copy', 'fox_clean-resize-squeeze.png'],
  ])('reads the whole gallery once per call when opened from %s', async (_label, opened) => {
    const disk = vi.fn(async () => [original, cleaned, { filename: 'unrelated.png' }]);
    expect(await listImageVariants(opened, disk)).toEqual([original, cleaned]);
    // Each read is a directory scan plus a sidecar read per image.
    expect(disk).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  // An auto-cleaned image replaced its source in place and carries no
  // `cleanedFrom`, so it IS the group root, never a sibling of itself.
  it('returns just the group root for an auto-cleaned image', async () => {
    const auto = { filename: 'owl.png', autoCleaned: true };
    expect(await listImageVariants('owl.png', vi.fn(async () => [auto]))).toEqual([auto]);
  });

  it('binds the reverse lookup to the group root and scopes it to images', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    query.mockImplementation(async sql => sql.includes("data->>'cleanedFrom'")
      ? { rows: [imageToRow(cleaned)] } : { rows: [imageToRow(original)] });
    // Opened from the CLEANED copy, so the root is reached via its cleanedFrom.
    expect(await listImageVariants(cleaned.filename, vi.fn())).toEqual([original, cleaned]);
    const [sql, params] = query.mock.calls.find(([sql]) => sql.includes("data->>'cleanedFrom'"));
    expect(sql).toContain('kind = $1');
    expect(params).toEqual(['image', 'fox.png']);
  });
});

describe('Unsorted transfer inventory', () => {
  it('reads the entire image gallery and excludes real memberships and video file aliases', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    const refs = Array.from({ length: 250 }, (_, i) => ({ ref: `image-${i}.png` }));
    query.mockResolvedValue({ rows: refs });
    setHistory([
      { id: 'filed', filename: 'shared.mp4' },
      { id: 'alias', filename: 'shared.mp4' },
      { id: 'unfiled', filename: 'free.webm' },
      { id: 'unfiled-alias', filename: 'free.webm' },
      { id: 'legacy-filed', filename: 'legacy.mp4' },
    ]);
    listCollections.mockResolvedValue([{ items: [
      { kind: 'image', ref: 'image-0.png' },
      { kind: 'video', ref: 'filed' },
      { kind: 'video', ref: 'legacy.mp4' },
    ] }]);

    const entries = await listUnsortedGalleryFiles();
    expect(entries).toEqual([
      ...refs.slice(1).map(({ ref }) => ({ kind: 'image', filename: ref })),
      { kind: 'video', filename: 'free.webm' },
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('SELECT ref');
    expect(listCollections).toHaveBeenCalledWith({ requireComplete: true });
  });

  it('does not treat inaccessible memberships as an empty collection set', async () => {
    setHistory([]);
    listCollections.mockRejectedValue(new Error('Unavailable'));
    await expect(listUnsortedGalleryFiles(async () => [{ filename: 'image.png' }]))
      .rejects.toThrow('Unavailable');
  });
});

describe('file-mode sorting, search, pagination and summary equivalence', () => {
  it('breaks equal-timestamp ties by keyFor localeCompare and treats malformed timestamps as 0', async () => {
    const images = [
      { filename: 'b.png', createdAt: '2026-01-05T00:00:00.000Z' },
      { filename: 'a.png', createdAt: '2026-01-05T00:00:00.000Z' },
      { filename: 'bad.png', createdAt: 'not-a-date' },
      { filename: 'empty.png', createdAt: '' },
      { filename: 'missing.png' },
      { filename: 'newest.png', createdAt: '2026-01-06T00:00:00.000Z' },
    ];
    const page = await listGalleryPage({ limit: 10 }, async () => images);
    expect(page.items.map(item => item.filename)).toEqual([
      'newest.png', 'a.png', 'b.png', 'bad.png', 'empty.png', 'missing.png',
    ]);
    expect(page.total).toBe(6);
  });

  it('paginates with offset and limit via bounded top-K selection and supports limit 1 and limit 0', async () => {
    const images = Array.from({ length: 20 }, (_, i) => ({
      filename: `img-${String(i).padStart(2, '0')}.png`,
      createdAt: new Date(Date.parse('2026-01-01T00:00:00.000Z') + ((i * 7) % 20) * 60_000).toISOString(),
    }));
    const disk = async () => images;
    const all = await listGalleryPage({ limit: 50, offset: 0 }, disk);
    const slice = await listGalleryPage({ limit: 4, offset: 5 }, disk);
    const top1 = await listGalleryPage({ limit: 1, offset: 0 }, disk);
    const empty = await listGalleryPage({ limit: 0, offset: 0 }, disk);

    expect(slice.total).toBe(20);
    expect(slice.items).toEqual(all.items.slice(5, 9));
    expect(top1.total).toBe(20);
    expect(top1.items).toEqual(all.items.slice(0, 1));
    expect(empty.total).toBe(20);
    expect(empty.items).toEqual([]);
  });

  it('preserves cover filtering semantics so total counts all visible rows while items excludes thumbnailless videos', async () => {
    const images = [{ filename: 'older.png', createdAt: '2026-01-01T00:00:00.000Z' }];
    const videos = [
      { id: 'v-no-thumb', filename: 'v1.mp4', createdAt: '2026-01-03T00:00:00.000Z' },
      { id: 'v-thumb', filename: 'v2.mp4', thumbnail: 'v2.jpg', createdAt: '2026-01-02T00:00:00.000Z' },
    ];
    const page = await listGalleryPage(
      { kind: 'all', media: true, cover: true, limit: 1, videoSnapshot: videos },
      async () => images,
    );
    expect(page.total).toBe(3);
    expect(page.items).toEqual([{ kind: 'video', data: videos[1] }]);
  });

  it('computes single-pass summary counts with rating, starred, hidden and multi-token search', async () => {
    const images = [
      { filename: 'a.png', prompt: 'cyberpunk fox neon portrait', createdAt: '2026-01-04T00:00:00.000Z', width: 1024, height: 768 },
      { filename: 'b.png', prompt: 'cyberpunk fox neon portrait', hidden: true, createdAt: '2026-01-03T00:00:00.000Z' },
      { filename: 'c.png', prompt: 'cyberpunk fox neon portrait', createdAt: '2026-01-02T00:00:00.000Z' },
    ];
    const videos = [
      { id: 'v1', filename: 'v1.mp4', prompt: 'cyberpunk fox neon portrait', createdAt: '2026-01-05T00:00:00.000Z' },
    ];
    listAnnotations.mockResolvedValue({
      'image:a.png': { own: { starred: true, rating: 'good' } },
      'image:b.png': { own: { starred: true, rating: 'good' } },
      'video:v1': { own: { starred: false, rating: 'bad' } },
    });
    const page = await listGalleryPage({
      q: 'CYBERPUNK fox NEON portrait',
      kind: 'image',
      media: true,
      summary: true,
      starred: true,
      rating: 'good',
      hidden: false,
      videoSnapshot: videos,
    }, async () => images);

    expect(page.items).toEqual([{ kind: 'image', data: images[0] }]);
    expect(page.total).toBe(1);
    expect(page.hiddenTotal).toBe(1);
    expect(page.counts).toEqual({ image: 2, video: 1, all: 3 });
  });

  it('matches derived search keywords and handles invalid before cutoffs', async () => {
    const images = [
      { filename: 'frame.png', extractedFromVideoId: 'vid-1', createdAt: '2026-01-02T00:00:00.000Z' },
      { filename: 'stitch.png', stitchedFrom: ['a', 'b'], createdAt: '2026-01-03T00:00:00.000Z' },
    ];
    const disk = async () => images;
    expect((await listGalleryPage({ q: 'extracted frame' }, disk)).items).toEqual([images[0]]);
    expect((await listGalleryPage({ q: 'stitched image' }, disk)).items).toEqual([images[1]]);
    expect((await listGalleryPage({ before: 'invalid-date' }, disk)).items).toEqual([]);
  });

  it('serializes full file-mode video rows in compact JSON once without calling pretty-printing videoSearchText', async () => {
    const video = { id: 'v', filename: 'v.mp4', prompt: 'neon fox portrait', createdAt: '2026-01-02T00:00:00.000Z' };
    setHistory([video]);
    searchText.mockImplementation(row => recordSearchText('video', row));
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const page = await listGalleryPage({
        q: '"id":"v" neon fox portrait',
        kind: 'video',
        media: true,
        compact: true,
        summary: true,
        limit: 10,
      }, async () => []);

      expect(page.total).toBe(1);
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({ kind: 'video', data: { id: 'v', compact: true } });
      expect(searchText).not.toHaveBeenCalled();
      expect(stringifySpy).toHaveBeenCalledTimes(1);
      expect(stringifySpy).toHaveBeenCalledWith(video);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});

describe('performance regression call counts', () => {
  it('invokes Date.parse at most N times when sorting N collection items or file-mode gallery rows', async () => {
    const N = 200;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const images = Array.from({ length: N }, (_, i) => ({
      filename: `img-${String(i).padStart(3, '0')}.png`,
      createdAt: new Date(base + ((i * 37) % N) * 60_000).toISOString(),
    }));
    const collection = {
      id: 'col-perf',
      items: images.map(img => ({ kind: 'image', ref: img.filename, addedAt: img.createdAt })),
    };

    const parseSpy = vi.spyOn(Date, 'parse');
    try {
      await listGalleryPage({ collectionId: 'col-perf', collectionSnapshot: [collection], limit: 20 }, async () => images);
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(N);

      parseSpy.mockClear();
      await listGalleryPage({ limit: 20, offset: 10 }, async () => images);
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(N);

      parseSpy.mockClear();
      await listGalleryPage({ limit: 20, before: '2026-02-01T00:00:00.000Z' }, async () => images);
      // At most 1 parse for `before` + 1 parse per candidate row.
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(N + 1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('invokes Date.parse at most N times in DB-mode collectionSummaryRows', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    vi.stubEnv('MEMORY_BACKEND', 'db');
    const N = 150;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const items = Array.from({ length: N }, (_, i) => ({
      kind: 'image',
      ref: `img-${i}.png`,
      addedAt: new Date(base + ((i * 29) % N) * 60_000).toISOString(),
    }));
    setHistory([]);
    listCollections.mockResolvedValue([{ id: 'col-db', items }]);
    query.mockResolvedValue({ rows: [] });
    resolveMediaLocations.mockResolvedValue([]);

    const parseSpy = vi.spyOn(Date, 'parse');
    try {
      await listGalleryCollectionSummaries();
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(N);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('invokes JSON.stringify at most once per surviving candidate row during 4-token file search with summary', async () => {
    const images = Array.from({ length: 100 }, (_, i) => ({
      filename: `img-${i}.png`,
      universeId: i < 20 ? 'u-match' : 'u-other',
      prompt: 'cyberpunk fox neon cinematic',
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const page = await listGalleryPage({
        q: 'cyberpunk fox neon cinematic',
        universeId: 'u-match',
        kind: 'all',
        media: true,
        summary: true,
        limit: 10,
        videoSnapshot: [],
      }, async () => images);

      expect(page.total).toBe(20);
      expect(page.counts).toEqual({ image: 20, video: 0, all: 20 });
      // Cheap universeId filter eliminates 80 rows before JSON.stringify;
      // the 20 surviving rows are serialized at most once despite 4 tokens and summary=true.
      expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(20);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});
