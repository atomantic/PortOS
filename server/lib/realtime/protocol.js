// Engine.IO v4 and Socket.IO v5 packet codecs shared by the owned realtime server and its browser client.
//
// Wire format only: no transports, timers or sockets, and no imports, so the
// browser bundle can load it beside client.js. Behavior follows engine.io-parser
// 5.2.3 and socket.io-parser 4.2.7 (MIT, notice in LICENSE.socket.io), which
// older PortOS peers still run, with these hardening differences:
// - binary reconstruction requires an integer placeholder index and never
//   assigns through an inherited `__proto__` setter;
// - the attachment count is bounded by `maxAttachments` (upstream default 10);
// - every decode failure throws or yields ERROR_PACKET, which callers turn into
//   a closed connection rather than an uncaught exception.

export const ENGINE_PROTOCOL = 4;
export const SOCKET_PROTOCOL = 5;

// Engine.IO packet type names → their one-character wire prefix.
const ENGINE_TYPES = Object.freeze({ open: '0', close: '1', ping: '2', pong: '3', message: '4', upgrade: '5', noop: '6' });
const ENGINE_TYPES_REVERSE = Object.freeze(Object.fromEntries(Object.entries(ENGINE_TYPES).map(([name, code]) => [code, name])));

export const ERROR_PACKET = Object.freeze({ type: 'error', data: 'parser error' });

// The polling payload separator: ASCII record separator (0x1e).
export const PAYLOAD_SEPARATOR = String.fromCharCode(30);

export const PacketType = Object.freeze({
  CONNECT: 0,
  DISCONNECT: 1,
  EVENT: 2,
  ACK: 3,
  CONNECT_ERROR: 4,
  BINARY_EVENT: 5,
  BINARY_ACK: 6,
});

// Event names with a local meaning on one side or the other; a peer cannot
// emit them and local code cannot send them.
export const RESERVED_EVENTS = Object.freeze(['connect', 'connect_error', 'disconnect', 'disconnecting', 'newListener', 'removeListener']);
const RESERVED_SET = new Set(RESERVED_EVENTS);
export const isReservedEvent = (name) => RESERVED_SET.has(name);

export const DEFAULT_MAX_ATTACHMENTS = 10;

const NodeBuffer = typeof globalThis.Buffer === 'function' ? globalThis.Buffer : null;
const hasBlob = typeof Blob === 'function';
const hasFile = typeof File === 'function';

export const isBinary = (value) => value instanceof ArrayBuffer
  || ArrayBuffer.isView(value)
  || (hasBlob && value instanceof Blob)
  || (hasFile && value instanceof File);

const hasOwn = (object, key) => Object.hasOwn(object, key);

// Assign without invoking an inherited `__proto__` setter (JSON.parse creates
// `__proto__` as an ordinary own key; a plain `obj[key] = v` would reparent obj).
const setOwn = (object, key, value) => {
  if (key === '__proto__') {
    Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    object[key] = value;
  }
};

// --- base64 (Buffer when present, otherwise btoa/atob in bounded chunks) ---

const toUint8 = (data) => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

export const encodeBase64 = (data) => {
  const bytes = toUint8(data);
  if (NodeBuffer) return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
};

// Returns an ArrayBuffer (browser) or a Buffer (Node).
const decodeBase64 = (text) => {
  if (NodeBuffer) return NodeBuffer.from(text, 'base64');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
};

// Present received binary in the shape the receiving side asked for:
// 'nodebuffer' (Node default), 'arraybuffer' (browser default) or 'blob'.
export const mapBinary = (data, binaryType) => {
  if (binaryType === 'blob') return hasBlob && data instanceof Blob ? data : new Blob([data]);
  if (binaryType === 'arraybuffer' || !NodeBuffer) {
    if (data instanceof ArrayBuffer) return data;
    const view = toUint8(data);
    return view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
      ? view.buffer
      : view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
  }
  if (NodeBuffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return NodeBuffer.from(data);
  const view = toUint8(data);
  return NodeBuffer.from(view.buffer, view.byteOffset, view.byteLength);
};

// --- Engine.IO ---

// Encode one Engine.IO packet. Binary data goes out raw when the transport
// carries binary frames, otherwise as `b` + base64. A Blob must already have
// been read into an ArrayBuffer when `supportsBinary` is false.
export const encodeEnginePacket = ({ type, data }, supportsBinary) => {
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data) || (hasBlob && data instanceof Blob)) {
    if (supportsBinary) return data;
    if (hasBlob && data instanceof Blob) throw new TypeError('Blob data must be read before base64 encoding');
    return `b${encodeBase64(data)}`;
  }
  return ENGINE_TYPES[type] + (data || '');
};

