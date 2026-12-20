// Pickable still images for one catalog ingredient: its portrait/reference media
// rows plus canon pointers (primary image, image refs, reference sheets), which
// can predate media attachments. Pure so the picker pane and tests share it.

import { listSheetPointers } from '../../lib/sheetPointers';
import { isLeftOutOfLikeness, referenceReviewStatus } from '../../../../server/lib/catalog/catalogMediaLibrary.js';
import { safeBasename } from '../catalog/CatalogImagePreview';

// Match the filenames accepted by the image-generation route.
const imageFilename = (value) => typeof value === 'string' && value.length <= 256
  && safeBasename(value) && /\.(png|jpg|jpeg|webp)$/i.test(value);

/**
 * @param {object} ingredient catalog ingredient (`payload` carries the canon pointers)
 * @param {{ media?: object[], missingMedia?: object[] }} details `view: 'media'` details response
 * @returns {{ filename: string, label: string, notes: string[], disabled: boolean }[]}
 */
export function catalogReferenceImages(ingredient, details) {
  const payload = ingredient?.payload || {};
  const canon = [payload.primaryImageRef, ...(Array.isArray(payload.imageRefs) ? payload.imageRefs : []),
    ...listSheetPointers(payload).map(({ filename }) => filename)]
    .map((mediaKey) => ({ mediaKey, kind: 'reference' }));
  const rows = (Array.isArray(details?.media) ? details.media : [])
    .filter((row) => !row.deleted && ['portrait', 'reference'].includes(row.kind));
  const images = new Map();
  for (const row of [...rows, ...canon]) {
    if (imageFilename(row.mediaKey) && !images.has(row.mediaKey)) images.set(row.mediaKey, row);
  }
  const missing = new Set((Array.isArray(details?.missingMedia) ? details.missingMedia : []).map((row) => row.mediaKey));
  const bad = new Set(rows.filter((row) => referenceReviewStatus(row) === 'bad').map((row) => row.mediaKey));
  const leftOut = new Set(rows.filter(isLeftOutOfLikeness).map((row) => row.mediaKey));
  return [...images.values()].map((row) => {
    const filename = row.mediaKey;
    const isMissing = missing.has(filename);
    return {
      filename,
      label: row.caption || row.library?.variant?.label || (row.kind === 'portrait' ? 'Primary image' : 'Reference'),
      notes: [bad.has(filename) && 'Marked bad', leftOut.has(filename) && 'Left out of likeness', isMissing && 'Missing'].filter(Boolean),
      disabled: isMissing,
    };
  });
}
