/** Parse and serialize self-contained GLB files with bounded accessors, shared by the browser and avatar importers. */
import { MAX_VOICE_RIG_BYTES } from '../voice/riggedAvatar.js';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_BIN = 0x004e4942; // 'BIN\0'

const COMPONENT_BYTES = Object.freeze({ 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 });
const ACCESSOR_SHAPES = Object.freeze({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 });

/**
 * Validate dense, bounded bufferViews and accessors so a small malformed GLB
 * cannot request huge allocations via inflated accessor counts or out-of-range offsets.
 */
export function validateBoundedAccessors(doc, binByteLength) {
  if (!Array.isArray(doc.buffers) || doc.buffers.length !== 1
    || !Number.isSafeInteger(doc.buffers[0]?.byteLength) || doc.buffers[0].byteLength <= 0
    || doc.buffers[0].byteLength > binByteLength) {
    throw new Error('GLB must contain one valid embedded buffer.');
  }
  if (!Array.isArray(doc.bufferViews) || !Array.isArray(doc.accessors)) {
    throw new Error('GLB is missing bufferViews or accessors.');
  }
  const declaredBufferLen = doc.buffers[0].byteLength;
  for (const bv of doc.bufferViews) {
    const offset = bv?.byteOffset ?? 0;
    if (bv?.buffer !== 0 || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(bv.byteLength) || bv.byteLength <= 0
      || offset + bv.byteLength > declaredBufferLen) {
      throw new Error('Invalid embedded buffer view.');
    }
  }
  for (const acc of doc.accessors) {
    const component = COMPONENT_BYTES[acc?.componentType];
    const shape = ACCESSOR_SHAPES[acc?.type];
    const viewIndex = acc?.bufferView;
    const bv = Number.isSafeInteger(viewIndex) && viewIndex >= 0 ? doc.bufferViews[viewIndex] : null;
    if (!Number.isInteger(component) || !Number.isInteger(shape) || !bv || acc.sparse || !Number.isSafeInteger(acc.count) || acc.count <= 0) {
      throw new Error('GLB requires dense, bounded accessors.');
    }
    const element = acc.type.startsWith('MAT')
      ? Math.ceil((Math.sqrt(shape) * component) / 4) * 4 * Math.sqrt(shape)
      : component * shape;
    const stride = bv.byteStride ?? element;
    const offset = acc.byteOffset ?? 0;
    if (!Number.isSafeInteger(stride) || stride < element
      || !Number.isSafeInteger(offset) || offset < 0
      || offset + stride * (acc.count - 1) + element > bv.byteLength) {
      throw new Error('GLB accessor exceeds its embedded buffer.');
    }
  }
}

/**
 * Read a GLB's JSON document and refuse anything that is not one self-contained
 * file: a bad header, a malformed chunk, or any external, data or blob URI.
 * Accessors are not checked; `parseGlb` does that for callers that read them.
 */
export function readGlbDocument(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 20 || bytes.byteLength > MAX_VOICE_RIG_BYTES) {
    throw new Error('GLB file is empty or exceeds the 128 MiB limit.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== GLB_VERSION) {
    throw new Error('Expected a binary glTF 2.0 (.glb) file.');
  }
  const declaredLen = view.getUint32(8, true);
  if (declaredLen !== bytes.byteLength) {
    throw new Error('Truncated or corrupt GLB header length.');
  }
  const jsonLen = view.getUint32(12, true);
  const jsonType = view.getUint32(16, true);
  const jsonEnd = 20 + jsonLen;
  if (jsonType !== CHUNK_JSON || jsonLen % 4 !== 0 || jsonEnd > bytes.byteLength) {
    throw new Error('Invalid GLB JSON chunk.');
  }

  let doc;
  try {
    doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, jsonEnd)).trimEnd());
  } catch {
    throw new Error('Invalid JSON in GLB header.');
  }
  if (!doc || typeof doc !== 'object' || doc.asset?.version !== '2.0') {
    throw new Error('Expected glTF asset version 2.0.');
  }

  // Reject any URI references (external files, data URIs, blob URIs).
  const queue = [doc];
  while (queue.length) {
    const item = queue.pop();
    if (!item || typeof item !== 'object') continue;
    if (Object.hasOwn(item, 'uri')) {
      throw new Error('GLB must embed all buffers and textures with no external URI references.');
    }
    for (const val of Object.values(item)) {
      if (val && typeof val === 'object') queue.push(val);
    }
  }

  if (jsonEnd + 8 > bytes.byteLength) {
    throw new Error('GLB must contain an embedded binary chunk.');
  }
  const binLen = view.getUint32(jsonEnd, true);
  const binType = view.getUint32(jsonEnd + 4, true);
  if (binType !== CHUNK_BIN || binLen % 4 !== 0 || jsonEnd + 8 + binLen !== bytes.byteLength) {
    throw new Error('Invalid GLB binary chunk.');
  }
  const declaredBufLen = doc.buffers?.[0]?.byteLength;
  if (!Number.isSafeInteger(declaredBufLen) || declaredBufLen <= 0 || declaredBufLen > binLen || binLen - declaredBufLen > 3) {
    throw new Error('GLB buffer byteLength does not match embedded binary chunk.');
  }
  if (!Array.isArray(doc.meshes) || doc.meshes.length === 0 || !Array.isArray(doc.nodes)) {
    throw new Error('GLB contains no mesh data.');
  }
  return { doc, buffer: bytes.subarray(jsonEnd + 8, jsonEnd + 8 + declaredBufLen) };
}