export const decodeEnginePacket = (encoded, binaryType) => {
  if (typeof encoded !== 'string') return { type: 'message', data: mapBinary(encoded, binaryType) };
  const code = encoded.charAt(0);
  if (code === 'b') return { type: 'message', data: mapBinary(decodeBase64(encoded.substring(1)), binaryType) };
  const type = hasOwn(ENGINE_TYPES_REVERSE, code) ? ENGINE_TYPES_REVERSE[code] : null;
  if (!type) return ERROR_PACKET;
  return encoded.length > 1 ? { type, data: encoded.substring(1) } : { type };
};

// HTTP long-polling payload: packets joined by the record separator, binary
// always base64 (v4 polling bodies are text only).
export const encodeEnginePayload = (packets) => packets.map((packet) => encodeEnginePacket(packet, false)).join(PAYLOAD_SEPARATOR);

export const decodeEnginePayload = (payload, binaryType) => {
  const packets = [];
  for (const encoded of payload.split(PAYLOAD_SEPARATOR)) {
    const packet = decodeEnginePacket(encoded, binaryType);
    packets.push(packet);
    if (packet.type === 'error') break;
  }
  return packets;
};

// --- Socket.IO ---

export const hasBinary = (value, toJSONCalled = false) => {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => hasBinary(item));
  if (isBinary(value)) return true;
  if (typeof value.toJSON === 'function' && !toJSONCalled) return hasBinary(value.toJSON(), true);
  for (const key in value) {
    if (hasOwn(value, key) && hasBinary(value[key])) return true;
  }
  return false;
};

const deconstruct = (data, buffers, toJSONCalled = false) => {
  if (!data) return data;
  if (isBinary(data)) {
    buffers.push(data);
    return { _placeholder: true, num: buffers.length - 1 };
  }
  if (Array.isArray(data)) return data.map((item) => deconstruct(item, buffers));
  if (typeof data === 'object' && !(data instanceof Date)) {
    if (typeof data.toJSON === 'function' && !toJSONCalled) return deconstruct(data.toJSON(), buffers, true);
    const copy = {};
    for (const key in data) {
      if (hasOwn(data, key)) setOwn(copy, key, deconstruct(data[key], buffers));
    }
    return copy;
  }
  return data;
};

const isPlaceholder = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && value._placeholder === true;

const reconstruct = (data, buffers) => {
  if (!data || typeof data !== 'object') return data;
  if (isPlaceholder(data)) {
    if (Number.isInteger(data.num) && data.num >= 0 && data.num < buffers.length) return buffers[data.num];
    throw new Error('illegal attachments');
  }
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) data[i] = reconstruct(data[i], buffers);
    return data;
  }
  for (const key in data) {
    if (hasOwn(data, key)) {
      const value = data[key];
      const next = reconstruct(value, buffers);
      if (next !== value) setOwn(data, key, next);
    }
  }
  return data;
};

const encodeAsString = (packet, replacer) => {
  let out = String(packet.type);
  if (packet.type === PacketType.BINARY_EVENT || packet.type === PacketType.BINARY_ACK) out += `${packet.attachments}-`;
  if (packet.nsp && packet.nsp !== '/') out += `${packet.nsp},`;
  if (packet.id != null) out += packet.id;
  if (packet.data != null) out += JSON.stringify(packet.data, replacer);
  return out;
};

// Encode a Socket.IO packet into the Engine.IO messages that carry it: one
// string, followed by one binary message per attachment for a binary packet.
export const encodeSocketPacket = (packet, replacer) => {
  if ((packet.type === PacketType.EVENT || packet.type === PacketType.ACK) && hasBinary(packet.data)) {
    const buffers = [];
    const data = deconstruct(packet.data, buffers);
    const head = encodeAsString({
      type: packet.type === PacketType.EVENT ? PacketType.BINARY_EVENT : PacketType.BINARY_ACK,
      nsp: packet.nsp,
      id: packet.id,
      data,
      attachments: buffers.length,
    }, replacer);
    return [head, ...buffers];
  }
  return [encodeAsString(packet, replacer)];
};

