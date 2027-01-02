/**
 * Game / asset pack export (#25624): the world's scene as a ZIP that a game
 * engine or another tool can load without PortOS.
 *
 *   world-manifest.json  the room, each asset (its file, real-world size and
 *                        the actions its rig plays), where each stands, the
 *                        named anchors, the planned beats and the direction
 *   models/<slug>.glb    the scene film's copy of each asset's published model
 *                        (geometry, materials, textures and rig in one file)
 *
 * The models are the scene film's own copies, so the pack matches what the
 * scene renders. Every file is staged first, then world.json and each copy's
 * record are read again and each staged GLB's hash is checked against its
 * record before anything streams: a change while exporting (an edit, Update
 * from concepts, Update model) is a 409, never a mixed pack.
 * Read-only; no provider or Blender calls.
 */
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { ServerError } from '../../lib/errorHandler.js';
import { withStagedBundleExport } from '../../lib/projectBundles/stagedBundleExport.js';
import { streamStoredZip } from '../../lib/streamingZip.js';
import { planBeats } from '../../lib/worldBuilder/sceneBeats.js';
import { readWorldScene } from './sceneAssembly.js';

const WORLD_MANIFEST_FORMAT = 'portos.world-manifest';

const fileName = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'world';

/**
 * The manifest for `data` (a checked world.json). `files` maps an asset's slug to
 * `{ name, sha256, bytes }` of its model in the pack; an asset without a copy has `file: null`.
 */
export function worldManifest(project, data, files) {
  return {
    format: WORLD_MANIFEST_FORMAT,
    version: 1,
    name: project.name,
    // world.json's own frame: Blender's, right-handed with +Z up and the open front at -Y. Heights are above the
    // floor or ground right there, which an environment model can raise. A placement's `tip` leans or lays its asset down
    // toward one of its own sides (its left is +x) before `rotationDeg` turns it about z; it then rests on its lowest point.
    coordinates: { units: 'meters', up: '+z', front: '-y', handedness: 'right', rotations: 'euler-xyz-degrees', heights: 'above-ground' },
    room: data.room,
    assets: data.assets.map((asset) => ({
      slug: asset.slug,
      name: asset.name,
      type: asset.type,
      catalogId: asset.catalogId,
      sizeMeters: asset.sizeMeters,
      actions: asset.actions || [],
      file: files.get(asset.slug) || null,
    })),
    placements: data.placements.map(({ byHand: _byHand, ...placement }) => placement),
    anchors: data.anchors,
    // Beats as planned: each one's start and end seconds, so an engine can replay them without the planner.
    beats: data.beats ? planBeats(data).beats : [],
    direction: data.direction ?? null,
  };
}

/** Stream the pack for `projectId` to `res`. `signal` stops the export when the download is dropped. */
export async function streamWorldAssetPack(projectId, res, { signal } = {}) {
  const [{ walkBlenderSources }, { listFilmModels }] = await Promise.all([import('../film/sources.js'), import('../film/models.js')]);
  const scene = await readWorldScene(projectId);
  const sources = new Map((await walkBlenderSources(scene.owner)).map((entry) => [entry.path, entry.absolute]));
  // Which model each copy is, as its record says: read at both ends of the export.
  const copiesOf = async () => new Map((await listFilmModels(scene.owner)).models.map((m) => [m.slug, `${m.sourceId}:${m.sha256}`]));
  const copies = await copiesOf();
  await withStagedBundleExport(async ({ snapshot }) => {
    const files = new Map();
    const entries = [];
    for (const asset of scene.data.assets) {
      const source = sources.get(`models/${asset.slug}.glb`);
      if (!source) continue;
      const staged = await snapshot(source);
      const name = `models/${asset.slug}.glb`;
      files.set(asset.slug, { name, sha256: staged.sha256, bytes: staged.size });
      entries.push({ name, path: staged.path });
    }
    const after = await readWorldScene(projectId);
    const copiesAfter = await copiesOf();
    const sameCopies = [...files].every(([slug, file]) => copies.get(slug) === copiesAfter.get(slug) && copies.get(slug)?.endsWith(`:${file.sha256}`));
    if (after.revision !== scene.revision || !sameCopies) {
      throw new ServerError('The scene changed while it was being exported. Export it again.', { status: 409, code: 'WORLD_SCENE_CHANGED' });
    }
    const manifest = Buffer.from(`${JSON.stringify(worldManifest(scene.project, scene.data, files), null, 2)}\n`);
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename="${fileName(scene.project.name)}-asset-pack.zip"`);
    await pipeline(Readable.from(streamStoredZip([{ name: 'world-manifest.json', data: manifest }, ...entries], { signal })), res, { signal });
  }, { signal });
}
