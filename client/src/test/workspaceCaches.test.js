// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createTestPhaseDiagnostics } from '../../../lib/testPhaseDiagnostics.js';
import { checkDevCacheIsolation, checkWorkspaceCacheIsolation } from '../../../scripts/lib/workspaceCacheFixture.js';

describe('checkout-owned client Vite caches with shared dependencies', () => {
  // This integration test owns two cold Vitest launches and a separate reuse
  // launch. Give startup and cancellation headroom beyond the DOM test budget.
  it('client vitest.config.js keeps concurrent publications separate and reuses its owned cache', async ({ signal, task, onTestFailed }) => {
    expect(task.file.projectName).toBe('capture');
    await checkWorkspaceCacheIsolation('client', 'vitest.config.js', 'vitest', expect, signal, {
      phase: createTestPhaseDiagnostics(onTestFailed),
    });
  }, 45_000);

  it('npm and PM2 resolve real dev configs relative to each checkout without config-bundle scratch', async ({ signal }) => {
    await checkDevCacheIsolation(expect, signal);
  });
});
