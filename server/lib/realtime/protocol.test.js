import { describe, expect, it } from 'vitest';
import {
  createSocketDecoder,
  decodeEnginePacket,
  decodeEnginePayload,
  encodeEnginePacket,
  encodeEnginePayload,
  encodeSocketPacket,
  ERROR_PACKET,
  PacketType,
  PAYLOAD_SEPARATOR,
} from './protocol.js';

// Wire-format cases the parity matrix (parity.test.js) cannot see from the
// outside: exact encodings and the decoder's hardening against hostile input.

describe('Engine.IO packets', () => {
  it('uses the 0x1e record separator and base64 for binary in polling payloads', () => {
    expect(PAYLOAD_SEPARATOR.charCodeAt(0)).toBe(30);
    const payload = encodeEnginePayload([{ type: 'message', data: 'hi' }, { type: 'message', data: Buffer.from([1, 2, 3]) }, { type: 'ping' }]);
    expect(payload).toBe(`4hi${String.fromCharCode(30)}bAQID${String.fromCharCode(30)}2`);
    const decoded = decodeEnginePayload(payload, 'nodebuffer');
    expect(decoded[0]).toEqual({ type: 'message', data: 'hi' });
    expect([...decoded[1].data]).toEqual([1, 2, 3]);
    expect(decoded[2]).toEqual({ type: 'ping' });
  });

  it('sends binary raw on a binary transport and maps it to the requested type', () => {
    const bytes = new Uint8Array([9, 8]);
    expect(encodeEnginePacket({ type: 'message', data: bytes }, true)).toBe(bytes);
    expect(decodeEnginePacket(Buffer.from([9, 8]), 'arraybuffer')).toEqual({ type: 'message', data: new Uint8Array([9, 8]).buffer });
  });

  it('turns an unknown type into the error packet and stops decoding the payload', () => {
    expect(decodeEnginePacket('9', 'nodebuffer')).toBe(ERROR_PACKET);
    expect(decodeEnginePayload(`4a${String.fromCharCode(30)}x${String.fromCharCode(30)}4b`, 'nodebuffer')).toEqual([{ type: 'message', data: 'a' }, ERROR_PACKET]);
  });
});

describe('Socket.IO packets', () => {
  it('encodes namespaces, ack ids and binary attachments like socket.io-parser', () => {
    expect(encodeSocketPacket({ type: PacketType.EVENT, nsp: '/admin', id: 12, data: ['e', 1] })).toEqual(['2/admin,12["e",1]']);
    const buffer = Buffer.from([1]);
    expect(encodeSocketPacket({ type: PacketType.ACK, nsp: '/', id: 3, data: [{ file: buffer }] }))
      .toEqual(['61-3[{"file":{"_placeholder":true,"num":0}}]', buffer]);
  });

  it('decodes a binary event once every attachment has arrived', () => {
    const decoder = createSocketDecoder();
    expect(decoder.add('52-/x,7["e",{"_placeholder":true,"num":1},{"_placeholder":true,"num":0}]')).toBeNull();
    expect(decoder.add(Buffer.from([1]))).toBeNull();
    const packet = decoder.add(Buffer.from([2]));
    expect(packet).toMatchObject({ type: PacketType.EVENT, nsp: '/x', id: 7 });
    expect(packet.data.map((part) => (Buffer.isBuffer(part) ? [...part] : part))).toEqual(['e', [2], [1]]);
  });

  it('clears pending attachments and their byte count on destroy', () => {
    const decoder = createSocketDecoder({ maxAttachmentBytes: 2 });
    const frame = '52-["sample",{"_placeholder":true,"num":0},{"_placeholder":true,"num":1}]';
    decoder.add(frame);
    decoder.add(Buffer.from([1, 2]));
    decoder.destroy();
    expect(() => decoder.add(Buffer.from([3]))).toThrow('got binary data when not reconstructing a packet');
    decoder.add(frame);
    decoder.add(Buffer.from([4]));
    expect(decoder.add(Buffer.from([5])).data).toEqual(['sample', Buffer.from([4]), Buffer.from([5])]);
  });

  it('never assigns an attachment through __proto__', () => {
    const decoder = createSocketDecoder();
    decoder.add('51-["e",{"__proto__":{"_placeholder":true,"num":0}}]');
    const packet = decoder.add(Buffer.from([5]));
    const payload = packet.data[1];
    expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
    expect([...Object.getOwnPropertyDescriptor(payload, '__proto__').value]).toEqual([5]);
    expect({}.num).toBeUndefined();
  });

  it.each([
    ['a non-integer placeholder index', '51-["e",{"_placeholder":true,"num":0.5}]', 'illegal attachments'],
    ['an out-of-range placeholder index', '51-["e",{"_placeholder":true,"num":1}]', 'illegal attachments'],
  ])('rejects %s', (_label, header, message) => {
    const decoder = createSocketDecoder();
    decoder.add(header);
    expect(() => decoder.add(Buffer.from([0]))).toThrow(message);
  });

  it.each([
    ['more attachments than the bound', '511-["e"]', 'too many attachments'],
    ['zero attachments', '50-["e"]', 'Illegal attachments'],
    ['an unknown packet type', '9', 'unknown packet type'],
    ['a reserved event name', '2["connect"]', 'invalid payload'],
    ['a DISCONNECT with a payload', '1{}', 'invalid payload'],
    ['unparsable JSON', '2["e"', 'invalid payload'],
  ])('rejects %s', (_label, text, message) => {
    expect(() => createSocketDecoder().add(text)).toThrow(message);
  });

  it('honours a configured attachment bound', () => {
    expect(() => createSocketDecoder({ maxAttachments: 2 }).add('53-["e"]')).toThrow('too many attachments');
  });

  it('refuses text while reconstructing and binary when not', () => {
    const decoder = createSocketDecoder();
    expect(() => decoder.add(Buffer.from([1]))).toThrow('got binary data when not reconstructing a packet');
    decoder.add('51-["e",{"_placeholder":true,"num":0}]');
    expect(() => decoder.add('2["e"]')).toThrow('got plaintext data when reconstructing a packet');
  });
});
