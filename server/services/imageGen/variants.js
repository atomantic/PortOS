import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { publishImageFiles } from './publication.js';
import { readFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import { sidecarPathForImage } from '../../lib/assetHash.js';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite, PATHS } from '../../lib/fileUtils.js';
import { stripPngC2PAChunk } from '../../lib/image/imageClean.js';
import { omitDerivedRenderFields } from '../../lib/renderTiming.js';
import { withLocalImageOrigin } from './imageRecords.js';
import { removeCornerWatermark } from '../../lib/image/imageWatermark.js';
import { applyLightRegen, computePixelDelta } from './regen.js';
import { listCollections, addItem, ERR_DUPLICATE } from '../mediaCollections.js';
import { itemKey } from '../../lib/mediaItemKey.js';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Keep copies in the original's group. Drop source identity, visibility, and prior edit labels.
 * Keep filmLookFrom so a later regrade can detect edits made after the film look.
 */
export function prepareVariantBaseMeta(filename, sourceMeta) {
  const groupRoot = typeof sourceMeta.cleanedFrom === 'string' && sourceMeta.cleanedFrom
    ? sourceMeta.cleanedFrom : filename;
  const {
    hidden: _hidden, filename: _filename, id: _id,
    autoCleaned: _autoCleaned, denoised: _denoised, cleanLevel: _cleanLevel, c2paStripped: _c2paStripped,
    regenerated: _regenerated, regenMethod: _regenMethod, regenStrength: _regenStrength,
    regenSteps: _regenSteps, regenModelId: _regenModelId, regenPixelDeltaPct: _regenPixelDeltaPct, regenPsnr: _regenPsnr,
    watermarkRemoved: _watermarkRemoved, watermarkRegion: _watermarkRegion,
    upscaledFrom: _upscaledFrom, upscaleMethod: _upscaleMethod, upscaleRuntime: _upscaleRuntime, upscaleModel: _upscaleModel,
    ...baseMeta
  } = sourceMeta;
  return { groupRoot, baseMeta };
}

/**
 * Add `cleanedFilename` to every collection that already contains
 * `sourceFilename`. Returns the ids of collections that received the new
 * entry; silently skips duplicates and swallows per-collection failures so
 * a collection error never blocks the variant write itself.
 */
export async function autoFileCleanedToSourceCollections(sourceFilename, cleanedFilename) {
  const sourceKey = itemKey({ kind: 'image', ref: sourceFilename });
  const all = await listCollections();
  const matching = all.filter((c) => c.items.some((it) => itemKey(it) === sourceKey));
  if (matching.length === 0) return [];
  const results = await Promise.all(matching.map(async (c) => {
    try {
      await addItem(c.id, { kind: 'image', ref: cleanedFilename });
      return c.id;
    } catch (err) {
      if (err?.code === ERR_DUPLICATE) return null;
      console.warn(`⚠️ Auto-file ${cleanedFilename} → collection ${c.id} failed: ${err?.message || err}`);
      return null;
    }
  }));
  return results.filter(Boolean);
}

/**
 * Write the variant PNG + sidecar, auto-file into source collections, and
 * return a gallery-compatible record.
 *
 * @param {object} opts
 * @param {string}   opts.sourceFilename   - immediate gallery source basename (e.g. "abc.png")
 * @param {string}   opts.outFilename      - variant basename (e.g. "abc_clean-aggressive.png")
 * @param {Buffer}   opts.data             - variant PNG bytes
 * @param {object}   opts.variantMeta      - sidecar JSON (already built by caller)
 * @param {number}   [opts.width]          - pixel width from transform result
 * @param {number}   [opts.height]         - pixel height from transform result
 * @param {number}   [opts.sizeBefore]     - source byte size (optional, for response)
 * @param {number}   [opts.sizeAfter]      - variant byte size (optional, for response)
 * @param {Function} [opts.beforeWrite]  - synchronous cancellation check at the write boundary
 * @param {string}   opts.logLine          - single console.log message
 * @returns {Promise<object>} gallery-compatible record for res.json
 */
