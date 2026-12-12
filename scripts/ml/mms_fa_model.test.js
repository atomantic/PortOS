// test-memo: never — interpreter availability alone cannot prove torch ran.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython({ modules: ['torch'] }) ?? resolveTestPython();
describe.skipIf(!python)('owned MMS_FA Python model', () => {
  it('targets the production module', () => {
    expect(existsSync(fileURLToPath(new URL('./mms_fa_model.py', import.meta.url)))).toBe(true);
  });

  it('runs the model differential and checkpoint-format checks', () => {
    const output = execFileSync(python, [fileURLToPath(new URL('./mms_fa_model_test.py', import.meta.url))], {
      timeout: PY_SUBPROCESS_TIMEOUT_MS, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (output) console.log(output.trim());
  }, PY_TEST_TIMEOUT_MS);
});
