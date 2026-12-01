/**
 * Cloud-CLI input images — the one place that turns a render request's
 * `initImagePath` + `referenceImagePaths` into the ordered, re-anchored,
 * per-backend-capped list a CLI hands to its image tool.
 *
 * Every cloud backend takes its input images as a single ordered array
 * (codex `referenced_image_paths`, grok `image_edit.image`, agy `ImagePaths`,
 * fal.ai `image_urls`), so they share one resolution rule: the init image, if any, leads — it is the
 * one the fidelity phrase describes — followed by the reference slots in submit
 * order. Only the per-backend ceiling differs, and that lives on the provider
 * spec (`maxInputImages` in cloudProviderConfig.js) with the rest of the
 * per-provider capability facts.
 *
 * Path re-anchoring is defense-in-depth, mirroring imageGen/local.js: the HTTP
 * routes already resolve basenames to absolute paths, but a CLI is handed these
 * as literal filesystem paths, so re-anchor here too and no caller can point one
 * at an arbitrary local file.
 */

import { mkdir, readFile, writeFile } from 'fs/promises';
import { basename, extname, join } from 'path';
import { resolveImageInputPath } from '../../lib/fileUtils.js';
import { stripImageMetadataPreservingOrientation } from '../../lib/imageClean.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { ServerError } from '../../lib/errorHandler.js';
import { maxInputImages } from './cloudProviderConfig.js';

const INPUT_MAX_LONG_SIDE = 2048;
const INPUT_MAX_BYTES = 4 * 1024 * 1024;

/** Strip metadata and prepare an image for hosted fal.ai and Google requests. */
export async function encodeHostedInputImage(filePath, reviewedBytes = null) {
  const input = reviewedBytes ?? await readFile(filePath);
  const { default: sharp } = await import('sharp');
  const metadata = await sharp(input).metadata();
  const longSide = Math.max(metadata.width || 0, metadata.height || 0);
  const withinBudget = longSide <= INPUT_MAX_LONG_SIDE
    && input.length <= INPUT_MAX_BYTES
    && ['png', 'jpeg', 'webp'].includes(metadata.format);
  if (withinBudget) {
    const { data: clean } = await stripImageMetadataPreservingOrientation(input, metadata);
    if (clean.length <= INPUT_MAX_BYTES) {
      const mime = detectImageFormat(clean)?.mime || `image/${metadata.format}`;
      const { width = 0, height = 0 } = metadata.autoOrient ?? metadata;
      return { bytes: clean, mime, width, height };
    }
  }
  const resized = sharp(input)
    .rotate()
    .resize({ width: INPUT_MAX_LONG_SIDE, height: INPUT_MAX_LONG_SIDE, fit: 'inside', withoutEnlargement: true });
  // Keep an alpha channel lossless; everything else goes JPEG to keep the
  // request body small.
  const mime = metadata.hasAlpha ? 'image/png' : 'image/jpeg';
  const { data, info } = await (metadata.hasAlpha ? resized.png() : resized.jpeg({ quality: 90 }))
    .toBuffer({ resolveWithObject: true });
  return { bytes: data, mime, width: info.width, height: info.height };
}

const invalidInput = (rawPath) => {
  const name = typeof rawPath === 'string' && rawPath.trim() ? basename(rawPath.trim()) : '';
  const suffix = name ? `: ${name}` : '';
  return new ServerError(`A requested input image is unavailable or outside the allowed image roots${suffix}`, {
    status: 400, code: 'IMAGE_INPUT_UNAVAILABLE',
  });
};

/**
 * @param {object} opts
 * @param {string} opts.mode                  - IMAGE_GEN_MODE key (picks the cap)
 * @param {string|null} opts.initImagePath    - primary source image, if any
 * @param {string[]} opts.referenceImagePaths - additional reference images
 * @param {string|null} opts.modelId          - the model that will render, for a
 *   backend whose cap is per model (fal.ai); ignored by the others
 * @returns {{ paths: string[], initPath: string|null, referencePaths: string[] }}
 *   `paths` is what the tool receives (init first). `initPath` is non-null only
 *   when a valid init image survived, so callers can pick the edit-vs-reference
 *   wording without re-deriving the ordering; `referencePaths` is the same list
 *   minus that leading source image.
 */
