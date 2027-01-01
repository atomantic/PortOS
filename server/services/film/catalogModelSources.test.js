import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProceduralHumanoidGlb } from '../../lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { parseGlb, serializeGlb } from '../../lib/humanoidAvatars/glbContainer.js';
import { AVATAR_PRESETS } from '../../lib/humanoidAvatars/humanoidAvatarSpec.js';

const state = vi.hoisted(() => ({ root: null, rows: [], hashed: [] }));
vi.mock('../../lib/fileCore.js', async (original) => {
  const actual = await original();
  return { ...actual, sha256File: (file, options) => { state.hashed.push(file); return actual.sha256File(file, options); } };
});
vi.mock('../../lib/fileUtils.js', async (original) => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, get models() { return state.root; } } };
});
vi.mock('../catalogDB/media.js', () => ({ listCatalogModelAttachments: async () => state.rows }));
vi.mock('../humanoidAvatars/humanoidAvatarService.js', () => ({ listHumanoidAvatars: async () => [] }));

const { listCatalogFilmModelSources } = await import('./catalogModelSources.js');

state.root = mkdtempSync(join(tmpdir(), 'film-sources-'));
afterAll(() => rmSync(state.root, { recursive: true, force: true }));

const glb = Buffer.from(buildProceduralHumanoidGlb(AVATAR_PRESETS[0]).glb);
const attach = (mediaKey, bytes) => {
  writeFileSync(join(state.root, mediaKey), bytes);
  state.rows.push({ ingredientId: 'cast-example', mediaKey, ingredientName: 'Example cast' });
};

beforeEach(() => { state.rows = []; state.hashed = []; });

describe('library model listing', () => {
  it('hashes an unchanged file once, and again after it is replaced', async () => {
    attach('once.glb', glb);
    const first = (await listCatalogFilmModelSources()).items[0];
    const second = (await listCatalogFilmModelSources()).items[0];
    expect(second.sha256).toBe(first.sha256);
    expect(state.hashed).toHaveLength(1);

    const { doc, bin } = parseGlb(glb);
    doc.asset.generator = 'Synthetic replacement';
    writeFileSync(join(state.root, 'once.glb'), Buffer.from(serializeGlb(doc, bin)));
    const third = (await listCatalogFilmModelSources()).items[0];
    expect(third.sha256).not.toBe(first.sha256);
    expect(state.hashed).toHaveLength(2);
  });

  it('says why a compressed or missing model cannot be used', async () => {
    const { doc, bin } = parseGlb(glb);
    doc.extensionsUsed = ['KHR_draco_mesh_compression'];
    attach('squeezed.glb', Buffer.from(serializeGlb(doc, bin)));
    state.rows.push({ ingredientId: 'cast-example', mediaKey: 'gone.glb', ingredientName: 'Example cast' });
    // The second read answers from the cache and must keep the reason.
    await listCatalogFilmModelSources();
    const { items } = await listCatalogFilmModelSources();
    expect(items[0]).toMatchObject({ available: false, unavailableReason: expect.stringContaining('Compressed mesh data is not supported; export an uncompressed GLB.') });
    expect(items[1]).toMatchObject({ available: false, unavailableReason: 'The model file is not available on this machine' });
  });
});
