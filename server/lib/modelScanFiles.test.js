import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  ggufStructureFindings, trailingDataFindings, repoFileFindings, tokenizerConfigTemplates, summarizeScan, byteEntropy,
} from './modelScanFiles.js';
import { parseGgufHeader } from './ggufHeader.js';
import { buildGguf } from '../test/ggufFixture.js';

const tail = (file, header) => ({ fileSize: file.length, expectedEnd: header.expectedEnd, alignedEnd: header.alignedEnd, sample: file.subarray(header.expectedEnd), source: 'm.gguf' });

describe('trailingDataFindings', () => {
  it('finds nothing in a file that ends where its tensor table says', () => {
    const file = buildGguf();
    const header = parseGgufHeader(file);
    expect(trailingDataFindings(tail(file, header))).toEqual([]);
    expect(ggufStructureFindings(header, file.subarray(header.tensorInfoEnd, header.dataStart), { source: 'm.gguf' })).toEqual([]);
  });

  it('calls a small plain footer a warning and a program or random blob dangerous', () => {
    const footer = buildGguf({ trailing: Buffer.from('build: example-quantizer 1.0\n') });
    expect(trailingDataFindings(tail(footer, parseGgufHeader(footer)))).toEqual([
      expect.objectContaining({ severity: 'warn', code: 'gguf_trailing_data' }),
    ]);

    const program = buildGguf({ trailing: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]) });
    const [exe] = trailingDataFindings(tail(program, parseGgufHeader(program)));
    expect(exe).toMatchObject({ severity: 'danger' });
    expect(exe.message).toContain('Windows program');

    const blob = buildGguf({ trailing: randomBytes(8192) });
    const [random] = trailingDataFindings(tail(blob, parseGgufHeader(blob)));
    expect(random.severity).toBe('danger');
    expect(random.message).toContain('compressed or encrypted');
  });

  it('flags non-zero padding before the weights', () => {
    const file = buildGguf({ slackFill: 0x41 });
    const header = parseGgufHeader(file);
    expect(header.dataStart).toBeGreaterThan(header.tensorInfoEnd);
    expect(ggufStructureFindings(header, file.subarray(header.tensorInfoEnd, header.dataStart), { source: 'm.gguf' }))
      .toEqual([expect.objectContaining({ severity: 'danger', code: 'gguf_padding_data' })]);
  });
});

describe('repoFileFindings', () => {
  it('passes a GGUF-only repo and flags pickles, code, custom code and programs', () => {
    expect(repoFileFindings(['README.md', 'model.Q4_K_M.gguf', 'tokenizer.model', 'tokenizer.bin'])).toEqual([]);
    const findings = repoFileFindings(
      ['pytorch_model.bin', 'training_args.bin', 'modeling_x.py', 'setup.exe', 'run.sh', 'extra.zip'],
      { config: { auto_map: { AutoModel: 'modeling_x.X' } } },
    );
    expect(findings.map((f) => [f.code, f.severity])).toEqual([
      ['repo_executables', 'danger'],
      ['repo_pickle_files', 'warn'],
      ['repo_python_code', 'warn'],
      ['repo_custom_code', 'warn'],
      ['repo_native_or_shell', 'warn'],
      ['repo_archives', 'warn'],
    ]);
  });
});

describe('tokenizerConfigTemplates', () => {
  it('reads a single template or named variants', () => {
    expect(tokenizerConfigTemplates({ chat_template: 'a' })).toEqual([{ key: 'chat_template', text: 'a' }]);
    expect(tokenizerConfigTemplates({ chat_template: [{ name: 'default', template: 'b' }, { name: 'x' }] }))
      .toEqual([{ key: 'chat_template.default', text: 'b' }]);
    expect(tokenizerConfigTemplates(null)).toEqual([]);
  });
});

describe('summarizeScan', () => {
  it('takes the worst severity and never turns a failed scan into clean', () => {
    expect(summarizeScan([{ severity: 'info' }], { scannedCount: 2, errorCount: 0 })).toEqual({ verdict: 'clean', incomplete: false, counts: { danger: 0, warn: 0, info: 1 } });
    expect(summarizeScan([{ severity: 'warn' }, { severity: 'danger' }], { scannedCount: 1, errorCount: 1 }).verdict).toBe('danger');
    expect(summarizeScan([], { scannedCount: 1, errorCount: 1 })).toMatchObject({ verdict: 'partial', incomplete: true });
    expect(summarizeScan([], { scannedCount: 2, errorCount: 0, uncoveredCount: 1 })).toMatchObject({ verdict: 'partial', incomplete: true });
    expect(summarizeScan([{ severity: 'warn' }], { scannedCount: 1, errorCount: 1, uncoveredCount: 1 })).toMatchObject({ verdict: 'warn', incomplete: true });
    expect(summarizeScan([], { scannedCount: 0, errorCount: 2 }).verdict).toBe('error');
  });

  it('measures entropy in bits per byte', () => {
    expect(byteEntropy(Buffer.alloc(100))).toBe(0);
    expect(byteEntropy(randomBytes(65536))).toBeGreaterThan(7.9);
  });
});
