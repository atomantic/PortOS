/**
 * Hide the catalog surface maps made before they were saved hidden (#26484),
 * and take them out of the type and universe collections filing put them in.
 *
 * Left alone: a library image the person chose as a map (`source.mode`
 * `existing`), a file also held as a plain image anywhere, a visibility choice
 * already in the sidecar, a collection's chosen cover, and other collections.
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
  const { readImageSidecar, setImageHidden } = await import('../../services/imageGen/localGallery.js');
  const { CATALOG_TYPE_COLLECTIONS, bulkUpdateCollectionItems, listCollections } = await import('../../services/mediaCollections.js');

  let hidden = 0;
  for (const { media_key: filename } of rows) {
    const { metadata } = await readImageSidecar(filename);
    if (Object.hasOwn(metadata, 'hidden')) continue;
    hidden += await setImageHidden(filename, true).then(() => 1, (error) => {
      // Often gone from this machine (404). Whatever the cause, a map left visible must not stop the boot.
      if (error.status !== 404) console.log(`⚠️ Surface map ${filename} left visible: ${error.message}`);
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
