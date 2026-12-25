// Exercise the CLI contracts of generate_audioldm2.py and generate_acestep.py.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython();
const contract = join(import.meta.dirname, './music_model_revisions_test.py');

it.skipIf(!python)('passes shipped music revisions to the sidecars\' model loaders', () => {
  expect(() => execFileSync(python, [contract], {
    timeout: PY_SUBPROCESS_TIMEOUT_MS,
    stdio: 'pipe',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })).not.toThrow();
}, PY_TEST_TIMEOUT_MS);
