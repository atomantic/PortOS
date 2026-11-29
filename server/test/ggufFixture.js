/**
 * Build small synthetic GGUF files for model-scan tests: metadata, a tensor table, zeroed weights and optional hidden bytes.
 */

const TYPE = { UINT32: 4, STRING: 8, ARRAY: 9 };

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => { const bytes = Buffer.from(s, 'utf8'); return Buffer.concat([u64(bytes.length), bytes]); };

function encodeValue(value) {
  if (typeof value === 'number') return Buffer.concat([u32(TYPE.UINT32), u32(value)]);
  if (typeof value === 'string') return Buffer.concat([u32(TYPE.STRING), str(value)]);
  if (Array.isArray(value)) {
    return Buffer.concat([u32(TYPE.ARRAY), u32(TYPE.STRING), u64(value.length), ...value.map(str)]);
  }
  throw new Error(`unsupported fixture value ${value}`);
}

/**
 * @param {{
 *   metadata?: Array<[string, number|string|string[]]>,
 *   tensors?: Array<{ name: string, dims: number[], type?: number }>,
 *   alignment?: number,
 *   slackFill?: number,
 *   trailing?: Buffer,
 * }} [options] `tensors` default to one 64-element F32 tensor; `slackFill`
 *   writes that byte into the padding before the weights; `trailing` is appended
 *   after the last tensor's aligned end.
 */
export function buildGguf({ metadata = [], tensors = [{ name: 'w', dims: [64] }], alignment = 32, slackFill = 0, trailing = null } = {}) {
  const kv = [['general.architecture', 'llama'], ...metadata];
  const header = [u32(0x46554747), u32(3), u64(tensors.length), u64(kv.length)];
  for (const [key, value] of kv) header.push(str(key), encodeValue(value));
  let offset = 0;
  const sizes = [];
  for (const tensor of tensors) {
    const type = tensor.type ?? 0;
    const bytes = tensor.dims.reduce((a, b) => a * b, 1) * (type === 0 ? 4 : 2);
    header.push(str(tensor.name), u32(tensor.dims.length), ...tensor.dims.map(u64), u32(type), u64(offset));
    sizes.push(bytes);
    offset += Math.ceil(bytes / alignment) * alignment;
  }
  const head = Buffer.concat(header);
  const dataStart = Math.ceil(head.length / alignment) * alignment;
  const slack = Buffer.alloc(dataStart - head.length, slackFill);
  const data = Buffer.alloc(offset);
  return Buffer.concat([head, slack, data, trailing ?? Buffer.alloc(0)]);
}
