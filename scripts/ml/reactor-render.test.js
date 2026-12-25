import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveTestPython } from '../../server/lib/testHelper.js';

const python = resolveTestPython();
const testScript = join(import.meta.dirname, './reactor_render_test.py');

describe.skipIf(!python)('Reactor stream capture lifecycle', () => {
  it('captures decoder tails, rejects incomplete streams, and reaps cancelled encoders offline', () => {
    expect(() => execFileSync(python, [testScript], {
      encoding: 'utf8', timeout: 25_000, // Allow the offline suite to finish under a loaded Windows shard.
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      stdio: 'pipe',
    })).not.toThrow();
  });
});
