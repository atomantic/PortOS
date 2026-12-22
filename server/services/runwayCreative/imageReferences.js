/** Check operator-selected gallery stills locally, before any Runway session or paid call. */
import { open } from 'node:fs/promises';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';
import { RUNWAY_IMAGE_REFERENCE_MAX_BYTES, RUNWAY_IMAGE_REFERENCE_MIME_TYPES } from '../../lib/runwayCreativeValidation.js';
import { creativeError } from './client.js';

const refuse = message => creativeError(message, 'RUNWAY_CREATIVE_REFERENCE', 400);

/** Check one still's bytes and size. `path` is the caller's own resolved file; by default the gallery's. */
export async function readCreativeImageReference(filename, path = resolveGalleryImage(filename)) {
  if (!path) throw refuse(`Gallery image ${filename} is no longer available. Choose the references again.`);
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) throw refuse(`Gallery image ${filename} could not be read.`);
  try {
    const { size } = await handle.stat();
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const mimeType = detectImageFormat(header.subarray(0, bytesRead))?.mime;
    if (!RUNWAY_IMAGE_REFERENCE_MIME_TYPES.includes(mimeType)) throw refuse(`${filename} is not a PNG, JPEG or WebP still.`);
    if (!(size > 0 && size <= RUNWAY_IMAGE_REFERENCE_MAX_BYTES)) {
      throw refuse(`${filename} is larger than ${RUNWAY_IMAGE_REFERENCE_MAX_BYTES / 1024 / 1024} MiB. Choose a smaller still.`);
    }
    return { filename, path, size, mimeType };
  } finally {
    await handle.close();
  }
}

/** Ordered `{ filename, path, size, mimeType }` rows; `path` stays server-side and is never sent or saved. */
export const readCreativeImageReferences = filenames => Promise.all(filenames.map(name => readCreativeImageReference(name)));
