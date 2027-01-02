/**
 * Adds each local picture's displayed `width` and `height` to a board's items, so the board page can
 * hold the right space before a picture loads.
 *
 * Read from the file headers, never stored on the board: a stored copy could disagree with a replaced
 * file or an older peer. An external, missing or unreadable picture gets no size.
 */

import { stat } from 'node:fs/promises';
import { assetBasename } from '../../lib/localImageFilename.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { safeUnder } from '../../lib/pathContainment.js';
import { PATHS } from '../../lib/paths.js';
import { readImageSize } from '../../lib/reactorStartingFrame.js';
import { boardItemLocalImage, imageUrlToAppAsset } from './logic.js';

export const PICTURE_SIZE_CONCURRENCY = 8;

const POSTER_PREFIX = '/data/video-thumbnails/';
const VIDEO_PREFIX = 'video:';

function pinPicturePath(item) {
  if (item?.type === 'image') {
    const image = boardItemLocalImage(item);
    return image && safeUnder(image.kind === 'image-ref' ? PATHS.imageRefs : PATHS.images, image.filename);
  }
  if (item?.type !== 'video') return null;
  // A video has its poster's shape. A peer regenerates a missing poster as `<stem>.jpg`.
  const image = imageUrlToAppAsset(item.imageUrl);
  if (image?.kind === 'image') return safeUnder(PATHS.images, image.filename);
  const poster = item.imageUrl?.startsWith(POSTER_PREFIX)
    ? assetBasename(item.imageUrl)
    : assetBasename(item.mediaKey?.replace(VIDEO_PREFIX, '').replace(/\.[a-z0-9]+$/i, '.jpg'));
  return poster && safeUnder(PATHS.videoThumbnails, poster);
}

// The open page reads its board again on every change, so a header is read once per version of its file.
const sizesByPath = new Map();

/** The displayed size of one local picture file, or null when it is missing or unreadable. */
export async function pictureSize(path) {
  const file = await stat(path).catch(() => null);
  if (!file?.isFile()) return null;
  const known = sizesByPath.get(path);
  if (known?.mtimeMs === file.mtimeMs && known.bytes === file.size) return known.size;
  const size = await readImageSize(path);
  sizesByPath.set(path, { mtimeMs: file.mtimeMs, bytes: file.size, size });
  return size;
}

export async function withPinSizes(board) {
  const items = await mapWithConcurrency(board.items ?? [], PICTURE_SIZE_CONCURRENCY, async (item) => {
    const path = pinPicturePath(item);
    const size = path && await pictureSize(path);
    return size ? { ...item, width: size.width, height: size.height } : item;
  });
  return { ...board, items };
}