const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';

const isPayloadValid = (type, payload) => {
  switch (type) {
    case PacketType.CONNECT:
      return isPlainObject(payload);
    case PacketType.DISCONNECT:
      return payload === undefined;
    case PacketType.CONNECT_ERROR:
      return typeof payload === 'string' || isPlainObject(payload);
    case PacketType.EVENT:
    case PacketType.BINARY_EVENT:
      return Array.isArray(payload)
        && (typeof payload[0] === 'number' || (typeof payload[0] === 'string' && !RESERVED_SET.has(payload[0])));
    case PacketType.ACK:
    case PacketType.BINARY_ACK:
      return Array.isArray(payload);
    default:
      return false;
  }
};

// socket.io-parser treats any character `c` with `Number(c) == c` as a digit,
// which (for one character) is every character whose Number() is not NaN:
// the digits and whitespace. Kept so ack ids parse exactly as peers emit them.
const isLooseDigit = (char) => !Number.isNaN(Number(char));

const decodeString = (str, maxAttachments, reviver) => {
  let i = 0;
  const type = Number(str.charAt(0));
  if (!Object.values(PacketType).includes(type)) throw new Error(`unknown packet type ${type}`);
  const packet = { type };

  if (type === PacketType.BINARY_EVENT || type === PacketType.BINARY_ACK) {
    const start = i + 1;
    while (str.charAt(++i) !== '-' && i !== str.length) { /* scan to the attachment separator */ }
    const count = str.substring(start, i);
    if (Number.isNaN(Number(count)) || str.charAt(i) !== '-') throw new Error('Illegal attachments');
    const attachments = Number(count);
    if (!Number.isInteger(attachments) || attachments < 1) throw new Error('Illegal attachments');
    if (attachments > maxAttachments) throw new Error('too many attachments');
    packet.attachments = attachments;
  }

  if (str.charAt(i + 1) === '/') {
    const start = i + 1;
    while (++i) {
      if (str.charAt(i) === ',' || i === str.length) break;
    }
    packet.nsp = str.substring(start, i);
  } else {
    packet.nsp = '/';
  }

  const next = str.charAt(i + 1);
  if (next !== '' && isLooseDigit(next)) {
    const start = i + 1;
    while (++i) {
      if (!isLooseDigit(str.charAt(i))) {
        --i;
        break;
      }
      if (i === str.length) break;
    }
    packet.id = Number(str.substring(start, i + 1));
  }

  if (str.charAt(++i)) {
    let payload;
    try {
      payload = JSON.parse(str.substring(i), reviver);
    } catch {
      payload = false;
    }
    if (!isPayloadValid(type, payload)) throw new Error('invalid payload');
    packet.data = payload;
  }
  return packet;
};

// A stateful decoder for one connection: feed it each Engine.IO message; it
// returns the completed Socket.IO packet, or null while a binary packet still
// waits for attachments. Protocol violations throw; the caller closes the
// connection. Never reuse a decoder after it throws.
export const createSocketDecoder = ({ maxAttachments = DEFAULT_MAX_ATTACHMENTS, maxAttachmentBytes = Infinity, reviver } = {}) => {
  let pending = null;
  return {
    add(message) {
      if (typeof message === 'string') {
        if (pending) throw new Error('got plaintext data when reconstructing a packet');
        const packet = decodeString(message, maxAttachments, reviver);
        if (packet.type === PacketType.BINARY_EVENT || packet.type === PacketType.BINARY_ACK) {
          packet.type = packet.type === PacketType.BINARY_EVENT ? PacketType.EVENT : PacketType.ACK;
          pending = { packet, buffers: [], bytes: 0 };
          return null;
        }
        return packet;
      }
      if (isBinary(message)) {
        if (!pending) throw new Error('got binary data when not reconstructing a packet');
        const bytes = pending.bytes + (message.byteLength ?? message.size);
        if (bytes > maxAttachmentBytes) throw new Error('too many attachment bytes');
        pending.bytes = bytes;
        pending.buffers.push(message);
        if (pending.buffers.length < pending.packet.attachments) return null;
        const { packet, buffers } = pending;
        pending = null;
        packet.data = reconstruct(packet.data, buffers);
        delete packet.attachments;
        return packet;
      }
      throw new Error(`Unknown type: ${typeof message}`);
    },
    destroy() {
      pending = null;
    },
  };
};