export async function persistVariant({
  sourceFilename,
  outFilename,
  data,
  variantMeta,
  width,
  height,
  sizeBefore,
  sizeAfter,
  beforeWrite,
  logLine,
}) {
  const outPath = join(PATHS.images, outFilename);
  const sidecarPath = sidecarPathForImage(outFilename);

  // Every caller builds `variantMeta` by spreading the SOURCE sidecar, which
  // carries that render's own timing. A variant is a post-process of bytes that
  // already exist — it never ran a render — so inheriting `renderMs` would make
  // the gallery card claim a duration this image never took. Stripped here, in
  // the one place that owns the variant sidecar write, so it holds for every
  // current and future caller.
  // The variant is made here: this machine is its origin whatever the source's
  // was, and the source's machine-local fields (hide, pending delete) stay behind.
  const untimedVariantMeta = await withLocalImageOrigin(omitDerivedRenderFields(variantMeta));

  return withBackupAssetPublication(() => publishImageFiles([outPath, sidecarPath], async () => {
    beforeWrite?.();
    await atomicWrite(outPath, data);
    await atomicWrite(sidecarPath, untimedVariantMeta);

    await import('../mediaAssetIndex/index.js')
      .then(m => m.indexImage({ filename: outFilename }))
      .catch(err => console.error(`❌ Media index variant refresh failed: ${err.message}`));

    const filedCollections = await autoFileCleanedToSourceCollections(sourceFilename, outFilename).catch((err) => {
      console.warn(`⚠️ Auto-file ${outFilename} → source collections failed: ${err?.message || err}`);
      return [];
    });

    console.log(`${logLine}${filedCollections.length ? `, filed to ${filedCollections.length} collection(s)` : ''}`);

    return {
      ...untimedVariantMeta,
      filename: outFilename,
      path: `/data/images/${outFilename}`,
      ...(width != null ? { width } : {}),
      ...(height != null ? { height } : {}),
      ...(sizeBefore != null ? { sizeBefore } : {}),
      ...(sizeAfter != null ? { sizeAfter, sizeBytes: sizeAfter } : {}),
    };
  }));
}

// ---------------------------------------------------------------------------
// Variant operations
// ---------------------------------------------------------------------------

/**
 * Gallery "clean" for /:filename/clean — the CPU resize-squeeze.
 * Reads the source, applies `applyLightRegen` (a downscale→upscale resolution
 * shift that re-encodes to PNG), builds the variant record, and delegates to
 * persistVariant.
 *
 * Why resize-squeeze and not metadata+denoise: the old "aggressive" clean
 * (metadata strip + median/sharpen) did NOT touch SynthID. The resize-squeeze
 * still strips the C2PA provenance chunk (via the PNG re-encode) AND perturbs
 * SynthID's resolution-dependent carriers — a best-effort disruption validated
 * against OpenAI's SynthID detector (issue #1764; detector-dependent, never a
 * guaranteed removal). It runs here (the /clean endpoint), NOT the Regenerate
 * panel's `method:'light'` pass, so the result is tagged as a CLEAN
 * (`cleanLevel: 'resize-squeeze'`) and its lineage reads "Cleaned
 * (resize-squeeze)", distinct from the regen panel's "Regenerated (light)"
 * even though both call the same underlying `applyLightRegen`.
 *
 * @param {object} opts
 * @param {string} opts.filename    - gallery basename
 * @param {object} opts.sourceMeta  - from local.readImageSidecar(filename)
 * @returns {Promise<object>} gallery-compatible record for res.json
 */
export async function applyImageClean({ filename, sourceMeta }) {
  const sourcePath = join(PATHS.images, filename);
  const buffer = await readFile(sourcePath).catch((err) => {
    if (err.code === 'ENOENT') throw new ServerError('Image not found', { status: 404, code: 'NOT_FOUND' });
    throw err;
  });

  // Detect the C2PA chunk BEFORE the re-encode drops it, so the sidecar can
  // report whether provenance was actually stripped (lossless walk, no decode).
  const c2paStripped = stripPngC2PAChunk(buffer).stripped;

  // Resize-squeeze (best-effort SynthID disruption + C2PA strip via re-encode).
  const light = await applyLightRegen(buffer);
  if (!light) {
    throw new ServerError('Invalid or corrupt image', { status: 400, code: 'INVALID_IMAGE' });
  }

  const { name: base } = parse(filename);
  const outFilename = `${base}_clean-resize-squeeze.png`;
  const createdAt = new Date().toISOString();

  const { groupRoot, baseMeta } = prepareVariantBaseMeta(filename, sourceMeta);
  const variantMeta = {
    ...baseMeta,
    createdAt,
    cleanedFrom: groupRoot,
    cleanLevel: 'resize-squeeze',
    c2paStripped,
  };

  return persistVariant({
    sourceFilename: filename,
    outFilename,
    data: light.data,
    variantMeta,
    width: light.width,
    height: light.height,
    sizeBefore: buffer.length,
    sizeAfter: light.data.length,
    logLine: `🧼 Cleaned ${filename} → ${outFilename} (resize-squeeze, ${buffer.length}B → ${light.data.length}B, c2pa=${c2paStripped})`,
  });
}

