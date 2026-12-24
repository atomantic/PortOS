import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PIPER_VOICES_HF_COMMIT,
  VOICE_MODEL_SHA256,
  WHISPER_HF_COMMIT,
  inspectVoiceAsset,
  inspectVoiceAssetAsync,
  isManagedVoiceAsset,
  isVoiceAssetUsable,
  pinnedVoiceModelSha256,
  piperVoiceBaseUrl,
  verifyVoiceAssetHashes,
  verifyVoiceModelSha256,
  voiceAssetReceiptPath,
  whisperModelUrl,
  writeVoiceAssetReceipt,
} from './modelAssets.js';
import { PIPER_VOICES } from '../../services/voice/piper-voices.js';

const CONFIG = JSON.stringify({ audio: { sample_rate: 22050 }, phoneme_id_map: { a: [14], '😀': [15] } });
const RETRAINED = JSON.stringify({ audio: { sample_rate: 22050 }, phoneme_id_map: { a: [14], 'aɪ': [161], 'aʊ': [162] } });

describe('voice model asset completion contract', () => {
  let dir;
  let onnx;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'voice-assets-'));
    onnx = join(dir, 'voice.onnx');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('refuses a Piper model whose sidecar is missing or not a real config', () => {
    expect(inspectVoiceAsset('piper', onnx).state).toBe('missing');
    writeFileSync(onnx, 'onnx-bytes');
    expect(inspectVoiceAsset('piper', onnx)).toMatchObject({ state: 'incomplete', reason: 'sidecar config missing' });
    writeFileSync(`${onnx}.json`, '{"audio":');
    expect(inspectVoiceAsset('piper', onnx).state).toBe('incomplete');
    writeFileSync(`${onnx}.json`, CONFIG);
    expect(inspectVoiceAsset('piper', onnx).state).toBe('unverified');
  });

  it('rejects a receipted multi-codepoint config before trusting receipt sizes', async () => {
    writeFileSync(onnx, 'onnx-bytes');
    writeFileSync(`${onnx}.json`, RETRAINED);
    const files = [['voice.onnx', 'onnx-bytes'], ['voice.onnx.json', RETRAINED]];
    writeFileSync(voiceAssetReceiptPath(onnx), JSON.stringify({
      version: 1, files: files.map(([name, bytes]) => ({
        name, size: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex'),
      })),
    }));
    expect(inspectVoiceAsset('piper', onnx)).toMatchObject({
      state: 'incomplete', reason: expect.stringMatching(/aɪ.*aʊ.*newer Piper runtime/),
    });
    await expect(writeVoiceAssetReceipt('piper', onnx)).rejects.toThrow('newer Piper runtime');
  });

  it('treats an empty primary file as incomplete, never usable', () => {
    writeFileSync(join(dir, 'ggml.bin'), '');
    const { state } = inspectVoiceAsset('whisper', join(dir, 'ggml.bin'));
    expect(state).toBe('incomplete');
    expect(isVoiceAssetUsable(state)).toBe(false);
  });

  it('keeps a receipted pair verified, then rejects it once a file is truncated', async () => {
    writeFileSync(onnx, 'onnx-bytes');
    writeFileSync(`${onnx}.json`, CONFIG);
    await writeVoiceAssetReceipt('piper', onnx);
    expect(inspectVoiceAsset('piper', onnx).state).toBe('verified');
    writeFileSync(onnx, 'onnx');
    expect(inspectVoiceAsset('piper', onnx)).toMatchObject({ state: 'incomplete', reason: 'voice.onnx does not match its receipt' });
  });

  it('catches a same-size replacement only on the hash pass the scripts run', async () => {
    writeFileSync(onnx, 'AAAAAAAAAA');
    writeFileSync(`${onnx}.json`, CONFIG);
    await writeVoiceAssetReceipt('piper', onnx);
    writeFileSync(onnx, 'BBBBBBBBBB');
    expect(inspectVoiceAsset('piper', onnx).state).toBe('verified');
    expect((await verifyVoiceAssetHashes('piper', onnx)).state).toBe('incomplete');
  });

  it('re-records a receipt over a stale one left by the previous install', async () => {
    writeFileSync(onnx, 'AAAA');
    writeFileSync(`${onnx}.json`, CONFIG);
    await writeVoiceAssetReceipt('piper', onnx);
    writeFileSync(onnx, 'a longer replacement');
    expect(inspectVoiceAsset('piper', onnx).state).toBe('incomplete');
    await writeVoiceAssetReceipt('piper', onnx);
    expect(inspectVoiceAsset('piper', onnx).state).toBe('verified');
    expect(JSON.parse(readFileSync(voiceAssetReceiptPath(onnx), 'utf8')).files).toHaveLength(2);
  });

  it('only treats files directly in the managed directory as the script\'s to replace', () => {
    mkdirSync(join(dir, 'voices'));
    expect(isManagedVoiceAsset(join(dir, 'voices', 'a.onnx'), join(dir, 'voices'))).toBe(true);
    expect(isManagedVoiceAsset(join(dir, 'mine', 'a.onnx'), join(dir, 'voices'))).toBe(false);
    expect(isManagedVoiceAsset(join(dir, 'voices', 'nested', 'a.onnx'), join(dir, 'voices'))).toBe(false);
  });

  it('keeps inspectVoiceAssetAsync in exact parity with inspectVoiceAsset across all states and edge cases', async () => {
    const assertParity = async (kind, path) => {
      const syncVerdict = inspectVoiceAsset(kind, path);
      const asyncVerdict = await inspectVoiceAssetAsync(kind, path);
      expect(asyncVerdict).toEqual(syncVerdict);
      return asyncVerdict;
    };

    // Empty/missing paths
    expect(await assertParity('piper', '')).toEqual({ state: 'missing', reason: 'primary file absent' });
    expect(await assertParity('piper', onnx)).toEqual({ state: 'missing', reason: 'primary file absent' });
    expect(await assertParity('whisper', join(dir, 'missing.bin'))).toEqual({ state: 'missing', reason: 'primary file absent' });

    // Directory at primary path must be incomplete, not missing
    const dirAsPrimary = join(dir, 'dir.onnx');
    mkdirSync(dirAsPrimary);
    expect(await assertParity('piper', dirAsPrimary)).toEqual({ state: 'incomplete', reason: 'primary file empty' });
    expect(await assertParity('whisper', dirAsPrimary)).toEqual({ state: 'incomplete', reason: 'primary file empty' });

    // Empty primary file
    writeFileSync(onnx, '');
    expect(await assertParity('piper', onnx)).toEqual({ state: 'incomplete', reason: 'primary file empty' });

    // Missing sidecar, non-regular (directory) sidecar, invalid JSON sidecar, incompatible multi-codepoint sidecar
    writeFileSync(onnx, 'onnx-bytes');
    expect(await assertParity('piper', onnx)).toEqual({ state: 'incomplete', reason: 'sidecar config missing' });
    mkdirSync(`${onnx}.json`);
    expect(await assertParity('piper', onnx)).toEqual({ state: 'incomplete', reason: 'sidecar config missing' });
    rmSync(`${onnx}.json`, { recursive: true, force: true });
    writeFileSync(`${onnx}.json`, '{"audio":');
    expect(await assertParity('piper', onnx)).toMatchObject({ state: 'incomplete' });
    writeFileSync(`${onnx}.json`, RETRAINED);
    expect(await assertParity('piper', onnx)).toMatchObject({ state: 'incomplete', reason: expect.stringMatching(/newer Piper runtime/) });

    // Unverified (no receipt)
    writeFileSync(`${onnx}.json`, CONFIG);
    expect(await assertParity('piper', onnx)).toEqual({ state: 'unverified', reason: 'no completion receipt' });

    // Corrupt receipt
    writeFileSync(voiceAssetReceiptPath(onnx), '{not-json');
    expect(await assertParity('piper', onnx)).toEqual({ state: 'incomplete', reason: 'completion receipt unreadable' });

    // Verified
    await writeVoiceAssetReceipt('piper', onnx);
    expect(await assertParity('piper', onnx)).toEqual({ state: 'verified', reason: '' });

    // Receipt size mismatch
    writeFileSync(onnx, 'truncated');
    expect(await assertParity('piper', onnx)).toEqual({ state: 'incomplete', reason: 'voice.onnx does not match its receipt' });

    // Whisper unverified and verified
    const whisperPath = join(dir, 'ggml.bin');
    writeFileSync(whisperPath, 'whisper-bytes');
    expect(await assertParity('whisper', whisperPath)).toEqual({ state: 'unverified', reason: 'no completion receipt' });
    await writeVoiceAssetReceipt('whisper', whisperPath);
    expect(await assertParity('whisper', whisperPath)).toEqual({ state: 'verified', reason: '' });

    // Unknown kind
    expect(() => inspectVoiceAsset('unknown', onnx)).toThrow('unknown voice asset kind: unknown');
    await expect(inspectVoiceAssetAsync('unknown', onnx)).rejects.toThrow('unknown voice asset kind: unknown');
  });

  it('rejects non-regular or missing Piper sidecars without calling readFile and preserves receipt validation', async () => {
    const mockStat = vi.fn();
    const mockReadFile = vi.fn();
    vi.resetModules();
    vi.doMock('node:fs/promises', () => ({ stat: mockStat, readFile: mockReadFile }));
    try {
      const { inspectVoiceAssetAsync: mockedInspect } = await import('./modelAssets.js');
      const primary = '/virtual/voice.onnx';
      const sidecar = `${primary}.json`;
      const receipt = `${primary}.portos-complete.json`;

      // Non-regular sidecar (e.g. named pipe / FIFO): must reject without opening/reading it.
      mockStat.mockImplementation(async (p) => {
        if (p === primary) return { isFile: () => true, size: 10 };
        if (p === sidecar) return { isFile: () => false, size: 0 };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      await expect(mockedInspect('piper', primary)).resolves.toEqual({
        state: 'incomplete',
        reason: 'sidecar config missing',
      });
      expect(mockReadFile).not.toHaveBeenCalled();

      // Missing sidecar: also must reject without calling readFile.
      mockStat.mockImplementation(async (p) => {
        if (p === primary) return { isFile: () => true, size: 10 };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      await expect(mockedInspect('piper', primary)).resolves.toEqual({
        state: 'incomplete',
        reason: 'sidecar config missing',
      });
      expect(mockReadFile).not.toHaveBeenCalled();

      // Regular sidecar with matching receipt: reads sidecar + receipt and returns verified.
      const receiptJson = JSON.stringify({
        version: 1,
        files: [
          { name: 'voice.onnx', size: 10 },
          { name: 'voice.onnx.json', size: Buffer.byteLength(CONFIG) },
        ],
      });
      mockStat.mockImplementation(async (p) => {
        if (p === primary) return { isFile: () => true, size: 10 };
        if (p === sidecar) return { isFile: () => true, size: Buffer.byteLength(CONFIG) };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      mockReadFile.mockImplementation(async (p) => {
        if (p === sidecar) return CONFIG;
        if (p === receipt) return receiptJson;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      await expect(mockedInspect('piper', primary)).resolves.toEqual({
        state: 'verified',
        reason: '',
      });
      expect(mockReadFile).toHaveBeenCalledWith(sidecar, 'utf8');
      expect(mockReadFile).toHaveBeenCalledWith(receipt, 'utf8');
    } finally {
      vi.doUnmock('fs/promises');
      vi.resetModules();
    }
  });
});

describe('verifyVoiceArchiveSha256', () => {
  it('pins digests for all 10 Piper release archives', async () => {
    const { PIPER_RELEASE_ARCHIVE_SHA256 } = await import('./modelAssets.js');
    expect(Object.keys(PIPER_RELEASE_ARCHIVE_SHA256)).toHaveLength(10);
    expect(Object.isFrozen(PIPER_RELEASE_ARCHIVE_SHA256)).toBe(true);
    for (const digest of Object.values(PIPER_RELEASE_ARCHIVE_SHA256)) expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts a match, rejects a mismatch and unknown names', async () => {
    const { verifyVoiceArchiveSha256 } = await import('./modelAssets.js');
    const archiveDir = mkdtempSync(join(tmpdir(), 'voice-archive-'));
    const file = join(archiveDir, 'a.tar.gz');
    writeFileSync(file, 'archive-ok');
    const good = createHash('sha256').update('archive-ok').digest('hex');
    await expect(verifyVoiceArchiveSha256('a.tar.gz', file, { 'a.tar.gz': good })).resolves.toBeUndefined();
    const table = { 'a.tar.gz': '0'.repeat(64) };
    await expect(verifyVoiceArchiveSha256('a.tar.gz', file, table)).rejects.toThrow(/mismatch/);
    await expect(verifyVoiceArchiveSha256('b.tar.gz', file, table)).rejects.toThrow(/no pinned sha256/);
    await expect(verifyVoiceArchiveSha256('toString', file, table)).rejects.toThrow(/no pinned sha256/);
    rmSync(archiveDir, { recursive: true, force: true });
  });
});

describe('pinned HuggingFace sources and catalog SHA-256 digests', () => {
  it('pins immutable 40-char commit SHAs for Whisper and Piper voice repos', () => {
    expect(WHISPER_HF_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    expect(PIPER_VOICES_HF_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    expect(whisperModelUrl('ggml-base.en.bin')).toBe(
      `https://huggingface.co/ggerganov/whisper.cpp/resolve/${WHISPER_HF_COMMIT}/ggml-base.en.bin`,
    );
    expect(whisperModelUrl('ggml-base.en-encoder.mlmodelc.zip')).toBe(
      `https://huggingface.co/ggerganov/whisper.cpp/resolve/${WHISPER_HF_COMMIT}/ggml-base.en-encoder.mlmodelc.zip`,
    );
    expect(piperVoiceBaseUrl('en_GB-jenny_dioco-medium')).toBe(
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_HF_COMMIT}/en/en_GB/jenny_dioco/medium`,
    );
    expect(piperVoiceBaseUrl('en_US-custom-speaker-high')).toBe(
      `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_HF_COMMIT}/en/en_US/custom-speaker/high`,
    );
    expect(() => whisperModelUrl('../etc/passwd')).toThrow(/invalid Whisper model filename/);
    expect(() => whisperModelUrl('')).toThrow(/invalid Whisper model filename/);
    expect(() => piperVoiceBaseUrl('en_US')).toThrow(/invalid Piper voice name/);
    expect(() => piperVoiceBaseUrl('en_US--high')).toThrow(/invalid Piper voice name/);
    expect(() => piperVoiceBaseUrl('../en_US-amy-medium')).toThrow(/invalid Piper voice name/);
  });

  it('pins valid SHA-256 digests for curated Whisper, CoreML, and all PIPER_VOICES catalog assets', () => {
    expect(Object.isFrozen(VOICE_MODEL_SHA256)).toBe(true);
    for (const digest of Object.values(VOICE_MODEL_SHA256)) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(pinnedVoiceModelSha256('ggml-base.en.bin')).toMatch(/^[0-9a-f]{64}$/);
    expect(pinnedVoiceModelSha256('ggml-large-v3-turbo.bin')).toMatch(/^[0-9a-f]{64}$/);
    expect(pinnedVoiceModelSha256('ggml-base.en-encoder.mlmodelc.zip')).toMatch(/^[0-9a-f]{64}$/);
    expect(pinnedVoiceModelSha256('ggml-large-v3-turbo-encoder.mlmodelc.zip')).toMatch(/^[0-9a-f]{64}$/);
    for (const voice of PIPER_VOICES) {
      expect(pinnedVoiceModelSha256(`${voice.id}.onnx`)).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(pinnedVoiceModelSha256('toString')).toBeNull();
  });

  it('verifies catalog matches, rejects mismatches, and skips custom user-named models', async () => {
    const modelDir = mkdtempSync(join(tmpdir(), 'voice-model-sha-'));
    try {
      const file = join(modelDir, 'ggml-base.en.bin');
      writeFileSync(file, 'model-bytes');
      const good = createHash('sha256').update('model-bytes').digest('hex');
      const table = { 'ggml-base.en.bin': good };

      await expect(verifyVoiceModelSha256('ggml-base.en.bin', file, table)).resolves.toEqual({
        verified: true,
        expected: good,
        actual: good,
      });
      await expect(verifyVoiceModelSha256('ggml-base.en.bin', file, { 'ggml-base.en.bin': '0'.repeat(64) }))
        .rejects.toThrow(/mismatch/);
      await expect(verifyVoiceModelSha256('ggml-custom.bin', file, table)).resolves.toEqual({
        verified: false,
        skipped: true,
      });
      await expect(verifyVoiceModelSha256('toString', file, table)).resolves.toEqual({
        verified: false,
        skipped: true,
      });
    } finally {
      rmSync(modelDir, { recursive: true, force: true });
    }
  });
});
