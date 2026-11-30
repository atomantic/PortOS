/**
 * Parse a GGUF file's header, metadata and tensor table from a byte prefix, without executing anything.
 *
 * The parser works on whatever prefix of the file the caller has read. When the
 * header runs past that prefix it throws a `GGUF_NEED_MORE` error carrying the
 * byte count it needs, so a caller reading over HTTP Range requests or from disk
 * can fetch a larger prefix and try again. It never reads tensor data.
 *
 * From the tensor table it derives where the weights must end. A runtime reads
 * exactly the byte ranges the table names, so bytes past that point (or non-zero
 * bytes in the padding before the weights) are never read by a loader, which is
 * what makes them a hiding place and what makes them detectable.
 *
 * Every count and length read from the file is untrusted, so each one is bounded
 * before it sizes a loop or an allocation.
 */

const GGUF_MAGIC = 0x46554747; // 'GGUF' little-endian
const DEFAULT_ALIGNMENT = 32;

// Bounds on attacker-controlled counts. Real files sit far below each one: the
// largest vocabularies are a few hundred thousand tokens and the largest models
// a few thousand tensors.
const MAX_KV_COUNT = 100_000;
const MAX_TENSOR_COUNT = 1_000_000;
const MAX_ARRAY_COUNT = 50_000_000;
const MAX_STRING_BYTES = 64 * 1024 * 1024;
const MAX_DIMS = 8;
const MAX_ARRAY_DEPTH = 4;
/** Largest header prefix a caller should ever fetch to finish parsing. */
export const GGUF_MAX_HEADER_BYTES = 256 * 1024 * 1024;

// Metadata strings are kept in full only where a check reads them (chat
// templates); everything else is truncated so a report stays small.
const KEPT_STRING_CHARS = 256;
const FULL_STRING_KEY_RE = /^tokenizer\.chat_template/;

// GGUF metadata value types.
const T = Object.freeze({
  UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6,
  BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12,
});
const FIXED_SIZE = new Map([
  [T.UINT8, 1], [T.INT8, 1], [T.BOOL, 1], [T.UINT16, 2], [T.INT16, 2],
  [T.UINT32, 4], [T.INT32, 4], [T.FLOAT32, 4], [T.UINT64, 8], [T.INT64, 8], [T.FLOAT64, 8],
]);

/**
 * ggml tensor types as [block size in elements, bytes per block], from ggml's
 * type traits. Retired ids (31-33, 36-38) are absent on purpose: a file naming
 * one has no size a current runtime would read, so its end cannot be derived.
 */
export const GGML_TYPE_SIZES = Object.freeze(new Map([
  [0, [1, 4]], // F32
  [1, [1, 2]], // F16
  [2, [32, 18]], // Q4_0
  [3, [32, 20]], // Q4_1
  [6, [32, 22]], // Q5_0
  [7, [32, 24]], // Q5_1
  [8, [32, 34]], // Q8_0
  [9, [32, 36]], // Q8_1
  [10, [256, 84]], // Q2_K
  [11, [256, 110]], // Q3_K
  [12, [256, 144]], // Q4_K
  [13, [256, 176]], // Q5_K
  [14, [256, 210]], // Q6_K
  [15, [256, 292]], // Q8_K
  [16, [256, 66]], // IQ2_XXS
  [17, [256, 74]], // IQ2_XS
  [18, [256, 98]], // IQ3_XXS
  [19, [256, 50]], // IQ1_S
  [20, [32, 18]], // IQ4_NL
  [21, [256, 110]], // IQ3_S
  [22, [256, 82]], // IQ2_S
  [23, [256, 136]], // IQ4_XS
  [24, [1, 1]], // I8
  [25, [1, 2]], // I16
  [26, [1, 4]], // I32
  [27, [1, 8]], // I64
  [28, [1, 8]], // F64
  [29, [256, 56]], // IQ1_M
  [30, [1, 2]], // BF16
  [34, [256, 54]], // TQ1_0
  [35, [256, 66]], // TQ2_0
  [39, [32, 17]], // MXFP4
  [40, [64, 36]], // NVFP4
  [41, [128, 18]], // Q1_0
  [42, [64, 18]], // Q2_0
]));

