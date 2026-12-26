/**
 * Install the Voice Call portrait as an editable Creative Catalog character with its matching modeling references.
 *
 * Storage: `db-primary` catalog rows and `asset-file-db-indexed` gallery images. They use the normal catalog and
 * media sync paths. The same keys on every install let a peer's edits and removals apply to the same character.
 */
import { randomUUID } from 'node:crypto';
import { link, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { LOCAL_SURFACE_MAP_MODE, mapRole } from '../lib/catalog/catalogSurfaceMaps.js';
import { query, withTransaction } from '../lib/db.js';
import { atomicWrite, syncDirectory, unlinkGuarded } from '../lib/fileCore.js';
import { PATHS } from '../lib/paths.js';
import { createIngredient } from '../services/catalogDB/ingredients.js';
import { attachMediaBatch } from '../services/catalogDB/media.js';
import { listMediaTombstones } from '../services/mediaTombstones.js';

export const ALBA_ID = 'cat-chr-cc33225a-1bec-45fd-8422-9ac26a52fab5';
const ALBA = {
  id: ALBA_ID,
  type: 'character',
  name: 'Alba',
  tags: ['PortOS sample'],
  payload: {
    role: 'Radio operator',
    physicalDescription: 'Alba has brown eyes, arched brows, freckles and a short, dark, wavy bob. She wears vintage over-ear headphones and a brown leather flight jacket over an olive shirt.',
    visualNotes: 'Use the portrait for facial detail and the four-view turnaround for proportions and clothing.',
  },
};

// A later install must never win a sync conflict with an earlier install's edits or tombstones.
const SHIPPED_AT = '2026-12-25T00:00:00.000Z';
const PORTRAIT = { kind: 'portrait', mediaKey: 'portos-alba-portrait-v1.webp' };
const sample = (file) => join(PATHS.root, 'data.reference', 'catalog', 'alba', file);

const surfaceMap = (type, filename, mode, caption) => ({
  path: sample(filename),
  mediaKey: `portos-alba-${type}-v1.png`,
  kind: 'reference',
  role: mapRole(type),
  caption,
  library: {
    derivedFrom: PORTRAIT, guide: false, likeness: false,
    map: { type, source: { mode, model: 'Depth Anything V2 Small' }, check: { ok: true, reasons: [] } },
  },
});

const ASSETS = [
  {
    ...PORTRAIT,
    path: join(PATHS.root, 'client', 'src', 'components', 'voice', 'call-portrait.webp'),
    caption: 'Alba · Voice Call portrait',
    library: { guide: true, view: { slot: 'front' } },
  },
  {
    path: sample('sheet.webp'),
    mediaKey: 'portos-alba-turnaround-v1.webp',
    kind: 'reference',
    role: 'sheet:photographic',
    caption: 'Full-body turnaround · front, three-quarter, side and back',
    library: { derivedFrom: PORTRAIT, guide: false, view: { slot: 'sheet' } },
  },
  surfaceMap('depth', 'depth.png', LOCAL_SURFACE_MAP_MODE, 'Portrait depth · 16-bit grayscale, nearer is lighter'),
  surfaceMap('normals', 'normal.png', 'depth-gradient', 'Portrait normals · smoothed depth gradients, +Y up'),
];

// Preflight every source and destination before publishing any images. An interrupted
// install can leave a subset in place, so reuse exact copies and refuse other contents.
async function prepareImage({ path, mediaKey }) {
  const bytes = await readFile(path);
  const dest = join(PATHS.images, mediaKey);
  const file = await lstat(dest).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!file) return { bytes, dest };
  if (!file.isFile() || file.size !== bytes.length || !(await readFile(dest)).equals(bytes)) {
    throw new Error(`Alba sample conflicts with gallery image ${mediaKey}`);
  }
  return null;
}

// A link publishes complete bytes and cannot overwrite a file created since preflight.
async function publishImage({ bytes, dest }) {
  const staging = `${dest}.${randomUUID()}.tmp`;
  await atomicWrite(staging, bytes);
  try {
    await link(staging, dest);
  } finally {
    await unlinkGuarded(staging);
  }
}

// Check the exact id, including soft-deleted rows. A user's own character named Alba is independent.
const exists = async (run) => (await run('SELECT 1 FROM catalog_ingredients WHERE id = $1', [ALBA_ID])).rowCount > 0;

export async function seedCatalogAlba() {
  if (await exists(query)) return;
  await withBackupAssetPublication(() => withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ALBA_ID]);
    if (await exists(client.query.bind(client))) return;
    const removed = await listMediaTombstones('image');
    if (removed.some(({ key }) => ASSETS.some(({ mediaKey }) => key === mediaKey))) return;

    const missing = (await Promise.all(ASSETS.map(prepareImage))).filter(Boolean);
    for (const image of missing) await publishImage(image);
    if (missing.length) await syncDirectory(PATHS.images);
    await createIngredient(ALBA, { client, source: 'sync', actor: 'PortOS sample' });
    await attachMediaBatch(ASSETS.map(asset => ({ ...asset, ingredientId: ALBA_ID })), { client });
    await client.query('UPDATE catalog_ingredients SET created_at = $2, updated_at = $2 WHERE id = $1', [ALBA_ID, SHIPPED_AT]);
    await client.query('UPDATE catalog_ingredient_media SET created_at = $2, updated_at = $2 WHERE ingredient_id = $1', [ALBA_ID, SHIPPED_AT]);
  }));
}
