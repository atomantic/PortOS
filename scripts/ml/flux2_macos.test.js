// Runs the weightless FLUX.2 revision-pinning contract checks (ast only; no torch, no network).
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython();
describe.skipIf(!python)('flux2_macos.py revision pinning contract', () => {
  it('targets the production modules', () => {
    expect(existsSync(join(import.meta.dirname, './flux2_macos.py'))).toBe(true);
    expect(existsSync(join(import.meta.dirname, './flux2_quantized.py'))).toBe(true);
  });

  it('forwards revision= to every Hub call and refuses unpinned remote ids', () => {
    expect(() => execFileSync(python, [join(import.meta.dirname, './flux2_macos_test.py')],
      { timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});

const torchPython = resolveTestPython({ modules: ['torch', 'transformers', 'diffusers.loaders.lora_pipeline', 'accelerate', 'safetensors.torch', 'huggingface_hub', 'PIL'] });
describe.skipIf(!torchPython)('flux2_macos.py int8 loader', () => {
  it('loads every tensor or refuses, matches the recorded quanto output and takes LoRAs', () => {
    expect(() => execFileSync(torchPython, [join(import.meta.dirname, './flux2_macos_int8_test.py')],
      { timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});