/**
 * Parse and security-validate a binary glTF 2.0 (.glb) buffer.
 * Rejects external/data/blob URIs, malformed chunks, and unbounded accessors
 * before any downstream inspection or allocation.
 */
export function parseGlb(input) {
  const { doc, buffer } = readGlbDocument(input);
  const bin = buffer.slice();
  validateBoundedAccessors(doc, bin.byteLength);

  return { doc, bin };
}

/**
 * Read one dense accessor of a parsed GLB in place: `{ count, read(row, column) }`,
 * or null when it is missing or not of `type` and an `allowed` component type.
 * `bytes` is a DataView over `bin`. parseGlb has already bounded the range,
 * including interleaved data, so nothing is copied.
 */
export function readAccessor(doc, bytes, index, type, allowed) {
  const acc = Number.isInteger(index) ? doc.accessors[index] : null;
  if (acc?.type !== type || !allowed.includes(acc.componentType)) return null;
  const view = doc.bufferViews[acc.bufferView];
  const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const size = COMPONENT_BYTES[acc.componentType];
  const stride = view.byteStride ?? size * ACCESSOR_SHAPES[type];
  return {
    count: acc.count,
    read(row, column = 0) {
      const at = offset + row * stride + column * size;
      if (acc.componentType === 5126) return bytes.getFloat32(at, true);
      if (size === 4) return bytes.getUint32(at, true);
      return size === 2 ? bytes.getUint16(at, true) : bytes.getUint8(at);
    },
  };
}

/**
 * Serialize a glTF 2.0 document and embedded binary buffer back to a .glb Uint8Array.
 */
export function serializeGlb(doc, binBytes) {
  const bin = binBytes instanceof Uint8Array ? binBytes : new Uint8Array(binBytes || 0);
  const nextDoc = {
    ...doc,
    buffers: bin.byteLength > 0 ? [{ byteLength: bin.byteLength }] : (doc.buffers || []),
  };
  const jsonRaw = new TextEncoder().encode(JSON.stringify(nextDoc));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunkLen = jsonRaw.byteLength + jsonPad;

  const hasBin = bin.byteLength > 0;
  const binPad = hasBin ? (4 - (bin.byteLength % 4)) % 4 : 0;
  const binChunkLen = hasBin ? bin.byteLength + binPad : 0;

  const totalLen = 12 + 8 + jsonChunkLen + (hasBin ? 8 + binChunkLen : 0);
  if (totalLen > MAX_VOICE_RIG_BYTES) {
    throw new Error('Normalized GLB exceeds the 128 MiB size limit.');
  }
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLen, true);

  let offset = 12;
  view.setUint32(offset, jsonChunkLen, true);
  view.setUint32(offset + 4, CHUNK_JSON, true);
  offset += 8;
  out.set(jsonRaw, offset);
  out.fill(0x20, offset + jsonRaw.byteLength, offset + jsonChunkLen);
  offset += jsonChunkLen;

  if (hasBin) {
    view.setUint32(offset, binChunkLen, true);
    view.setUint32(offset + 4, CHUNK_BIN, true);
    offset += 8;
    out.set(bin, offset);
  }
  return out;
}
