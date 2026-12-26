import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listPickableImages, pickGuideMedia } from '../lib/catalog/catalogMediaLibrary.js';
import { mapCandidates, staleMaps, viewImages } from '../lib/catalog/catalogSurfaceMaps.js';
import { canonicalTagKey, tagIdForKey } from '../lib/catalog/catalogTypes.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { sha256File } from '../lib/fileCore.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockTestIdentity } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('portos-alba-') }));
vi.mock('../services/instanceIdentity.js', () => mockTestIdentity());

const { PATHS } = await import('../lib/paths.js');
const { checkHealth, ensureSchema, close, query } = await import('../lib/db.js');
const { createIngredient, deleteIngredient, getIngredient, listIngredientRevisions, updateIngredient } = await import('../services/catalogDB/ingredients.js');
const { detachMedia, listMediaForIngredient } = await import('../services/catalogDB/media.js');
const { upsertIngredientFromPeer, upsertMediaFromPeer } = await import('../services/catalogDB/sync.js');
const { recordMediaTombstone } = await import('../services/mediaTombstones.js');
const { checkSurfaceMap } = await import('../services/imageGen/depthMap.js');
const { avatarPortrait } = await import('../services/voice/avatarInstall.js');
const { ALBA_ID, seedCatalogAlba } = await import('./seedCatalogAlba.js');

const health = await checkHealth();
if (health.connected) await ensureSchema();
const runDb = requireDbOrSkip('scripts/seedCatalogAlba.db.test', health.connected, health.error);
const clean = () => query('DELETE FROM catalog_ingredients WHERE id = $1', [ALBA_ID]);
const pathOf = (row) => join(PATHS.images, row.mediaKey);

afterAll(async () => {
  if (runDb) {
    await clean();
    await query('DELETE FROM catalog_tags WHERE id = $1', [tagIdForKey(canonicalTagKey('PortOS sample'))]);
  }
  await close();
  cleanupTempDataRoots();
});

