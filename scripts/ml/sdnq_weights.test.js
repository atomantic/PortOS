// Runs the 4-bit FLUX.2 loader's Python contracts: exact parity with recorded sdnq
// output and the refusal paths. Needs torch and diffusers; no sdnq, no network.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython({ modules: ['torch', 'transformers', 'diffusers.loaders.lora_pipeline', 'accelerate', 'safetensors.torch', 'huggingface_hub', 'PIL'] });

describe.skipIf(!python)('sdnq_weights.py', () => {
  it('targets the production module', () => {
    expect(existsSync(join(import.meta.dirname, './sdnq_weights.py'))).toBe(true);
  });

  it('reproduces sdnq exactly, takes LoRAs and refuses a checkpoint it cannot read', () => {
    expect(() => execFileSync(python, [join(import.meta.dirname, './sdnq_weights_test.py')],
      { timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});
