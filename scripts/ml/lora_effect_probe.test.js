// test-memo: never — interpreter availability alone cannot prove NumPy ran.
// Exercises lora_effect_probe.py via its synthetic-safetensors Python unit suite.
// All 42 check() assertions require NumPy; CI provisions it via the ctc-venv step.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const numpyPython = resolveTestPython({ modules: ['numpy'] });
// ci.yml sets CI_EXPECT_NUMPY_PYTHON after provisioning a numpy venv: fail instead of silently skipping lora_effect_probe_test.py.
if (process.env.CI_EXPECT_NUMPY_PYTHON === 'true' && !numpyPython) {
  throw new Error('no numpy-capable Python resolved but this CI job expected one (see the numpy venv step in ci.yml)');
}

describe.skipIf(!numpyPython)('LoRA effect probe Python unit tests', () => {
  // Literal path reference: the CI test planner (path-contract index) selects this
  // suite for edits to the Python module only when a test names it.
  it('targets the production module', () => {
    expect(existsSync(join(import.meta.dirname, './lora_effect_probe.py'))).toBe(true);
  });

  it('runs all 42 synthetic safetensors probe checks with numpy', () => {
    const output = execFileSync(numpyPython, [join(import.meta.dirname, './lora_effect_probe_test.py')], {
      encoding: 'utf8',
      timeout: PY_SUBPROCESS_TIMEOUT_MS,
      stdio: 'pipe',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    expect(output).not.toMatch(/^SKIP:/m);
  }, PY_TEST_TIMEOUT_MS);
});
