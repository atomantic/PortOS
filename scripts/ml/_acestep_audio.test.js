// Run the ACE-Step audio transforms' torchaudio parity tests (_acestep_audio_test.py).
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython({ modules: ['torch'] });
const contract = join(import.meta.dirname, './_acestep_audio_test.py');

it.skipIf(!python)('matches the torchaudio transforms ACE-Step was built on', () => {
  expect(() => execFileSync(python, [contract], {
    timeout: PY_SUBPROCESS_TIMEOUT_MS,
    stdio: 'pipe',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })).not.toThrow();
}, PY_TEST_TIMEOUT_MS);
