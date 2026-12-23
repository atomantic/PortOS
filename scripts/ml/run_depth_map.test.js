// test-memo: never — interpreter availability alone cannot prove torch ran.
// Exercises run_depth_map.py's preprocessing, encoding and CLI round trip with a
// stand-in model. The checks need torch, so a torch-capable interpreter is preferred.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS, resolveTestPython } from '../../server/lib/testHelper.js';

const python = resolveTestPython({ modules: ['torch', 'numpy'] }) ?? resolveTestPython();

describe.skipIf(!python)('Depth Anything V2 runner', () => {
  // Literal path reference so the CI test planner selects this suite for edits to the runner.
  it('targets the production module', () => {
    expect(existsSync(fileURLToPath(new URL('./run_depth_map.py', import.meta.url)))).toBe(true);
  });

  it('passes its Python checks without downloading a model', () => {
    expect(() => execFileSync(python, [fileURLToPath(new URL('./run_depth_map_test.py', import.meta.url))],
      { timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});
