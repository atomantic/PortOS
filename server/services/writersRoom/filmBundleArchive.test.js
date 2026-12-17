import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createZip } from '../../lib/zipWriter.js';
import { readFilmBundleArchive, writeFilmBundleArchive } from './filmBundleArchive.js';

const bytes = Buffer.from('fictional image');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const manifest = () => ({ format: 'portos.film.bundle', version: 1, project: { title: 'Fictional film' }, catalog: [], assets: [
  { area: 'images', filename: 'shot.png', sha256, size: bytes.length, provenance: { prompt: 'fictional prompt' } },
] });

describe('Film bundle archive envelope', () => {
  it('retains exact referenced bytes and provenance', () => {
    const zip = writeFilmBundleArchive(manifest(), new Map([[sha256, bytes]]));
    const result = readFilmBundleArchive(zip);
    expect(result.manifest).toEqual(manifest());
    expect(result.bytesByHash.get(sha256)).toEqual(bytes);
  });
  it('rejects unsafe paths, duplicate references, tampered bytes and stray members', () => {
    expect(() => writeFilmBundleArchive({ ...manifest(), assets: [{ ...manifest().assets[0], filename: '../shot.png' }] }, new Map([[sha256, bytes]]))).toThrow();
    expect(() => writeFilmBundleArchive({ ...manifest(), assets: [{ ...manifest().assets[0], filename: 'CON.png' }] }, new Map([[sha256, bytes]]))).toThrow();
    expect(() => writeFilmBundleArchive({ ...manifest(), assets: [...manifest().assets, ...manifest().assets] }, new Map([[sha256, bytes]]))).toThrow();
    expect(() => readFilmBundleArchive(createZip([{ name: 'manifest.json', data: JSON.stringify(manifest()) }, { name: `assets/${sha256}`, data: 'tampered' }]))).toThrow();
    expect(() => readFilmBundleArchive(createZip([{ name: '../escape', data: 'bad' }]))).toThrow();
  });
});
