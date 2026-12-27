// test-memo: never — interpreter availability alone cannot prove NumPy ran.
// Discovers test_audio_io.py, test_motion.py, test_tensor_file.py, test_wav2vec2.py and
// test_weights.py through a numpy-capable interpreter.
// Torch-dependent tests skip themselves, so this runs offline with NumPy alone.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../../server/lib/testHelper.js';

const numpyPython = resolveTestPython({ modules: ['numpy'] });
// ci.yml sets CI_EXPECT_NUMPY_PYTHON after provisioning a numpy venv: fail instead of silently skipping test_audio_io.py.
if (process.env.CI_EXPECT_NUMPY_PYTHON === 'true' && !numpyPython) {
  throw new Error('no numpy-capable Python resolved but this CI job expected one (see the numpy venv step in ci.yml)');
}
const dir = import.meta.dirname;
describe.skipIf(!numpyPython)('AvatarForcing Python unit tests', () => {
  // Literal path references let the CI test planner select this suite for edits to the Python modules.
  it('targets the production modules', () => {
    for (const name of ['audio_io.py', 'weights.py', 'motion.py', 'idle_anchor.py', 'stream.py', 'render.py', 'wav2vec2.py', 'tensor_file.py']) expect(existsSync(join(dir, name)), name).toBe(true);
  });

  it('passes the offline Python unit tests', () => {
    expect(() => execFileSync(numpyPython, ['-B', '-m', 'unittest', 'discover', '-s', dir],
      { timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});
