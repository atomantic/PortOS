// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createTestPhaseDiagnostics } from '../../../lib/testPhaseDiagnostics.js';
import { checkDevCacheIsolation, checkWorkspaceCacheIsolation } from '../../../scripts/lib/workspaceCacheFixture.js';

describe('checkout-owned client Vite caches with shared dependencies', () => {
  // Two concurrent child processes publish cold caches, then a third checks reuse.
  it('client vitest.config.js keeps concurrent publications separate and reuses its owned cache', { timeout: 30_000 }, async ({ signal, task, onTestFailed }) => {
    expect(task.file.projectName).toBe('capture');
    await checkWorkspaceCacheIsolation('client', 'vitest.config.js', 'vitest', expect, signal, {
      phase: createTestPhaseDiagnostics(onTestFailed),
    });
  });

  it('npm and PM2 resolve real dev configs relative to each checkout without config-bundle scratch', async ({ signal }) => {
    await checkDevCacheIsolation(expect, signal);
  });
});