describe.skipIf(!runDb)('Alba catalog sample', () => {
  beforeEach(async () => {
    await clean();
    await rm(PATHS.images, { recursive: true, force: true });
    await rm(join(PATHS.data, 'media-tombstones.json'), { force: true });
  });

  it('publishes one ordinary cast member with a distinct portrait, sheet and two checked maps across concurrent starts', async () => {
    const own = await createIngredient({ type: 'character', name: 'Alba' });
    try {
      await Promise.all([seedCatalogAlba(), seedCatalogAlba()]);
      expect(await getIngredient(own.id)).toEqual(own);
    } finally {
      await deleteIngredient(own.id, { hard: true });
    }

    const alba = await getIngredient(ALBA_ID);
    expect(alba).toMatchObject({ type: 'character', name: 'Alba', payload: { physicalDescription: expect.stringContaining('headphones') } });
    expect((await listIngredientRevisions(ALBA_ID)).items).toMatchObject([{ source: 'sync', actor: 'PortOS sample' }]);
    const media = await listMediaForIngredient(ALBA_ID);
    expect(media).toHaveLength(4);
    expect(media.every(m => m.updatedAt === alba.updatedAt)).toBe(true);
    expect((await readdir(PATHS.images)).sort()).toEqual(media.map(m => m.mediaKey).sort());
    const { front, sheet } = viewImages(media);
    expect(front.kind).toBe('portrait');
    expect(pickGuideMedia(media)).toEqual([front]);
    expect(listPickableImages(media).map(m => m.mediaKey).sort()).toEqual([front.mediaKey, sheet.mediaKey].sort());
    // Replacing the source portrait requires regenerating its maps and versioning the keys.
    expect(await sha256File(avatarPortrait)).toBe('bafa14df91910bef8ba584de3696af4a201ce8cdea3594271aa23c767a22d141');
    expect((await readFile(pathOf(front))).equals(await readFile(avatarPortrait))).toBe(true);
    expect(sheet).toMatchObject({ kind: 'reference', role: 'sheet:photographic', library: { derivedFrom: { kind: 'portrait', mediaKey: front.mediaKey } } });
    expect(await sharp(pathOf(sheet)).metadata()).toMatchObject({ width: 1536, height: 1024 });
    expect(staleMaps(media)).toEqual([]);
    for (const type of ['depth', 'normals']) {
      const candidates = mapCandidates(media, front.mediaKey, type);
      expect(candidates).toHaveLength(1);
      const map = candidates[0];
      const checked = await checkSurfaceMap({ type, imagePath: pathOf(front), mapPath: pathOf(map) });
      expect(checked.ok).toBe(true);
      expect(await sharp(pathOf(map)).metadata()).toMatchObject({
        format: 'png', width: 640, height: 640, ...(type === 'depth' ? { channels: 1, depth: 'ushort' } : { channels: 3 }),
      });
      expect(map.library).toMatchObject({
        guide: false, likeness: false, derivedFrom: { kind: 'portrait', mediaKey: front.mediaKey },
        map: {
          type, check: { ok: true, reasons: checked.reasons },
          source: { mode: type === 'depth' ? 'local-depth' : 'depth-gradient', model: 'Depth Anything V2 Small' },
        },
      });
    }
  });

  it('leaves renamed, detached and deleted records untouched', async () => {
    await seedCatalogAlba();
    const edited = await updateIngredient(ALBA_ID, { name: 'A different operator' });
    const { sheet } = viewImages(await listMediaForIngredient(ALBA_ID));
    await detachMedia(ALBA_ID, sheet.mediaKey, sheet.kind);
    await rm(pathOf(sheet));
    await seedCatalogAlba();
    expect(await getIngredient(ALBA_ID)).toEqual(edited);
    expect(viewImages(await listMediaForIngredient(ALBA_ID)).sheet).toBeNull();
    expect(await readdir(PATHS.images)).not.toContain(sheet.mediaKey);
    await deleteIngredient(ALBA_ID);
    await seedCatalogAlba();
    expect(await getIngredient(ALBA_ID)).toBeNull();
  });

  it('accepts earlier peer edits and removals over a freshly installed sample', async () => {
    await seedCatalogAlba();
    const local = await getIngredient(ALBA_ID);
    const { sheet } = viewImages(await listMediaForIngredient(ALBA_ID));
    const when = '2026-12-25T12:00:00.000Z';
    await upsertIngredientFromPeer({ ...local, name: 'Peer edit', updatedAt: when });
    await upsertMediaFromPeer({ ...sheet, deleted: true, deletedAt: when, updatedAt: when });
    await seedCatalogAlba();
    expect((await getIngredient(ALBA_ID)).name).toBe('Peer edit');
    expect(viewImages(await listMediaForIngredient(ALBA_ID)).sheet).toBeNull();
  });

  it('preserves conflicting gallery bytes and retries from a partial copy without attaching the wrong files', async () => {
    const target = join(PATHS.images, 'portos-alba-normals-v1.png');
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(target, 'unrelated');
    await expect(seedCatalogAlba()).rejects.toThrow(/conflicts with gallery image/);
    expect(await readFile(target, 'utf8')).toBe('unrelated');
    expect(await readdir(PATHS.images)).toEqual(['portos-alba-normals-v1.png']);
    expect(await getIngredient(ALBA_ID)).toBeNull();
    await rm(target);
    await writeFile(join(PATHS.images, 'portos-alba-portrait-v1.webp'), await readFile(avatarPortrait));
    await seedCatalogAlba();
    expect(await listMediaForIngredient(ALBA_ID)).toHaveLength(4);
  });

  it('does not resurrect a deliberate gallery deletion', async () => {
    await recordMediaTombstone('image', 'portos-alba-portrait-v1.webp');
    await seedCatalogAlba();
    expect(await getIngredient(ALBA_ID)).toBeNull();
    await expect(readdir(PATHS.images)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
