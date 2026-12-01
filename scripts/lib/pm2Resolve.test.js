import { afterEach, describe, expect, it, vi } from 'vitest';

const KEYS = ['PM2_DISABLE_VERSION_CHECK', 'PM2_DISCRETE_MODE'];

const importResolver = async () => {
  vi.resetModules();
  await import('./pm2Resolve.js');
};

describe('PM2 privacy env', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('sets both variables on import', async () => {
    for (const key of KEYS) vi.stubEnv(key, undefined);
    await importResolver();
    expect(KEYS.map((key) => process.env[key])).toEqual(['true', 'true']);
  });

  it('never overrides a value the user exported', async () => {
    vi.stubEnv(KEYS[0], '');
    vi.stubEnv(KEYS[1], 'custom');
    await importResolver();
    expect(KEYS.map((key) => process.env[key])).toEqual(['', 'custom']);
  });
});
