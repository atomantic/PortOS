/** Hand a picture, video or song to someone else without the place it was taken. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { ServerError } from '../errorHandler.js';
import { PLACE_TEXT, mediaNamesLocation, withoutLocationTag } from '../ffmpeg.js';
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

// sharp shows one EXIF and one XMP block, and only from before the pixels. It shows neither for a TIFF or a GIF. So the
// bytes are searched too: for every EXIF block, readable text that names a place, packed PNG text, and the position of
// the clip behind a motion photo.
const EXIF_START = /(?:^|Exif\0\0|eXIf|EXIF[\s\S]{4})(?=II\*\0|MM\0\*)/g;
const PACKED_PLACE = /raw profile type (?:exif|xmp|iptc|app1)|xml:com\.adobe\.xmp\0\x01|\xa9xyz[\s\S]{4}[+-]\d|location\.iso6709/i;
const IPTC_PLACE = /\x1c\x02[\x5a\x5c\x5f\x65]/; // city, street, state, country

async function imageNamesPlace(input) {
  const { default: sharp } = await import('sharp');
  const { exif, xmp, iptc } = await sharp(input).metadata();
  const text = input.toString('latin1');
  return Boolean((exif && exifNamesPlace(exif)) || (iptc && IPTC_PLACE.test(iptc.toString('latin1')))
    || PLACE_TEXT.test(`${xmp ?? ''}${text}`) || PACKED_PLACE.test(text)
    || [...text.matchAll(EXIF_START)].some(({ 0: marker, index }) => exifNamesPlace(input.subarray(index + marker.length))));
}

/** Whether a picture, video or song can name the place it was taken: true, false, or null when that cannot be checked. */
export const namesLocation = (path, kind) => (
  kind === 'image' ? readFile(path).then(imageNamesPlace).catch(() => null) : mediaNamesLocation(path)
);

/** The picture's bytes to share: `input` as it is, or a clean copy when it can name a place. Rejects when it cannot tell. */
export async function pictureWithoutLocation(input) {
  const refuse = () => new ServerError('PortOS cannot check this picture for the place it was taken, so it was not shared. Save it as JPEG or PNG and try again.', {
    status: 422, code: 'IMAGE_LOCATION_UNCHECKED',
  });
  const located = await imageNamesPlace(input).catch(() => { throw refuse(); });
  if (!located) return input;
  const { data, stripped } = await stripImageMetadataPreservingOrientation(input);
  // A second picture or a motion photo's clip behind the first picture keeps its own tags.
  if (!stripped || await imageNamesPlace(data)) throw refuse();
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
