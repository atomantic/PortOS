// Exercise the dependency pins in _musicgen_dependencies.py through the generate_musicgen.py CLI.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const python = resolveTestPython();
const contract = fileURLToPath(new URL('./_musicgen_dependencies_test.py', import.meta.url));

it.skipIf(!python)('loads a shipped MusicGen model and its dependencies from pinned snapshots', () => {
  expect(() => execFileSync(python, [contract], {
    timeout: PY_SUBPROCESS_TIMEOUT_MS,
    stdio: 'pipe',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })).not.toThrow();
}, PY_TEST_TIMEOUT_MS);
