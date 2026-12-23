/** Hand a picture, video or song to someone else without the place it was taken. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { ServerError } from '../errorHandler.js';
import { mediaNamesLocation, withoutLocationTag } from '../ffmpeg.js';
import { stripImageMetadataPreservingOrientation } from '../image/imageClean.js';

const KINDS = [
  ['image', /^\.(png|jpe?g|webp|gif|heic|heif|avif|tiff?)$/i],
  ['video', /^\.(mp4|m4v|mov|webm|mkv|avi)$/i],
  ['audio', /^\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i],
];

/** `image`, `video` or `audio` for a media file name, or null for a document such as captions. */
export const sharedMediaKind = (filename) => KINDS.find(([, extension]) => extension.test(extname(filename)))?.[0] ?? null;

const GPS_IFD_TAG = 0x8825;

/** Whether an EXIF block points at a GPS record. A block that cannot be walked counts as one that does. */
function exifNamesPlace(exif) {
  const base = exif.toString('latin1', 0, 4) === 'Exif' ? 6 : 0;
  const little = exif.toString('latin1', base, base + 2) === 'II';
  const u16 = (at) => (little ? exif.readUInt16LE(base + at) : exif.readUInt16BE(base + at));
  try {
    const ifd = little ? exif.readUInt32LE(base + 4) : exif.readUInt32BE(base + 4);
    return Array.from({ length: u16(ifd) }, (_, index) => u16(ifd + 2 + index * 12)).includes(GPS_IFD_TAG);
  } catch { return true; }
}

async function imageNamesPlace(input) {
  const { default: sharp } = await import('sharp');
  const { exif, xmp } = await sharp(input).metadata();
  return Boolean((exif && exifNamesPlace(exif)) || (xmp && /gps(latitude|longitude)/i.test(xmp.toString('latin1'))));
}

/** Whether a picture, video or song can name the place it was taken: true, false, or null when that cannot be checked. */
export const namesLocation = (path, kind) => (kind === 'image' ? imageNamesPlace(path).catch(() => null) : mediaNamesLocation(path));

/** The picture's bytes to share: `input` as it is, or a clean copy when it can name a place. Rejects when it cannot tell. */
export async function pictureWithoutLocation(input) {
  const refuse = () => new ServerError('PortOS cannot check this picture for the place it was taken, so it was not shared. Save it as JPEG or PNG and try again.', {
    status: 422, code: 'IMAGE_LOCATION_UNCHECKED',
  });
  const located = await imageNamesPlace(input).catch(() => { throw refuse(); });
  if (!located) return input;
  const { data, stripped } = await stripImageMetadataPreservingOrientation(input);
  if (!stripped) throw refuse();
  return data;
}

async function withoutImageLocation(sourcePath, outPath) {
  const source = await readFile(sourcePath);
  const data = await pictureWithoutLocation(source);
  if (data === source) return sourcePath;
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, data, { mode: 0o600 });
  return outPath;
}

/**
 * The file to share: `sourcePath` as it is, or a clean copy at `outPath` when the file can name a place.
 * It rejects rather than hand on a file it cannot check. `kind` is what `sharedMediaKind` names.
 */
export const withoutLocation = (sourcePath, outPath, { kind, signal } = {}) => (
  kind === 'image' ? withoutImageLocation(sourcePath, outPath) : withoutLocationTag(sourcePath, outPath, { kind, signal })
);
