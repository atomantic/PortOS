/**
 * Make a checkpoint's separate MTP head (the speculative-decoding layer) loadable by oMLX.
 *
 * Qwen3.5 norm weights are stored centered on 0 upstream and on 1 in MLX checkpoints. oMLX decides the scale from the
 * backbone and applies it to the head, so a backbone already on MLX's scale leaves an upstream-scale head one too low
 * in every norm: it loads, answers correctly and has nearly every draft rejected, which is slower than no head at all.
 * oMLX also looks for the head only in the shard index when there is one.
 */
import { open, rename, rm } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { atomicWrite } from '../lib/fileCore.js';
import { readJSONFile } from '../lib/jsonIo.js';
import { readSafetensorsHeader } from '../lib/safetensors.js';

const HEAD_FILE = 'mtp.safetensors';
const INDEX_FILE = 'model.safetensors.index.json';
const HEAD_KEY = /^mtp\./;

const float = new Float32Array(1);
const bits = new Uint32Array(float.buffer);

/** Add 1 to every bfloat16 in `buffer`, in place, rounding to nearest even. */
export function addOneToBfloat16(buffer) {
  for (let at = 0; at < buffer.length; at += 2) {
    bits[0] = buffer.readUInt16LE(at) << 16;
    float[0] += 1;
    const low = bits[0] & 0xffff;
    const high = bits[0] >>> 16;
    buffer.writeUInt16LE(low > 0x8000 || (low === 0x8000 && (high & 1)) ? high + 1 : high, at);
  }
  return buffer;
}

/**
 * Rewrite the head's norms at MLX's scale. The converted file says `format: mlx`, so a second call changes nothing.
 * @returns {Promise<number>} how many tensors changed
 */
async function rescaleHeadNorms(path) {
  const header = await readSafetensorsHeader(path);
  if (!header) throw new Error('The MTP weights file is not readable.');
  if (header.__metadata__?.format === 'mlx') return 0;
  const norms = Object.entries(header).filter(([name, tensor]) => HEAD_KEY.test(name) && tensor.shape.length === 1);
  const unsupported = norms.find(([, tensor]) => tensor.dtype !== 'BF16');
  if (unsupported) throw new Error(`MTP tensor ${unsupported[0]} is ${unsupported[1].dtype}, not BF16.`);

  const json = Buffer.from(JSON.stringify({ ...header, __metadata__: { ...header.__metadata__, format: 'mlx' } }));
  // The format aligns the data section to 8 bytes with trailing spaces.
  const body = Buffer.concat([json, Buffer.alloc((8 - (json.length % 8)) % 8, ' ')]);
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(body.length));
  const source = await open(path, 'r');
  const sourceLength = Buffer.alloc(8);
  await source.read(sourceLength, 0, 8, 0).finally(() => source.close());
  const sourceData = 8 + Number(sourceLength.readBigUInt64LE());
  const data = 8 + body.length;

  const next = `${path}.converting`;
  try {
    const out = await open(next, 'w');
    await out.write(Buffer.concat([length, body])).finally(() => out.close());
    await pipeline(createReadStream(path, { start: sourceData }), createWriteStream(next, { flags: 'r+', start: data }));
    const file = await open(next, 'r+');
    try {
      for (const [, { data_offsets: [from, to] }] of norms) {
        const tensor = Buffer.alloc(to - from);
        await file.read(tensor, 0, tensor.length, data + from);
        await file.write(addOneToBfloat16(tensor), 0, tensor.length, data + from);
      }
    } finally {
      await file.close();
    }
    await rename(next, path);
  } catch (err) {
    await rm(next, { force: true });
    throw err;
  }
  return norms.length;
}

/** List the head in the shard index, where oMLX looks for it. A single-file checkpoint has no index and needs none. */
async function indexHead(dir) {
  const path = join(dir, INDEX_FILE);
  const index = await readJSONFile(path, null, { strict: true });
  if (!index) return;
  const header = await readSafetensorsHeader(join(dir, HEAD_FILE));
  const weights = Object.fromEntries(Object.keys(header).filter((name) => HEAD_KEY.test(name)).map((name) => [name, HEAD_FILE]));
  await atomicWrite(path, { ...index, weight_map: { ...index.weight_map, ...weights } });
}

export async function prepareOmlxMtpHead(dir) {
  const changed = await rescaleHeadNorms(join(dir, HEAD_FILE));
  await indexHead(dir);
  return changed;
}
