/**
 * Postgres-backed round-trip for the media asset index.
 *
 * Like projectsDB.db.test.js, this needs a live PostgreSQL with the schema applied.
 * If no DB is reachable (CI, fresh checkout), it SKIPS cleanly rather than
 * failing red. When a DB IS reachable it exercises upsert/list/remove and the
 * full reconcile (upsert-everything + prune-stale), using INJECTED disk readers
 * so it never touches the real media-gen stack, and cleaning its rows up after.
 */

import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { checkHealth, ensureSchema, query, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const gallery = vi.hoisted(() => ({ root: null }));
vi.mock('../../lib/fileUtils.js', async importOriginal => {
  const actual = await importOriginal();
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  gallery.root = await mkdtemp(join(tmpdir(), 'portos-index-restore-'));
  return { ...actual, PATHS: { ...actual.PATHS, images: join(gallery.root, 'images'), data: gallery.root } };
});
afterAll(async () => { if (gallery.root) await rm(gallery.root, { recursive: true, force: true }); });

vi.mock('../../lib/db.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, query: vi.fn(actual.query) };
});

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const probe = await query(
      `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'media_assets') AS ok`,
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'media_assets table not present';
  }
}

const runDb = requireDbOrSkip('services/mediaAssetIndex/db.test', dbReady, skipReason);

// Test rows use a recognizable prefix so cleanup can target them without
// touching any real indexed assets that happen to share the dev DB.
const PFX = 'test-mai-';

