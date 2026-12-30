/**
 * Hide the catalog surface maps made before they were saved hidden (#26484),
 * and take them out of the type and universe collections filing put them in.
 *
 * Left alone: a library image the person chose as a map (`source.mode`
 * `existing`), a file also held as a plain image anywhere, a visibility choice
 * already in the sidecar, a collection's chosen cover, and other collections.
 *
 * Runs while a restore holds the backup snapshot cut, so it must not enter
 * withBackupAssetPublication (that waits on the cut it is part of). It writes each
 * sidecar directly under the sidecar queue; the media index reconciles from disk
 * afterwards, so no index refresh runs here.
 */
import { itemKey } from '../../lib/mediaItemKey.js';

const SURFACE_MAPS_SQL = `SELECT DISTINCT m.media_key FROM catalog_ingredient_media m
  WHERE m.deleted = false AND m.role LIKE 'map:%'
    AND NOT EXISTS (SELECT 1 FROM catalog_ingredient_media o
      WHERE o.media_key = m.media_key AND o.deleted = false
        AND (o.role IS NULL OR o.role NOT LIKE 'map:%' OR o.library->'map'->'source'->>'mode' = 'existing'))`;

export async function up(client) {
  const { rows } = await client.query(SURFACE_MAPS_SQL);
  if (rows.length === 0) return;
  const { atomicWrite } = await import('../../lib/fileUtils.js');
  const { assertGalleryFilename } = await import('../../services/imageGen/localGallery.js');
  const { imageEntryPresent, readImageSidecar, sidecarEditQueue } = await import('../../services/imageGen/sidecarStore.js');
  const { CATALOG_TYPE_COLLECTIONS, bulkUpdateCollectionItems, listCollections } = await import('../../services/mediaCollections.js');

  const hideSurfaceMap = async (filename) => {
    assertGalleryFilename(filename);
    return sidecarEditQueue(filename, async () => {
      // Strict: an unreadable sidecar is left as it is, not replaced as if it were empty.
      const { path, metadata } = await readImageSidecar(filename, { strict: true });
      if (Object.hasOwn(metadata, 'hidden')) return 0;
      // Never create a sidecar for a picture that is no longer on this machine.
      if (!await imageEntryPresent(filename)) return 0;
      await atomicWrite(path, { ...metadata, hidden: true });
      return 1;
    });
  };

  let hidden = 0;
  for (const { media_key: filename } of rows) {
    // A map left visible must not stop the boot or the restore.
    hidden += await hideSurfaceMap(filename).catch((error) => {
      console.log(`⚠️ Surface map ${filename} left visible: ${error.message}`);
      return 0;
    });
  }

  const maps = new Set(rows.map((row) => `image:${row.media_key}`));
  const typeIds = new Set(Object.values(CATALOG_TYPE_COLLECTIONS).map((spec) => spec.id));
  let unfiled = 0;
  for (const collection of await listCollections()) {
    if (!typeIds.has(collection.id) && !collection.universeId) continue;
    const remove = collection.items.map(itemKey)
      .filter((key) => maps.has(key) && key !== collection.coverKey);
    if (remove.length > 0) unfiled += (await bulkUpdateCollectionItems(collection.id, { remove })).removed;
  }
  console.log(`🧭 Surface maps: hid ${hidden} image(s), took ${unfiled} out of catalog collections`);
}
