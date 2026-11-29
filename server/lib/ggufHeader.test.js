import { describe, expect, it } from 'vitest';
import { parseGgufHeader, ggufChatTemplates, ggmlTensorBytes } from './ggufHeader.js';
import { buildGguf } from '../test/ggufFixture.js';

describe('parseGgufHeader', () => {
  it('derives where the weights end and keeps chat templates in full', () => {
    const template = `{% for m in messages %}${'x'.repeat(2000)}{% endfor %}`;
    const file = buildGguf({
      metadata: [['tokenizer.chat_template', template], ['tokenizer.chat_template.tool_use', 'tools'], ['tokenizer.ggml.tokens', ['a', 'b', 'c']]],
      tensors: [{ name: 'a', dims: [10] }, { name: 'b', dims: [64] }],
    });
    const header = parseGgufHeader(file);
    expect(header.version).toBe(3);
    expect(header.tensorCount).toBe(2);
    expect(header.duplicateKeys).toEqual([]);
    expect(header.metadata['tokenizer.ggml.tokens']).toEqual({ arrayOf: 8, length: 3 });
    // a: 40 bytes padded to 64, b: 256 bytes → last tensor ends at 64 + 256.
    expect(header.expectedEnd).toBe(header.dataStart + 320);
    expect(header.alignedEnd).toBe(header.dataStart + 320);
    expect(header.expectedEnd).toBe(file.length);
    expect(ggufChatTemplates(header.metadata)).toEqual([
      { key: 'tokenizer.chat_template', text: template },
      { key: 'tokenizer.chat_template.tool_use', text: 'tools' },
    ]);
  });

  it('asks for more bytes when the prefix stops inside the header', () => {
    const file = buildGguf({ metadata: [['tokenizer.chat_template', 'y'.repeat(5000)]] });
    expect(() => parseGgufHeader(file.subarray(0, 100))).toThrow(expect.objectContaining({ code: 'GGUF_NEED_MORE' }));
    try {
      parseGgufHeader(file.subarray(0, 100));
    } catch (err) {
      expect(err.needed).toBeGreaterThan(100);
    }
  });

  it('reports duplicate keys and refuses non-GGUF bytes or absurd counts', () => {
    const header = parseGgufHeader(buildGguf({ metadata: [['general.name', 'one'], ['general.name', 'two']] }));
    expect(header.duplicateKeys).toEqual(['general.name']);
    expect(() => parseGgufHeader(Buffer.from('PK\x03\x04 not a model'))).toThrow(expect.objectContaining({ code: 'GGUF_MALFORMED' }));
    const huge = buildGguf();
    huge.writeBigUInt64LE(10n ** 9n, 16); // metadata count
    expect(() => parseGgufHeader(huge)).toThrow(expect.objectContaining({ code: 'GGUF_MALFORMED' }));
  });

  it('cannot derive the end when a tensor type has no known size', () => {
    const header = parseGgufHeader(buildGguf({ tensors: [{ name: 'w', dims: [64], type: 31 }] }));
    expect(header.expectedEnd).toBeNull();
    expect(header.unknownTensorTypes).toEqual([31]);
  });
});

describe('ggmlTensorBytes', () => {
  it('sizes block-quantized tensors from their block layout', () => {
    expect(ggmlTensorBytes(12, [4096, 4096])).toBe((4096 * 4096 / 256) * 144); // Q4_K
    expect(ggmlTensorBytes(8, [32])).toBe(34); // Q8_0
    expect(ggmlTensorBytes(8, [33])).toBeNull(); // not a whole number of blocks
    expect(ggmlTensorBytes(999, [32])).toBeNull();
  });
});
