import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listZipEntries, parseNpy, readNpzArrays, readZipEntry } from './npzReader.js';

function makeNpy(dtype, shape, rawBytes) {
  const shapeStr = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(', ')})`;
  const dict = `{'descr': '${dtype}', 'fortran_order': False, 'shape': ${shapeStr}, }`;
  const padLen = (16 - ((10 + dict.length + 1) % 16)) % 16;
  const header = Buffer.from(`${dict}${' '.repeat(padLen)}\n`, 'latin1');
  const preamble = Buffer.alloc(10);
  preamble[0] = 0x93;
  preamble.write('NUMPY', 1, 'latin1');
  preamble[6] = 1;
  preamble[7] = 0;
  preamble.writeUInt16LE(header.length, 8);
  return Buffer.concat([preamble, header, rawBytes]);
}

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, compress = false } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const payload = compress ? deflateRawSync(data) : data;
    const method = compress ? 8 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    centrals.push(cdh, nameBuf);

    offset += 30 + nameBuf.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

describe('npzReader', () => {
  let dir;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-npz-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('parses float32, int32, and UTF-32 string NPY buffers', () => {
    const f32 = new Float32Array([1.5, -2.25, 3.0]);
    const parsedF32 = parseNpy(makeNpy('<f4', [3], Buffer.from(f32.buffer)));
    expect(parsedF32.shape).toEqual([3]);
    expect(Array.from(parsedF32.data)).toEqual([1.5, -2.25, 3.0]);

    const i32 = new Int32Array([10, 20, 30, 40]);
    const parsedI32 = parseNpy(makeNpy('<i4', [2, 2], Buffer.from(i32.buffer)));
    expect(parsedI32.shape).toEqual([2, 2]);
    expect(Array.from(parsedI32.data)).toEqual([10, 20, 30, 40]);

    // <U4 string array: ['hips', 'head']
    const strBuf = Buffer.alloc(2 * 4 * 4);
    ['hips', 'head'].forEach((s, idx) => {
      for (let c = 0; c < s.length; c++) {
        strBuf.writeUInt32LE(s.codePointAt(c), idx * 16 + c * 4);
      }
    });
    const parsedStr = parseNpy(makeNpy('<U4', [2], strBuf));
    expect(parsedStr.data).toEqual(['hips', 'head']);
  });

  it('reads selective entries from compressed and stored .npz archives', async () => {
    const f32 = new Float32Array([4.0, 5.0]);
    const skipped = Buffer.alloc(1024, 0xaa);
    const zipBuf = makeZip([
      { name: 'small.npy', data: makeNpy('<f4', [2], Buffer.from(f32.buffer)), compress: true },
      { name: 'huge_unused.npy', data: skipped, compress: false },
    ]);
    const npzPath = join(dir, 'sample.npz');
    await writeFile(npzPath, zipBuf);

    const entries = await listZipEntries(npzPath);
    expect(entries.has('small.npy')).toBe(true);
    expect(entries.has('huge_unused.npy')).toBe(true);

    const raw = await readZipEntry(npzPath, 'small.npy', entries);
    expect(raw.length).toBeGreaterThan(10);

    const arrays = await readNpzArrays(npzPath, ['small']);
    expect(Array.from(arrays.small.data)).toEqual([4.0, 5.0]);
  });
});
