import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sglangUnsupportedReason } from './sglangQwenRecipe.js';
import { PORTS } from './ports.js';

describe('sglangUnsupportedReason', () => {
  it('points macOS at MTPLX / DSpark', () => {
    expect(sglangUnsupportedReason({ platform: 'darwin' })).toMatch(/MTPLX or llama\.cpp DSpark/);
  });

  it('says "could not read", never "no GPU", on an unknown probe', () => {
    const reason = sglangUnsupportedReason({ platform: 'linux', status: 'unknown' });
    expect(reason).toMatch(/could not read/i);
    expect(reason).not.toMatch(/^No NVIDIA GPU/);
  });

  it('names the vLLM path for a card the cookbook has no cell for', () => {
    const reason = sglangUnsupportedReason({
      platform: 'linux', status: 'available', gpus: [{ computeCap: '8.6', vramGb: 24 }],
    });
    expect(reason).toMatch(/local-llm-runtimes\.md#vllm-on-rtx-3090/);
  });

  it.each([
    { computeCap: '9.0', vramGb: 141 },
    { computeCap: '10.0', vramGb: 96 },
    { computeCap: '12.0', vramGb: 32 },
    { computeCap: '12.0', vramGb: 96 },
  ])('allows a supported card with compute capability $computeCap and $vramGb GB VRAM', (gpu) => {
    expect(sglangUnsupportedReason({
      platform: 'linux', status: 'available', gpus: [gpu],
    })).toBeNull();
  });

  it('refuses a host with no NVIDIA driver', () => {
    expect(sglangUnsupportedReason({ platform: 'linux', status: 'absent' })).toMatch(/No NVIDIA GPU/);
  });
});

describe('documented SGLang Compose recipe', () => {
  const doc = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '../../docs/features/local-llm-runtimes.md'), 'utf8')
    .replace(/\r\n/g, '\n');
  const section = doc.split('## SGLang on Hopper or Blackwell')[1]?.split('\n## ')[0];
  const yaml = section?.match(/```yaml\n([\s\S]*?)```/)?.[1];
  const command = yaml?.split('    command:\n')[1];
  const flags = [...(command ?? '').matchAll(/^ {6}- "([^"]*)"$/gm)].map((match) => match[1]);

  it('publishes on loopback only and listens on every container interface', () => {
    expect(yaml).toContain(`- "127.0.0.1:${PORTS.SGLANG_QWEN}:${PORTS.SGLANG_QWEN}"`);
    expect(yaml).not.toContain('network_mode: host');
    expect(flags[flags.indexOf('--host') + 1]).toBe('0.0.0.0');
    expect(flags[flags.indexOf('--port') + 1]).toBe(String(PORTS.SGLANG_QWEN));
  });

  it('uses the official local image and cached weights without restart or download credentials', () => {
    expect(yaml).toContain('image: lmsysorg/sglang:qwen38-27b');
    expect(yaml).toContain('restart: "no"');
    expect(yaml).toContain('pull_policy: never');
    expect(yaml).toContain('HF_HUB_OFFLINE=1');
    expect(yaml).not.toContain('HF_TOKEN');
  });

  it('keeps the verified H200 launch settings', () => {
    expect(yaml).toContain('ipc: host');
    expect(yaml).toContain('shm_size: "32g"');
    expect(yaml).toContain('driver: nvidia');
    expect(flags).toEqual([
      'serve',
      '--trust-remote-code',
      '--model-path', 'Qwen/Qwen3.8-27B-FP8',
      '--kv-cache-dtype', 'fp8_e4m3',
      '--mem-fraction-static', '0.85',
      '--attention-backend', 'flashinfer',
      '--chunked-prefill-size', '32768',
      '--max-prefill-tokens', '32768',
      '--tool-call-parser', 'qwen3_coder',
      '--reasoning-parser', 'qwen3',
      '--mamba-radix-cache-strategy', 'extra_buffer',
      '--mamba-ssm-dtype', 'float32',
      '--mamba-full-memory-ratio', '1.201',
      '--host', '0.0.0.0',
      '--port', String(PORTS.SGLANG_QWEN),
    ]);
  });
});
