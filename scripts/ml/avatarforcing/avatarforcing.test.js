// test-memo: never — interpreter availability alone cannot prove NumPy ran.
// Runs the AvatarForcing Python unittest files (test_audio_io.py, test_weights.py, test_motion.py,
// test_wav2vec2.py) through a numpy-capable interpreter. The torch-dependent files skip themselves,
// so this needs neither torch nor the network.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveTestPython, PY_TEST_TIMEOUT_MS, PY_SUBPROCESS_TIMEOUT_MS } from '../../../server/lib/testHelper.js';

const numpyPython = resolveTestPython({ modules: ['numpy'] });
// ci.yml sets CI_EXPECT_NUMPY_PYTHON after provisioning a numpy venv: fail instead of silently skipping test_audio_io.py.
if (process.env.CI_EXPECT_NUMPY_PYTHON === 'true' && !numpyPython) {
  throw new Error('no numpy-capable Python resolved but this CI job expected one (see the numpy venv step in ci.yml)');
}
const dir = fileURLToPath(new URL('.', import.meta.url));
describe.skipIf(!numpyPython)('AvatarForcing Python unit tests', () => {
  // Literal path references let the CI test planner select this suite for edits to the Python modules.
  it('targets the production modules', () => {
    for (const name of ['audio_io.py', 'weights.py', 'motion.py', 'wav2vec2.py']) expect(existsSync(`${dir}${name}`), name).toBe(true);
  });

  it('passes test_audio_io.py, test_weights.py, test_motion.py and test_wav2vec2.py', () => {
    expect(() => execFileSync(numpyPython, ['-B', '-m', 'unittest', 'discover', '-s', dir],
      { timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});
