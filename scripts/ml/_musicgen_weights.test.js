// Run the owned PyTorch ZIP checkpoint reader's contract (_musicgen_weights_test.py).
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython({ modules: ['numpy'] });
const contract = fileURLToPath(new URL('./_musicgen_weights_test.py', import.meta.url));

it.skipIf(!python)('reads PyTorch ZIP checkpoints and refuses unsafe ones without torch', () => {
  expect(() => execFileSync(python, [contract], {
    timeout: PY_SUBPROCESS_TIMEOUT_MS,
    stdio: 'pipe',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })).not.toThrow();
}, PY_TEST_TIMEOUT_MS);