/**
 * Visible-watermark removal for /:filename/remove-watermark.
 * Reads the source, applies removeCornerWatermark, builds the variant record,
 * and delegates to persistVariant.
 *
 * @param {object} opts
 * @param {string}         opts.filename    - gallery basename
 * @param {object}         opts.sourceMeta  - from local.readImageSidecar(filename)
 * @param {number|undefined} opts.size      - optional override for the corner box side
 * @param {object|undefined} opts.region    - optional explicit bounding box
 * @returns {Promise<object>} gallery-compatible record for res.json
 */
export async function applyWatermarkRemoval({ filename, sourceMeta, size, region }) {
  const sourcePath = join(PATHS.images, filename);
  const buffer = await readFile(sourcePath).catch((err) => {
    if (err.code === 'ENOENT') throw new ServerError('Image not found', { status: 404, code: 'NOT_FOUND' });
    throw err;
  });

  const result = await removeCornerWatermark(buffer, { size, region });

  const { name: base } = parse(filename);
  const outFilename = `${base}_nowatermark.png`;

  const { groupRoot, baseMeta } = prepareVariantBaseMeta(filename, sourceMeta);
  const variantMeta = {
    ...baseMeta,
    createdAt: new Date().toISOString(),
    cleanedFrom: groupRoot,
    watermarkRemoved: true,
    watermarkRegion: result.region,
  };

  return persistVariant({
    sourceFilename: filename,
    outFilename,
    data: result.data,
    variantMeta,
    width: result.width,
    height: result.height,
    sizeBefore: result.sizeBefore,
    sizeAfter: result.sizeAfter,
    logLine: `✦ Removed watermark ${filename} → ${outFilename} (${result.region.w}×${result.region.h} @ ${result.region.x},${result.region.y})`,
  });
}

/**
 * CPU-only light regen for the `method: 'light'` branch of /:filename/regenerate.
 * Reads the source, applies applyLightRegen, builds the variant record, and
 * delegates to persistVariant.
 *
 * @param {object} opts
 * @param {string} opts.filename        - gallery basename
 * @param {string} opts.sourceAbsPath   - absolute path to the source PNG
 * @param {object} opts.sourceMeta      - from local.readImageSidecar(filename)
 * @returns {Promise<object>} gallery-compatible record for res.json
 */
export async function applyLightRegenVariant({ filename, sourceAbsPath, sourceMeta }) {
  const buffer = await readFile(sourceAbsPath).catch((err) => {
    if (err.code === 'ENOENT') throw new ServerError('Image not found', { status: 404, code: 'NOT_FOUND' });
    throw err;
  });
  const result = await applyLightRegen(buffer);
  if (!result) {
    throw new ServerError('Could not decode image for light regen', { status: 400, code: 'INVALID_IMAGE' });
  }

  const { name: base } = parse(filename);
  const outFilename = `${base}_regen-light.png`;
  const createdAt = new Date().toISOString();

  const { groupRoot, baseMeta } = prepareVariantBaseMeta(filename, sourceMeta);

  // Compare the in-memory source/output buffers — no need to re-read the
  // written file off disk just to measure the delta.
  const delta = await computePixelDelta(buffer, result.data).catch(() => null);
  const variantMeta = {
    ...baseMeta,
    createdAt,
    cleanedFrom: groupRoot,
    regenerated: true,
    regenMethod: 'light-spatial',
    ...(delta ? { regenPixelDeltaPct: delta.pixelDeltaPct, regenPsnr: delta.psnr } : {}),
  };

  return persistVariant({
    sourceFilename: filename,
    outFilename,
    data: result.data,
    variantMeta,
    width: result.width,
    height: result.height,
    logLine: `♻️ Light-regen ${filename} → ${outFilename} (${delta ? `${delta.pixelDeltaPct}% changed` : 'fidelity n/a'})`,
  });
}