export function resolveInputImages({ mode, initImagePath = null, referenceImagePaths = [], modelId = null } = {}) {
  if (initImagePath != null && (typeof initImagePath !== 'string' || !initImagePath.trim())) throw invalidInput(initImagePath);
  if (!Array.isArray(referenceImagePaths)) throw invalidInput();
  const invalidRef = referenceImagePaths.find(path => typeof path !== 'string' || !path.trim());
  if (invalidRef !== undefined) throw invalidInput(invalidRef);
  const rawInit = initImagePath;
  const resolvedInit = rawInit ? resolveImageInputPath(rawInit) : null;
  if (rawInit && !resolvedInit) throw invalidInput(rawInit);
  const rawRefs = referenceImagePaths;
  const resolvedRefs = rawRefs.map((p) => resolveImageInputPath(p));
  const missingIdx = resolvedRefs.findIndex((path) => !path);
  if (missingIdx >= 0) {
    throw invalidInput(rawRefs[missingIdx]);
  }

  const ordered = [...(resolvedInit ? [resolvedInit] : []), ...resolvedRefs];
  // A mode with no declared cap (a direct caller passing something odd) gets no
  // truncation rather than a silent truncation to zero.
  const limit = maxInputImages(mode, modelId) ?? ordered.length;
  const paths = ordered.slice(0, limit);
  if (ordered.length > paths.length) {
    console.log(`⚠️ ${mode} accepts at most ${limit} input images — dropping ${ordered.length - paths.length} reference(s)`);
  }
  return {
    paths,
    initPath: resolvedInit,
    referencePaths: resolvedInit ? paths.slice(1) : paths,
  };
}

const CLI_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif']);

export function cliPromptImageName(path, index) {
  const ext = extname(path).toLowerCase();
  return `input-${index + 1}${CLI_IMAGE_EXTENSIONS.has(ext) ? ext : '.png'}`;
}

export function cliPromptImageNames({ paths, initPath }) {
  const names = paths.map(cliPromptImageName);
  return { paths: names, initPath: initPath ? names[0] : null, referencePaths: initPath ? names.slice(1) : names };
}

/** Use the same cwd-relative names in previews and on disk. Preserve reviewed
 * bytes when supplied and strip container metadata before the CLI can read it. */
export async function stageCliPromptImages({ paths, scratchDir, reviewedReferenceBytes = null }) {
  for (const [index, path] of paths.entries()) {
    const bytes = (index === 0 && reviewedReferenceBytes) || await readFile(path);
    const { data } = await stripImageMetadataPreservingOrientation(bytes);
    await writeFile(join(scratchDir, cliPromptImageName(path, index)), data, { mode: 0o600 });
  }
}

/**
 * Stage metadata-stripped copies in `scratchDir/inputs/` for any input image
 * that carries container metadata (EXIF/GPS/XMP/IPTC/text/caBX), leaving the
 * gallery original untouched. Inputs without strippable metadata keep their
 * original path so clean files pay no extra disk copy.
 */
export async function stageSanitizedInputImages({ inputImages, scratchDir, reviewedReferenceBytes = null }) {
  if (!inputImages?.paths?.length) return inputImages;
  let inputsDirReady = false;
  const inputsDir = join(scratchDir, 'inputs');
  const nextPaths = [];
  for (let i = 0; i < inputImages.paths.length; i += 1) {
    const srcPath = inputImages.paths[i];
    const bytes = (i === 0 && reviewedReferenceBytes) ? reviewedReferenceBytes : await readFile(srcPath).catch(() => null);
    if (!bytes) {
      nextPaths.push(srcPath);
      continue;
    }
    const result = await stripImageMetadataPreservingOrientation(bytes);
    if (!result.stripped) {
      nextPaths.push(srcPath);
      continue;
    }
    if (!inputsDirReady) {
      await mkdir(inputsDir, { recursive: true });
      inputsDirReady = true;
    }
    const stagedPath = join(inputsDir, `${i}-${basename(srcPath)}`);
    await writeFile(stagedPath, result.data);
    nextPaths.push(stagedPath);
  }
  return {
    paths: nextPaths,
    initPath: inputImages.initPath ? nextPaths[0] : null,
    referencePaths: inputImages.initPath ? nextPaths.slice(1) : nextPaths,
  };
}
