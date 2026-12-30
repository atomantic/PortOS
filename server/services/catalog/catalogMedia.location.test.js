/** Catalog video and audio uploads reach the library without their filming location (#27873). Real ffmpeg. */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findFfmpeg, findFfprobe } from '../../lib/ffmpeg.js';
import { uploadIngredientMediaFile } from './catalogMedia.js';

const state = vi.hoisted(() => ({ noFfmpeg: false, noFfprobe: false }));
vi.mock('../catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable: vi.fn(async (id) => id) }));
vi.mock('../../lib/ffmpeg/discovery.js', async (original) => {
  const actual = await original();
  return { ...actual,
    findFfmpeg: (...args) => (state.noFfmpeg ? Promise.resolve(null) : actual.findFfmpeg(...args)),
    findFfprobe: (...args) => (state.noFfprobe ? Promise.resolve(null) : actual.findFfprobe(...args)),
  };
});

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();

describe.skipIf(!ffmpeg || !ffprobe)('catalog upload location stripping', () => {
  const fixtures = mkdtempSync(join(tmpdir(), 'portos-catalog-location-'));
  const make = (name, input, args = []) => {
    const path = join(fixtures, name);
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', input, ...args, '-metadata', 'location=+12.3456-045.6789/', '-y', path]);
    // ffmpeg writes no place into WAV; a sound recorder appends it as an iXML chunk.
    if (name.endsWith('.wav')) appendFileSync(path, '<BWFXML><LOCATION_NAME>12.3456</LOCATION_NAME></BWFXML>');
    return readFileSync(path);
  };
  const upload = async (bytes, mimeType) => {
    const persistFileFn = vi.fn(async (_bytes, _dir, ext) => `upload-example.${ext}`);
    const attachMediaFn = vi.fn(async (_id, mediaKey) => ({ mediaKey }));
    const media = await uploadIngredientMediaFile(
      { ingredientId: 'ing-example', dataBase64: bytes.toString('base64'), mimeType },
      { getIngredientFn: async () => ({ id: 'ing-example' }), persistFileFn, attachMediaFn },
    );
    return { media, persisted: persistFileFn.mock.calls[0]?.[0] };
  };

  beforeEach(() => { Object.assign(state, { noFfmpeg: false, noFfprobe: false }); });
  afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

  it.each([
    ['video/mp4', 'mp4'], ['video/quicktime', 'mov'], ['video/webm', 'webm'],
    ['audio/wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/ogg', 'ogg'], ['audio/flac', 'flac'], ['audio/x-m4a', 'm4a'],
  ])('strips the location from %s', async (mimeType, ext) => {
    const input = mimeType.startsWith('video') ? 'color=s=64x32:r=10:d=0.3' : 'sine=d=0.3';
    // MP4-family muxers otherwise pack the place into a binary box a byte search cannot see.
    const bytes = make(`located.${ext}`, input, ['mp4', 'm4a'].includes(ext) ? ['-movflags', 'use_metadata_tags'] : []);
    expect(bytes.includes('12.3456')).toBe(true);
    const { media, persisted } = await upload(bytes, mimeType);
    expect(persisted.includes('12.3456')).toBe(false);
    expect(media).toEqual({ mediaKey: `upload-example.${ext}` });
  });

  it('refuses a located file it cannot strip before anything is stored', async () => {
    const bytes = make('refused.wav', 'sine=d=0.3');
    state.noFfmpeg = true;
    await expect(upload(bytes, 'audio/wav')).rejects.toMatchObject({ code: 'FFMPEG_MISSING' });
  });

  it('reports a file whose location could be neither read nor removed', async () => {
    const bytes = make('unchecked.wav', 'sine=d=0.3');
    Object.assign(state, { noFfmpeg: true, noFfprobe: true });
    const { media, persisted } = await upload(bytes, 'audio/wav');
    expect(persisted.equals(bytes)).toBe(true);
    expect(media.importWarnings).toEqual([expect.stringContaining('could not be checked')]);
  });
});