describe.skipIf(!runDb)('media asset index DB round-trip', () => {
  let db;
  // reconcile is a GLOBAL sweep (it prunes every row not on disk), so it would
  // wipe any real index rows on a shared dev DB. Snapshot the table up front and
  // restore it after, leaving the developer's index exactly as we found it.
  let snapshot = [];
  beforeAll(async () => {
    db = await import('./db.js');
    const res = await query(`SELECT media_key, kind, ref, data, created_at FROM media_assets`);
    snapshot = res.rows;
  });

  afterAll(async () => {
    await query(`DELETE FROM media_assets WHERE ref LIKE $1`, [`${PFX}%`]).catch(() => {});
    // Restore any pre-existing rows the global reconcile prune removed.
    for (const r of snapshot) {
      await query(
        `INSERT INTO media_assets (media_key, kind, ref, data, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT (media_key) DO NOTHING`,
        [r.media_key, r.kind, r.ref, JSON.stringify(r.data), r.created_at],
      ).catch(() => {});
    }
    await close();
  });

  it('reads full image prompts only for the requested refs and distinguishes absent rows', async () => {
    const withPrompt = `${PFX}prompt.png`;
    const withoutPrompt = `${PFX}no-prompt.png`;
    const absent = `${PFX}absent.png`;
    const prompt = 'a lighthouse in the fog '.repeat(100);
    const createdAt = '2026-01-01T00:00:00.000Z';
    for (const [ref, data] of [[withPrompt, { prompt }], [withoutPrompt, { prompt: { invalid: true } }]]) {
      await db.upsertAsset({ mediaKey: `image:${ref}`, kind: 'image', ref, data, createdAt });
    }
    await db.upsertAsset({ mediaKey: `video:${absent}`, kind: 'video', ref: absent, data: { prompt }, createdAt });
    expect(await db.listImagePrompts([withPrompt, withoutPrompt, absent])).toEqual(new Map([
      [withPrompt, prompt], [withoutPrompt, null],
    ]));
    expect(await db.listAssetPrompts([`image:${withPrompt}`, `image:${withoutPrompt}`, `video:${absent}`, 'image:never.png'], 12)).toEqual(new Map([
      [`image:${withPrompt}`, { prompt: 'a lighthouse', createdAt }],
      [`image:${withoutPrompt}`, { prompt: null, createdAt }],
      [`video:${absent}`, { prompt: 'a lighthouse', createdAt }],
    ]));
  });

  it('reads the recorded model of each asset made since a date', async () => {
    const rows = [['a', { modelId: 'm-1', model: 'other' }, '2026-02-01'], ['b', { modelId: '', model: 'm-2' }, '2026-02-01'], ['c', {}, '2026-02-01'], ['old', { model: 'm-1' }, '2026-01-01']];
    const keys = rows.map(([name]) => `video:${PFX}${name}`);
    for (const [name, data, day] of rows) await db.upsertAsset({ mediaKey: `video:${PFX}${name}`, kind: 'video', ref: `${PFX}${name}`, data, createdAt: `${day}T00:00:00.000Z` });
    expect(await db.listAssetModels(keys, '2026-01-15T00:00:00.000Z')).toEqual(new Map([[keys[0], 'm-1'], [keys[1], 'm-2'], [keys[2], null]]));
  });

  it('upserts, lists, and removes an asset (lossless data)', async () => {
    const data = { filename: `${PFX}a.png`, prompt: 'p', createdAt: '2026-01-01T00:00:00.000Z' };
    await db.upsertAsset({ mediaKey: `image:${PFX}a.png`, kind: 'image', ref: `${PFX}a.png`, data, createdAt: data.createdAt });

    const imgs = await db.listAssets({ kind: 'image' });
    const found = imgs.find((x) => x.filename === `${PFX}a.png`);
    expect(found).toEqual(data);

    await db.removeAsset(`image:${PFX}a.png`);
    const after = await db.listAssets({ kind: 'image' });
    expect(after.some((x) => x.filename === `${PFX}a.png`)).toBe(false);
  });

  it('persists provenance_refs on insert and update, and ensureSchema backfills NULL image rows', async () => {
    const { imageToRow } = await import('./logic.js');
    const filename = `${PFX}prov.png`;
    const item = { filename, createdAt: '2026-01-01T00:00:00.000Z', cleanedFrom: `${PFX}src.png`, requestedInputImages: [{ filename: `${PFX}req.png` }] };
    await db.upsertAsset(imageToRow(item));
    const read = async () => (await query(`SELECT provenance_refs FROM media_assets WHERE ref = $1`, [filename])).rows[0].provenance_refs;
    expect((await read()).sort()).toEqual([`${PFX}req.png`, `${PFX}src.png`]);

    await db.upsertAsset(imageToRow({ ...item, cleanedFrom: undefined, upscaledFrom: `${PFX}up.png` }));
    expect((await read()).sort()).toEqual([`${PFX}req.png`, `${PFX}up.png`]);

    // Simulate a pre-upgrade row: column present but NULL, then re-run the DDL.
    await query(`ALTER TABLE media_assets ALTER COLUMN provenance_refs DROP NOT NULL`);
    await query(`UPDATE media_assets SET provenance_refs = NULL WHERE ref = $1`, [filename]);
    await ensureSchema({ force: true });
    expect((await read()).sort()).toEqual([`${PFX}req.png`, `${PFX}up.png`]);
    const nullable = await query(`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'media_assets' AND column_name = 'provenance_refs'`);
    expect(nullable.rows[0].is_nullable).toBe('NO');
  });

  it('ensureSchema adds the gallery read columns to a populated pre-upgrade table, once, with no reconcile', async () => {
    const { imageToRow, videoToRow } = await import('./logic.js');
    const columns = ['search_text', 'is_hidden', 'universe_id', 'universe_name', 'entry_category', 'entry_kind'];
    const present = async () => (await query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'media_assets' AND column_name = ANY($1)`, [columns],
    )).rows.map(row => row.column_name).sort();
    await query(`ALTER TABLE media_assets ${columns.map(column => `DROP COLUMN IF EXISTS ${column}`).join(', ')}`);
    expect(await present()).toEqual([]);
    // The writers name their columns, so they work unchanged on the pre-upgrade shape.
    await db.upsertAsset(imageToRow({ filename: `${PFX}cols.png`, createdAt: '2026-01-01T00:00:00.000Z', prompt: 'Red FOX', hidden: true,
      universeId: 'example-u', universeName: 'Example', entryCategory: 'places', entryKind: 7, width: 64, height: 32, upscaledFrom: 'source.png' }));
    await db.upsertAsset(videoToRow({ id: `${PFX}cols-video`, createdAt: '2026-01-02T00:00:00.000Z', stitchedFrom: ['a'] }));

    await ensureSchema({ force: true });
    expect(await present()).toEqual([...columns].sort());
    const unset = await query('SELECT COUNT(*)::int AS n FROM media_assets WHERE search_text IS NULL OR is_hidden IS NULL');
    expect(unset.rows[0].n).toBe(0);
    const read = async ref => (await query(
      `SELECT search_text, is_hidden, universe_id, universe_name, entry_category, entry_kind FROM media_assets WHERE ref = $1`, [ref])).rows[0];
    const image = await read(`${PFX}cols.png`);
    expect(image.search_text).toContain('"prompt": "red fox"');
    expect(image.search_text.endsWith(' image 64x32 upscaled 2x')).toBe(true);
    // Facets mirror strings only, as the facet reader always did.
    expect(image).toMatchObject({ is_hidden: true, universe_id: 'example-u', universe_name: 'Example', entry_category: 'places', entry_kind: null });
    const video = await read(`${PFX}cols-video`);
    expect(video.search_text.endsWith(' video stitched')).toBe(true);
    expect(video.is_hidden).toBe(false);

    // A second pass skips every column: the table is not rewritten again.
    const storage = async () => (await query(`SELECT pg_relation_filenode('media_assets') AS node`)).rows[0].node;
    const before = await storage();
    await ensureSchema({ force: true });
    expect(await storage()).toBe(before);

    // PostgreSQL keeps the columns current on later writes, including the skip-unchanged sweep.
    await db.upsertAsset(imageToRow({ filename: `${PFX}cols.png`, createdAt: '2026-01-01T00:00:00.000Z', prompt: 'blue heron', entryKind: 'canon' }));
    expect(await read(`${PFX}cols.png`)).toMatchObject({ is_hidden: false, universe_id: null, entry_kind: 'canon' });
    expect((await read(`${PFX}cols.png`)).search_text).not.toContain('fox');
    await db.removeAsset(`image:${PFX}cols.png`);
    await db.removeAsset(`video:${PFX}cols-video`);
  });

  it('countAssets matches listAssets().length without materializing rows', async () => {
    // countAssets is the cheap COUNT(*) the character skill registry reads on every
    // GET /api/character. Pin it against listAssets so the two can never disagree.
    const keys = [`image:${PFX}c1.png`, `image:${PFX}c2.png`, `video:${PFX}c3.mp4`];
    const before = await db.countAssets({ kind: 'image' });
    expect(before).toBe((await db.listAssets({ kind: 'image' })).length);

    await db.upsertAsset({ mediaKey: keys[0], kind: 'image', ref: `${PFX}c1.png`, data: { filename: `${PFX}c1.png` }, createdAt: '2026-01-01T00:00:00.000Z' });
    await db.upsertAsset({ mediaKey: keys[1], kind: 'image', ref: `${PFX}c2.png`, data: { filename: `${PFX}c2.png` }, createdAt: '2026-01-02T00:00:00.000Z' });
    await db.upsertAsset({ mediaKey: keys[2], kind: 'video', ref: `${PFX}c3.mp4`, data: { filename: `${PFX}c3.mp4` }, createdAt: '2026-01-03T00:00:00.000Z' });

    // The `kind` filter must actually filter — the video must not land in the image tally.
    expect(await db.countAssets({ kind: 'image' })).toBe(before + 2);
    expect(await db.countAssets({ kind: 'image' })).toBe((await db.listAssets({ kind: 'image' })).length);
    // Unfiltered counts every kind, and is what the Auteur skill reads.
    expect(await db.countAssets()).toBe((await db.listAssets()).length);

    for (const key of keys) await db.removeAsset(key);
    expect(await db.countAssets({ kind: 'image' })).toBe(before);
  });

  it('pages mixed authoritative videos and indexed images with search and scopes before LIMIT', async () => {
    const image = { filename: `${PFX}paged.png`, prompt: 'fox', universeId: 'example-u', entryCategory: 'places', entryKind: 'canon', width: 1024, height: 768, createdAt: '2026-01-03T00:00:00Z' };
    await db.upsertAsset({ mediaKey: `image:${image.filename}`, kind: 'image', ref: image.filename, data: image, createdAt: image.createdAt });
    const video = { id: `${PFX}paged-video`, filename: 'clip.mp4', prompt: 'fox', upscaledFrom: 'source', createdAt: '2026-01-02T00:00:00Z' };
    // Stale derived video is deliberately ignored in favor of the live snapshot.
    await db.upsertAsset({ mediaKey: `video:${video.id}`, kind: 'video', ref: video.id, data: { ...video, prompt: 'outdated' }, createdAt: video.createdAt });
    const options = { videos: [video], mediaKeys: [`image:${image.filename}`, `video:${video.id}`], q: 'fox' };
    expect(await db.listAssets({ ...options, typed: true, limit: 1, offset: 1 })).toEqual([{ kind: 'video', data: video }]);
    expect(await db.countAssets(options)).toBe(2);
    expect(await db.listAssets({ ...options, limit: 1, offset: 5 })).toEqual([]);
    expect(await db.countAssets({ ...options, excludeKeys: [`image:${image.filename}`] })).toBe(1);
    expect(await db.listAssets({ ...options, kind: 'image', universeId: 'example-u', entryCategory: 'places', entryKind: 'canon', q: '1024x768 image', limit: 1 })).toEqual([image]);
    expect(await db.listAssets({ ...options, q: 'upscaled 2x', limit: 1 })).toEqual([video]);
    expect(await db.listAssets({ ...options, filename: 'clip.mp4', limit: 1 })).toEqual([video]);
    expect(await db.listAssets({ ...options, orderedKeys: [`video:${video.id}`, `image:${image.filename}`], typed: true, limit: 1 })).toEqual([{ kind: 'video', data: video }]);
    await db.removeAsset(`image:${image.filename}`);
    await db.removeAsset(`video:${video.id}`);
  });

  it('matches legacy mixed summary semantics and expands the snapshot once, including empty pages', async () => {
    const images = [
      { filename: `${PFX}summary-a.png`, prompt: '100% fox', createdAt: '2026-01-03', universeId: 'example-u',
        entryCategory: 'places', entryKind: 'canon', cleanedFrom: 'example.png' },
      { filename: `${PFX}summary-b.png`, prompt: '100% fox', createdAt: '2026-01-02', hidden: true, cleanedFrom: 'example.png' },
    ];
    const videos = [
      { id: `${PFX}summary-v`, filename: 'example.mp4', prompt: '100% fox', createdAt: '2026-01-01',
        thumbnail: 'example.jpg', cleanedFrom: 'example.png' },
      { id: `${PFX}summary-hidden`, prompt: 'fox', createdAt: 'invalid', thumbnail: '', hidden: true },
    ];
    for (const image of images) await db.upsertAsset({ mediaKey: `image:${image.filename}`,
      kind: 'image', ref: image.filename, data: image, createdAt: image.createdAt });
    const keys = [...images.map(image => `image:${image.filename}`), ...videos.map(video => `video:${video.id}`)];
    const cases = [
      {}, { offset: 1 }, { offset: 99 }, { hidden: false }, { hidden: true },
      { kind: 'video', hidden: false, q: '100% fox' },
      { mediaKeys: [keys[2]], countMediaKeys: keys, kind: 'video' }, // starred within collection
      { mediaKeys: [], countMediaKeys: keys }, // no favorites; chips still populated
      { excludeKeys: [keys[0], keys[2]] }, // unsorted
      { orderedKeys: [...keys].reverse() },
      { cover: true }, { universeId: 'example-u' }, { filename: images[0].filename },
      { filename: videos[0].filename, cleanedFrom: 'example.png', compact: true },
      { cleanedFrom: 'example.png', cover: true, compact: true, limit: 3 },
      { entryCategory: 'places', entryKind: 'canon', compact: true },
      { orderedKeys: [...keys].reverse(), cover: true, offset: 1, limit: 3, compact: true },
      { videos: [], mediaKeys: [], countMediaKeys: [] }, // entirely empty
      { videos: [] }, // images only
      { mediaKeys: keys.slice(2), countMediaKeys: keys.slice(2) }, // videos only
    ];
    for (const options of cases) {
      const input = { videos, limit: 1, offset: 0, mediaKeys: keys, countMediaKeys: keys, ...options };
      const { limit, offset, orderedKeys, cover, countMediaKeys, ...filters } = input;
      const items = await db.listAssets({ ...filters, limit, offset, orderedKeys, cover, typed: true });
      const total = await db.countAssets(filters);
      const hiddenTotal = await db.countAssets({ ...filters, hidden: true });
      const image = await db.countAssets({ ...filters, kind: 'image', mediaKeys: countMediaKeys });
      const video = await db.countAssets({ ...filters, kind: 'video', mediaKeys: countMediaKeys });
      query.mockClear();
      expect(await db.listMixedGalleryPage(input)).toEqual({ items, total, hiddenTotal,
        counts: { image, video, all: image + video } });
      expect(query).toHaveBeenCalledTimes(1);
    }
    // Actual PostgreSQL plan: even with every summary field, the JSONB function
    // executes once. Synthetic records keep this deterministic, with no timing gate.
    const syntheticVideos = Array.from({ length: 200 }, (_, i) => ({
      id: `${PFX}synthetic-${i}`, createdAt: '2026-01-01',
    }));
    query.mockClear();
    const page = await db.listMixedGalleryPage({
      videos: syntheticVideos, mediaKeys: keys.slice(0, 2), countMediaKeys: keys.slice(0, 2), compact: true, limit: 1, offset: 1,
    });
    expect(page.total).toBe(2);
    expect(page.items).toEqual([{ kind: 'image', data: expect.objectContaining({ filename: images[1].filename, compact: true }) }]);
    const [sql, params] = query.mock.calls[0];
    const explained = await query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    const nodes = [];
    const visit = node => { nodes.push(node); (node.Plans || []).forEach(visit); };
    visit(explained.rows[0]['QUERY PLAN'][0].Plan);
    const expansions = nodes.filter(node => node['Function Name'] === 'jsonb_array_elements');
    expect(expansions).toHaveLength(1);
    expect(expansions[0]['Actual Loops']).toBe(1);
    expect(expansions[0]['Actual Rows']).toBe(200);
    // Both matching images contribute to the totals, but only the selected
    // page image reaches the JSONB compaction function.
    const compactions = nodes.filter(node => node['Function Name'] === 'jsonb_each');
    expect(compactions).toHaveLength(1);
    expect(compactions[0]['Actual Loops']).toBe(1);
    for (const image of images) await db.removeAsset(`image:${image.filename}`);
  });

  it('upsert refreshes data + created_at on conflict', async () => {
    const key = `image:${PFX}b.png`;
    await db.upsertAsset({ mediaKey: key, kind: 'image', ref: `${PFX}b.png`, data: { filename: `${PFX}b.png`, v: 1 }, createdAt: '2026-01-01T00:00:00.000Z' });
    await db.upsertAsset({ mediaKey: key, kind: 'image', ref: `${PFX}b.png`, data: { filename: `${PFX}b.png`, v: 2 }, createdAt: '2026-02-02T00:00:00.000Z' });
    const imgs = await db.listAssets({ kind: 'image' });
    const found = imgs.find((x) => x.filename === `${PFX}b.png`);
    expect(found.v).toBe(2);
    await db.removeAsset(key);
  });

  it('a delete-hook removal drops the count immediately, with no reconcile (#2738)', async () => {
    // The acceptance criterion for the delete hooks, end-to-end against a real
    // table: index an asset exactly as the completed-hook does (imageToRow /
    // videoToRow), then remove it by the key the DELETE path derives
    // (imageMediaKey / videoMediaKey). If those two derivations ever diverge the
    // DELETE misses and the count stays high — which is the bug #2738 fixed.
    const { imageToRow, videoToRow, imageMediaKey, videoMediaKey } = await import('./logic.js');
    const before = await db.countAssets();

    await db.upsertAsset(imageToRow({ filename: `${PFX}del.png`, createdAt: '2026-01-01T00:00:00.000Z' }));
    await db.upsertAsset(videoToRow({ id: `${PFX}delvid`, filename: `${PFX}delvid.mp4`, createdAt: '2026-01-02T00:00:00.000Z' }));
    expect(await db.countAssets()).toBe(before + 2);

    await db.removeAsset(imageMediaKey(`${PFX}del.png`));
    expect(await db.countAssets()).toBe(before + 1);
    // Keyed by job id, not filename — deleting by the filename must NOT be what works.
    await db.removeAsset(videoMediaKey(`${PFX}delvid`));
    expect(await db.countAssets()).toBe(before);
  });

  it('reconcile upserts on-disk assets and prunes stale rows (injected readers)', async () => {
    // Pre-seed a stale row that won't be in the injected "disk" set.
    await db.upsertAsset({ mediaKey: `image:${PFX}stale.png`, kind: 'image', ref: `${PFX}stale.png`, data: { filename: `${PFX}stale.png` }, createdAt: '2026-01-01T00:00:00.000Z' });

    await query(`UPDATE media_assets SET indexed_at = NOW() - INTERVAL '1 minute' WHERE ref LIKE $1`, [`${PFX}stale%`]); // seed must predate reconcile's start
    const listGallery = async () => [
      { filename: `${PFX}live1.png`, prompt: 'one', createdAt: '2026-03-01T00:00:00.000Z' },
      { filename: `${PFX}live2.png`, prompt: 'two', createdAt: '2026-03-02T00:00:00.000Z' },
      { filename: `${PFX}undated.png` },
    ];
    const loadHistory = async () => [
      { id: `${PFX}vid1`, filename: `${PFX}vid1.mp4`, createdAt: '2026-03-03T00:00:00.000Z' },
    ];

    const res = await db.reconcileMediaAssets({ listGallery, loadHistory });
    expect(res.indexed).toBe(4);
    // Nothing is known about when it was made, so it is listed as the oldest, not as new.
    expect((await db.listAssets({ kind: 'image', before: '2026-03-02T00:00:00.000Z' })).map((x) => x.filename))
      .toEqual([`${PFX}live1.png`, `${PFX}undated.png`]);

    const imgs = await db.listAssets({ kind: 'image' });
    const refs = imgs.map((x) => x.filename);
    expect(refs).toContain(`${PFX}live1.png`);
    expect(refs).toContain(`${PFX}live2.png`);
    // The stale row whose backing file isn't in the disk set is pruned.
    expect(refs).not.toContain(`${PFX}stale.png`);

    const vids = await db.listAssets({ kind: 'video' });
    expect(vids.some((x) => x.id === `${PFX}vid1`)).toBe(true);
  });

  it('rejects corrupt or non-file gallery sources instead of silently replacing restored metadata', async () => {
    // Invoke the real restore reader, not an injected permissive gallery list.
    await db.reconcileMediaAssets({ rebuild: true });
    const dir = join(gallery.root, 'images');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'example.PNG'), 'pixels');
    await writeFile(join(dir, 'example.PNG.metadata.json'), JSON.stringify({ prompt: 'retained metadata' }));
    await db.reconcileMediaAssets({ rebuild: true });
    expect(await db.listAssets()).toEqual([expect.objectContaining({ filename: 'example.PNG', prompt: 'retained metadata' })]);
    const before = await db.listAssets();
    await writeFile(join(dir, 'example.metadata.json'), '{broken');
    await expect(db.reconcileMediaAssets({ rebuild: true })).rejects.toThrow('authoritative files');
    expect(await db.listAssets()).toEqual(before);
    await rm(join(dir, 'example.metadata.json'));
    await mkdir(join(dir, 'not-an-image.png'));
    await expect(db.reconcileMediaAssets({ rebuild: true })).rejects.toThrow('authoritative files');
    expect(await db.listAssets()).toEqual(before);
    await rm(dir, { recursive: true });
  });

  it('drains an earlier source read before a restore rebuild can replace its mirror', async () => {
    let start, finish;
    const entered = new Promise(resolve => { start = resolve; });
    const proceed = new Promise(resolve => { finish = resolve; });
    const stale = db.reconcileMediaAssets({ listGallery: async () => {
      start(); await proceed; return [{ filename: 'old.png' }];
    }, loadHistory: async () => [] });
    await entered;
    const restored = db.reconcileMediaAssets({ rebuild: true,
      listGallery: async () => [{ filename: 'restored.png' }], loadHistory: async () => [] });
    finish();
    await Promise.all([stale, restored]);
    expect(await db.listAssets()).toEqual([expect.objectContaining({ filename: 'restored.png' })]);
  });

  it('rebuilds a restored mirror solely from authoritative files, including future-dated stale rows', async () => {
    await db.upsertAsset({ mediaKey: `video:${PFX}restored`, kind: 'video', ref: `${PFX}restored`,
      data: { id: `${PFX}restored`, thumbnail: 'missing.jpg' }, createdAt: '2026-01-01T00:00:00.000Z' });
    await query(`UPDATE media_assets SET indexed_at = NOW() + INTERVAL '1 day' WHERE ref = $1`, [`${PFX}restored`]);
    await db.reconcileMediaAssets({ rebuild: true, listGallery: async () => [],
      loadHistory: async () => [{ id: `${PFX}current`, filename: 'current.mp4', thumbnail: 'current.jpg' }] });
    expect(await db.listAssets()).toEqual([expect.objectContaining({ id: `${PFX}current`, thumbnail: 'current.jpg' })]);
  });

  it('preserves the prior mirror on failed source reads or a failed transactional rebuild', async () => {
    await db.reconcileMediaAssets({ rebuild: true, listGallery: async () => [], loadHistory: async () => [] });
    await db.upsertAsset({ mediaKey: `image:${PFX}keep.png`, kind: 'image', ref: `${PFX}keep.png`,
      data: { filename: `${PFX}keep.png` }, createdAt: '2026-01-01T00:00:00.000Z' });
    await expect(db.reconcileMediaAssets({ rebuild: true,
      listGallery: async () => { throw new Error('unreadable'); }, loadHistory: async () => [],
    })).rejects.toThrow('authoritative files');
    // Serialization fails AFTER the DELETE; the transaction must restore it.
    await expect(db.reconcileMediaAssets({ rebuild: true,
      listGallery: async () => [{ filename: 'broken.png', prompt: 1n }], loadHistory: async () => [],
    })).rejects.toThrow();
    expect(await db.listAssets()).toEqual([{ filename: `${PFX}keep.png` }]);
  });

  it('reconcile leaves unchanged rows alone, writes changed ones and prunes neither', async () => {
    const names = [`${PFX}same.png`, `${PFX}edited.png`];
    const gallery = (prompt) => async () => names.map((filename, index) => ({
      filename, prompt: index ? prompt : 'same', createdAt: '2026-06-01T00:00:00.000Z',
    }));
    const rowVersions = async () => Object.fromEntries((await query(
      'SELECT ref, xmin::text AS version FROM media_assets WHERE ref = ANY($1)', [names],
    )).rows.map(row => [row.ref, row.version]));
    await db.reconcileMediaAssets({ listGallery: gallery('before'), loadHistory: async () => [] });
    const first = await rowVersions();
    await db.reconcileMediaAssets({ listGallery: gallery('after'), loadHistory: async () => [] });
    const second = await rowVersions();
    expect(second[names[0]]).toBe(first[names[0]]);
    expect(second[names[1]]).not.toBe(first[names[1]]);
    expect((await db.listAssets({ kind: 'image' })).find(row => row.filename === names[1]).prompt).toBe('after');
  });

  it('does not prune a row indexed after reconcile started (concurrent generation)', async () => {
    await new Promise((r) => setTimeout(r, 10));
    const listGallery = async () => {
      // A generation finishing mid-read: indexed, but absent from this snapshot.
      await db.upsertAsset({ mediaKey: `image:${PFX}racing.png`, kind: 'image', ref: `${PFX}racing.png`, data: { filename: `${PFX}racing.png` }, createdAt: '2026-05-01T00:00:00.000Z' });
      return [];
    };
    await db.reconcileMediaAssets({ listGallery, loadHistory: async () => [] });
    const imgs = await db.listAssets({ kind: 'image' });
    expect(imgs.map((x) => x.filename)).toContain(`${PFX}racing.png`);
  });

  it('survives duplicate refs on disk (multi-row upsert must not self-conflict)', async () => {
    // Catches the multi-row upsert self-conflicting on a repeated media_key —
    // a Postgres-level constraint no unit test can pin. See the dedupe comment
    // in db.js for why disk can hand us the same ref twice.
    const listGallery = async () => [
      { filename: `${PFX}dup.png`, prompt: 'first', createdAt: '2026-04-01T00:00:00.000Z' },
      { filename: `${PFX}dup.png`, prompt: 'second', createdAt: '2026-04-02T00:00:00.000Z' },
    ];
    const loadHistory = async () => [
      { id: `${PFX}dupvid`, filename: `${PFX}dupvid.mp4`, createdAt: '2026-04-03T00:00:00.000Z' },
      { id: `${PFX}dupvid`, filename: `${PFX}dupvid.mp4`, createdAt: '2026-04-04T00:00:00.000Z' },
    ];

    const res = await db.reconcileMediaAssets({ listGallery, loadHistory });
    // `indexed` counts rows written, so the collapsed pair counts once each.
    expect(res.indexed).toBe(2);

    // Last occurrence wins — the same row a sequential upsert loop would leave.
    const imgs = await db.listAssets({ kind: 'image' });
    const dup = imgs.filter((x) => x.filename === `${PFX}dup.png`);
    expect(dup).toHaveLength(1);
    expect(dup[0].prompt).toBe('second');

    const vids = await db.listAssets({ kind: 'video' });
    expect(vids.filter((x) => x.id === `${PFX}dupvid`)).toHaveLength(1);
  });

  it('does NOT prune a kind whose disk read failed — skips, keeps live rows', async () => {
    // Seed an image row that a healthy reconcile would normally prune (its file
    // is not in the "disk" set), and a video row that the healthy video read
    // SHOULD prune.
    await db.upsertAsset({ mediaKey: `image:${PFX}keep.png`, kind: 'image', ref: `${PFX}keep.png`, data: { filename: `${PFX}keep.png` }, createdAt: '2026-01-01T00:00:00.000Z' });
    await db.upsertAsset({ mediaKey: `video:${PFX}vidstale`, kind: 'video', ref: `${PFX}vidstale`, data: { id: `${PFX}vidstale` }, createdAt: '2026-01-01T00:00:00.000Z' });

    await query(`UPDATE media_assets SET indexed_at = NOW() - INTERVAL '1 minute' WHERE ref LIKE $1`, [`${PFX}%`]);

    // Image reader THROWS (simulated transient I/O fault); video reader is fine.
    const listGallery = async () => { throw new Error('EIO: simulated disk fault'); };
    const loadHistory = async () => []; // videos read fine, empty
    const res = await db.reconcileMediaAssets({ listGallery, loadHistory });
    expect(res.skippedPrune).toContain('images');
    expect(res.skippedPrune).not.toContain('videos');

    // The image row survives (its kind's read failed → prune skipped)...
    const imgs = await db.listAssets({ kind: 'image' });
    expect(imgs.some((x) => x.filename === `${PFX}keep.png`)).toBe(true);
    // ...while the video kind, which read cleanly-empty, IS pruned.
    const vids = await db.listAssets({ kind: 'video' });
    expect(vids.some((x) => x.id === `${PFX}vidstale`)).toBe(false);

    await db.removeAsset(`image:${PFX}keep.png`);
  });
});
