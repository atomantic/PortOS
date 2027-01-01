import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSafetensorsHeader } from '../lib/safetensors.js';
import { addOneToBfloat16, prepareOmlxMtpHead } from './omlxMtpHead.js';

const bf16 = (...values) => {
  const view = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => view.writeFloatLE(value, i * 4));
  return Buffer.concat(values.map((_, i) => view.subarray(i * 4 + 2, i * 4 + 4)));
};
const values = (buffer) => Array.from({ length: buffer.length / 2 }, (_, i) => Buffer.concat([Buffer.alloc(2), buffer.subarray(i * 2, i * 2 + 2)]).readFloatLE());

function safetensors(tensors, format = 'pt') {
  let at = 0;
  const header = { __metadata__: { format } };
  for (const [name, { shape, data, dtype = 'BF16' }] of Object.entries(tensors)) header[name] = { dtype, shape, data_offsets: [at, at += data.length] };
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([length, json, ...Object.values(tensors).map(({ data }) => data)]);
}
async function tensor(path, name) {
  const file = await readFile(path);
  const start = 8 + Number(file.readBigUInt64LE());
  const [from, to] = (await readSafetensorsHeader(path))[name].data_offsets;
  return values(file.subarray(start + from, start + to));
}

describe('oMLX MTP head preparation', () => {
  let dir;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'portos-mtp-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const head = () => join(dir, 'mtp.safetensors');
  const write = () => writeFile(head(), safetensors({
    'mtp.fc.weight': { shape: [1, 2], data: bf16(0.5, -2) },
    'mtp.norm.weight': { shape: [3], data: bf16(-0.5, 0, 1.5) },
  }));

  it('moves every norm to MLX scale once and leaves the matrices alone', async () => {
    await write();
    expect(await prepareOmlxMtpHead(dir)).toBe(1);
    expect(await tensor(head(), 'mtp.norm.weight')).toEqual([0.5, 1, 2.5]);
    expect(await tensor(head(), 'mtp.fc.weight')).toEqual([0.5, -2]);
    expect(await prepareOmlxMtpHead(dir)).toBe(0);
    expect(await tensor(head(), 'mtp.norm.weight')).toEqual([0.5, 1, 2.5]);
  });

  it('lists the head in a sharded checkpoint index and keeps the other entries', async () => {
    await write();
    const index = join(dir, 'model.safetensors.index.json');
    await writeFile(index, JSON.stringify({ metadata: { total_size: 9 }, weight_map: { 'model.a': 'model-1.safetensors' } }));
    await prepareOmlxMtpHead(dir);
    expect(JSON.parse(await readFile(index, 'utf8'))).toEqual({
      metadata: { total_size: 9 },
      weight_map: { 'model.a': 'model-1.safetensors', 'mtp.fc.weight': 'mtp.safetensors', 'mtp.norm.weight': 'mtp.safetensors' },
    });
  });

  it('refuses a norm format it cannot rescale and keeps the published file', async () => {
    const original = safetensors({ 'mtp.norm.weight': { shape: [2], data: Buffer.alloc(8), dtype: 'F32' } });
    await writeFile(head(), original);
    await expect(prepareOmlxMtpHead(dir)).rejects.toThrow('not BF16');
    expect(await readFile(head())).toEqual(original);
  });

  it('rounds halves to even', () => {
    // 2^-8 is half of bfloat16's step at 1; 3 * 2^-8 is one and a half steps.
    expect(values(addOneToBfloat16(bf16(2 ** -8, 3 * 2 ** -8)))).toEqual([1, 1 + 2 ** -6]);
  });
});
