// Runs the LoRA loader's Python contracts: exact parity with recorded peft output
// and the refusal paths. Needs torch, diffusers and safetensors; no peft, no network.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython({ modules: ['torch', 'safetensors', 'diffusers.loaders.lora_pipeline'] });

describe.skipIf(!python)('lora_utils.py', () => {
  it('targets the production module', () => {
    expect(existsSync(join(import.meta.dirname, './lora_utils.py'))).toBe(true);
  });

  it('reproduces peft exactly and leaves nothing behind on a rejected adapter', () => {
    expect(() => execFileSync(python, [join(import.meta.dirname, './lora_utils_test.py')],
      { timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});
