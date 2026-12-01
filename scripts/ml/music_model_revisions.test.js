// Exercise the CLI contracts of generate_musicgen.py, generate_audioldm2.py and generate_acestep.py.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython();
const contract = fileURLToPath(new URL('./music_model_revisions_test.py', import.meta.url));

it.skipIf(!python)('passes shipped music revisions to the sidecars\' model loaders', () => {
  expect(() => execFileSync(python, [contract], {
    timeout: PY_SUBPROCESS_TIMEOUT_MS,
    stdio: 'pipe',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })).not.toThrow();
}, PY_TEST_TIMEOUT_MS);
