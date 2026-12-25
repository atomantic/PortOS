// test-memo: never — interpreter availability alone cannot prove torch ran.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython({ modules: ['torch'] }) ?? resolveTestPython();
describe.skipIf(!python)('owned MMS_FA Python model', () => {
  it('targets the production module', () => {
    expect(existsSync(join(import.meta.dirname, './mms_fa_model.py'))).toBe(true);
  });

  it('runs the model differential and checkpoint-format checks', () => {
    const output = execFileSync(python, [join(import.meta.dirname, './mms_fa_model_test.py')], {
      timeout: PY_SUBPROCESS_TIMEOUT_MS, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (output) console.log(output.trim());
  }, PY_TEST_TIMEOUT_MS);
});
