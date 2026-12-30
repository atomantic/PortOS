// Run the ACE-Step stand-ins' contract (_acestep_shims_test.py).
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

// torch is only needed by the Normalize and audio transform tests, which skip without it.
const python = resolveTestPython({ modules: ['torch'] }) ?? resolveTestPython();
const contract = join(import.meta.dirname, './_acestep_shims_test.py');

it.skipIf(!python)('serves the omitted ACE-Step imports to acestep modules only', () => {
  expect(() => execFileSync(python, [contract], {
    timeout: PY_SUBPROCESS_TIMEOUT_MS,
    stdio: 'pipe',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })).not.toThrow();
}, PY_TEST_TIMEOUT_MS);