const alignUp = (value, alignment) => Math.ceil(value / alignment) * alignment;

const needMore = (needed) => Object.assign(
  new Error(`GGUF header extends past the ${needed} bytes read so far`),
  { code: 'GGUF_NEED_MORE', needed },
);

const malformed = (message) => Object.assign(new Error(message), { code: 'GGUF_MALFORMED' });

/** A bounds-checked little-endian cursor over the prefix. */
function createCursor(buf) {
  let pos = 0;
  const take = (n) => {
    if (pos + n > buf.length) throw needMore(pos + n);
    const at = pos;
    pos += n;
    return at;
  };
  const u64 = (label) => {
    const value = buf.readBigUInt64LE(take(8));
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed(`${label} is out of range`);
    return Number(value);
  };
  return {
    get pos() { return pos; },
    u32: () => buf.readUInt32LE(take(4)),
    u64,
    skip: (n) => { take(n); },
    string: (keepChars) => {
      const len = u64('string length');
      if (len > MAX_STRING_BYTES) throw malformed(`string of ${len} bytes exceeds the ${MAX_STRING_BYTES}-byte limit`);
      const at = take(len);
      if (keepChars === 0) return '';
      const end = keepChars == null ? at + len : Math.min(at + len, at + keepChars * 4);
      const text = buf.toString('utf8', at, end);
      return keepChars == null ? text : text.slice(0, keepChars);
    },
    scalar: (type) => {
      const size = FIXED_SIZE.get(type);
      const at = take(size);
      switch (type) {
        case T.UINT8: return buf.readUInt8(at);
        case T.INT8: return buf.readInt8(at);
        case T.BOOL: return buf.readUInt8(at) !== 0;
        case T.UINT16: return buf.readUInt16LE(at);
        case T.INT16: return buf.readInt16LE(at);
        case T.UINT32: return buf.readUInt32LE(at);
        case T.INT32: return buf.readInt32LE(at);
        case T.FLOAT32: return buf.readFloatLE(at);
        case T.FLOAT64: return buf.readDoubleLE(at);
        case T.UINT64: return Number(buf.readBigUInt64LE(at));
        default: return Number(buf.readBigInt64LE(at));
      }
    },
  };
}

// Arrays are summarized, never materialized: a vocabulary array holds hundreds
// of thousands of strings and no check needs them.
function readValue(cur, type, key, depth = 0) {
  if (FIXED_SIZE.has(type)) return cur.scalar(type);
  if (type === T.STRING) return cur.string(FULL_STRING_KEY_RE.test(key) ? null : KEPT_STRING_CHARS);
  if (type !== T.ARRAY) throw malformed(`metadata "${key}" has unknown value type ${type}`);
  if (depth >= MAX_ARRAY_DEPTH) throw malformed(`metadata "${key}" nests arrays too deeply`);
  const itemType = cur.u32();
  const count = cur.u64('array length');
  if (count > MAX_ARRAY_COUNT) throw malformed(`metadata "${key}" array of ${count} items exceeds the limit`);
  if (FIXED_SIZE.has(itemType)) {
    cur.skip(count * FIXED_SIZE.get(itemType));
  } else {
    for (let i = 0; i < count; i += 1) {
      if (itemType === T.STRING) cur.string(0);
      else readValue(cur, itemType, key, depth + 1);
    }
  }
  return { arrayOf: itemType, length: count };
}

/** Bytes one tensor occupies, or null for a type with no known size. */
export function ggmlTensorBytes(type, dims) {
  const size = GGML_TYPE_SIZES.get(type);
  if (!size) return null;
  const [blockSize, blockBytes] = size;
  const elements = dims.reduce((product, dim) => product * dim, 1);
  if (!Number.isSafeInteger(elements) || elements % blockSize !== 0) return null;
  return (elements / blockSize) * blockBytes;
}

