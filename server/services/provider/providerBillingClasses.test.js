import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'provider-billing-classes-test-'));

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));

const { getProviderBillingClasses, declareProviderBillingClass, rememberProviderBillingClasses } = await import('./providerBillingClasses.js');

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

// A paid-plan harness pointed at a model server on this machine, configured
// only through the harness's own base-URL variable (no runtime marker).
const localHarness = { id: 'claude-local-tui', type: 'tui', command: 'claude', envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' } };
const paidHarness = { id: 'claude-code', type: 'cli', command: 'claude' };

describe('provider billing classes', () => {
  beforeEach(() => {
    rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_DATA_ROOT, { recursive: true });
  });

  it('classifies a paid-plan harness running a local model as free with no plan family', async () => {
    expect(await getProviderBillingClasses([localHarness, paidHarness])).toEqual({
      'claude-local-tui': { free: true, family: null },
      'claude-code': { free: false, family: 'claude' },
    });
  });

  it('keeps a deleted provider classified from its last saved configuration', async () => {
    await rememberProviderBillingClasses([localHarness, paidHarness]);
    expect(await getProviderBillingClasses([paidHarness])).toEqual({
      'claude-local-tui': { free: true, family: null },
      'claude-code': { free: false, family: 'claude' },
    });
  });

  it('lets the live configuration win over a remembered class', async () => {
    await rememberProviderBillingClasses([{ ...localHarness, envVars: {} }]);
    expect((await getProviderBillingClasses([localHarness]))['claude-local-tui']).toEqual({ free: true, family: null });
  });

  it('records the owner’s class for a provider that is no longer configured', async () => {
    expect(await declareProviderBillingClass('claude-gone-tui', { free: true }, [paidHarness]))
      .toEqual({ providerId: 'claude-gone-tui', free: true, family: null });
    expect((await getProviderBillingClasses([paidHarness]))['claude-gone-tui']).toEqual({ free: true, family: null });

    await declareProviderBillingClass('claude-gone-tui', { free: false }, [paidHarness]);
    expect((await getProviderBillingClasses([paidHarness]))['claude-gone-tui']).toEqual({ free: false, family: 'claude' });
  });

  it('refuses to declare a class for a configured provider', async () => {
    await expect(declareProviderBillingClass('claude-code', { free: true }, [paidHarness]))
      .rejects.toMatchObject({ status: 409, code: 'PROVIDER_CONFIGURED' });
  });
});
