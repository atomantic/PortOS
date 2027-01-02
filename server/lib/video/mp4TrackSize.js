/** Read an MP4 or MOV video track's display size with bounded header reads and no decoder process. */
import { open } from 'node:fs/promises';

// Seek across media data even when moov follows mdat. A 16-byte extended header
// and the longer version-1 track header together take at most 112 bytes.
async function findBox(reader, parent, type, at = parent?.start) {
  while (parent && at + 8 <= parent.end && reader.remaining-- > 0) {
    const buffer = Buffer.alloc(Math.min(112, parent.end - at));
    const { bytesRead } = await reader.file.read(buffer, 0, buffer.length, at);
    if (bytesRead !== buffer.length) return null;
    const length = buffer.readUInt32BE(0);
    const header = length === 1 ? 16 : 8;
    if (bytesRead < header) return null;
    const size = length === 1 ? Number(buffer.readBigUInt64BE(8)) : length || parent.end - at;
    if (size < header || size > parent.end - at) return null;
    if (buffer.toString('latin1', 4, 8) === type) {
      return { start: at + header, end: at + size, data: buffer.subarray(header, size) };
    }
    at += size;
  }
  return null;
}

function trackSize(data, strictIdentity) {
  if (!data || data[0] > 1) return null;
  const offset = data[0] === 1 ? 12 : 0; // Wider time fields precede the matrix in version 1.
  if (data.length < offset + 84) return null;
  const rawWidth = data.readUInt32BE(offset + 76);
  const rawHeight = data.readUInt32BE(offset + 80);
  // Exact authored delivery must honor display geometry and orientation,
  // not merely decoded raster size. Refuse scaled, translated, mirrored,
  // rotated or projective track matrices, and fractional display dimensions.
  if (strictIdentity) {
    const identity = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
    if (rawWidth % 65536 || rawHeight % 65536
      || identity.some((value, i) => data.readInt32BE(offset + 40 + i * 4) !== value)) return null;
  }
  const width = Math.round(rawWidth / 65536);
  const height = Math.round(rawHeight / 65536);
  if (!width || !height) return null;
  // A phone's quarter-turn display matrix exchanges the two axes.
  const swap = data.readInt32BE(offset + 40) === 0 && data.readInt32BE(offset + 44) !== 0;
  return swap ? { width: height, height: width } : { width, height };
}

/** With strictIdentity, require an untransformed track and exact integral display dimensions. */
export async function readMp4TrackSize(path, { strictIdentity = false } = {}) {
  const file = await open(path, 'r');
  try {
    const reader = { file, remaining: 64 };
    const movie = await findBox(reader, { start: 0, end: (await file.stat()).size }, 'moov');
    for (let track = await findBox(reader, movie, 'trak'); track; track = await findBox(reader, movie, 'trak', track.end)) {
      const media = await findBox(reader, track, 'mdia');
      const handler = await findBox(reader, media, 'hdlr');
      if (handler?.data.toString('latin1', 8, 12) !== 'vide') continue;
      return trackSize((await findBox(reader, track, 'tkhd'))?.data, strictIdentity);
    }
    return null;
  } finally {
    await file.close();
  }
}