/**
 * Parse the header from `buf`, a prefix of the file.
 *
 * @param {Buffer} buf
 * @returns {{
 *   version: number, tensorCount: number, kvCount: number,
 *   metadata: Record<string, unknown>, duplicateKeys: string[],
 *   alignment: number, tensorInfoEnd: number, dataStart: number,
 *   expectedEnd: number|null, alignedEnd: number|null,
 *   unknownTensorTypes: number[], misalignedTensors: number,
 * }}
 * `expectedEnd` is the absolute offset where the last tensor's bytes end, and
 * `alignedEnd` that offset rounded up to the alignment (writers pad after every
 * tensor). Both are null when a tensor's type has no known size.
 * @throws {Error} `code: 'GGUF_NEED_MORE'` (with `needed`) when `buf` is too short,
 *   `code: 'GGUF_MALFORMED'` when the bytes are not a readable GGUF header.
 */
export function parseGgufHeader(buf) {
  const cur = createCursor(buf);
  if (cur.u32() !== GGUF_MAGIC) throw malformed('not a GGUF file (bad magic)');
  const version = cur.u32();
  // Version 1 used 32-bit counts and has not been written since 2023.
  if (version < 2 || version > 3) throw malformed(`unsupported GGUF version ${version}`);
  const tensorCount = cur.u64('tensor count');
  const kvCount = cur.u64('metadata count');
  if (tensorCount > MAX_TENSOR_COUNT) throw malformed(`tensor count ${tensorCount} exceeds the limit`);
  if (kvCount > MAX_KV_COUNT) throw malformed(`metadata count ${kvCount} exceeds the limit`);

  const metadata = {};
  const seen = new Set();
  const duplicateKeys = [];
  for (let i = 0; i < kvCount; i += 1) {
    const key = cur.string(KEPT_STRING_CHARS * 4);
    const value = readValue(cur, cur.u32(), key);
    if (seen.has(key)) duplicateKeys.push(key);
    seen.add(key);
    metadata[key] = value;
  }

  const rawAlignment = metadata['general.alignment'];
  const alignment = Number.isSafeInteger(rawAlignment) && rawAlignment > 0 ? rawAlignment : DEFAULT_ALIGNMENT;

  let maxEnd = 0;
  let sizeKnown = true;
  let misalignedTensors = 0;
  const unknownTensorTypes = new Set();
  for (let i = 0; i < tensorCount; i += 1) {
    cur.string(0);
    const nDims = cur.u32();
    if (nDims > MAX_DIMS) throw malformed(`tensor ${i} has ${nDims} dimensions`);
    const dims = [];
    for (let d = 0; d < nDims; d += 1) dims.push(cur.u64('tensor dimension'));
    const type = cur.u32();
    const offset = cur.u64('tensor offset');
    if (offset % alignment !== 0) misalignedTensors += 1;
    const bytes = ggmlTensorBytes(type, dims);
    if (bytes == null) {
      sizeKnown = false;
      unknownTensorTypes.add(type);
      continue;
    }
    maxEnd = Math.max(maxEnd, offset + bytes);
  }

  const tensorInfoEnd = cur.pos;
  const dataStart = alignUp(tensorInfoEnd, alignment);
  return {
    version,
    tensorCount,
    kvCount,
    metadata,
    duplicateKeys,
    alignment,
    tensorInfoEnd,
    dataStart,
    expectedEnd: sizeKnown ? dataStart + maxEnd : null,
    alignedEnd: sizeKnown ? dataStart + alignUp(maxEnd, alignment) : null,
    unknownTensorTypes: [...unknownTensorTypes],
    misalignedTensors,
  };
}

/**
 * Every chat template stored in the metadata: the default one and any named
 * ones (`tokenizer.chat_template.<name>`, e.g. a tool-use variant).
 *
 * @param {Record<string, unknown>} metadata
 * @returns {Array<{ key: string, text: string }>}
 */
export function ggufChatTemplates(metadata) {
  return Object.entries(metadata || {})
    .filter(([key, value]) => FULL_STRING_KEY_RE.test(key) && typeof value === 'string' && value)
    .map(([key, text]) => ({ key, text }));
}
