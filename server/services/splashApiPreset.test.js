import { beforeEach, describe, expect, it, vi } from 'vitest';
import shippedProviders from '../../data.reference/providers.json' with { type: 'json' };
import { SPLASH_INKLING_ALIAS, SPLASH_MODEL, SPLASH_ORIGIN } from '../lib/splashRuntime.js';
import { getProviderById, updateProvider } from './provider/providers.js';
import { enableSplashApiPreset, isSplashApiPreset, splashPresetOffersInkling } from './splashApiPreset.js';

vi.mock('./provider/providers.js', () => ({ getProviderById: vi.fn(), updateProvider: vi.fn() }));

const shipped = shippedProviders.providers.splash;
const preset = (changes = {}) => ({
  id: 'splash', type: 'api', endpoint: `${SPLASH_ORIGIN}/v1`, models: [SPLASH_MODEL], enabled: false, ...changes,
});
const { port } = new URL(SPLASH_ORIGIN);

beforeEach(() => vi.resetAllMocks());

describe('isSplashApiPreset', () => {
  it('accepts the shipped preset', () => {
    expect(isSplashApiPreset(shipped)).toBe(true);
  });

  it.each(['127.0.0.1', 'localhost', '[::1]'])('accepts the %s loopback origin', (host) => {
    expect(isSplashApiPreset(preset({ endpoint: `http://${host}:${port}/v1/` }))).toBe(true);
  });

  it.each([
    ['another id', { id: 'splash-copy' }],
    ['a non-API type', { type: 'cli' }],
    ['an execution source provider', { executionSourceProviderId: 'other' }],
    ['a LAN host', { endpoint: `http://192.168.1.10:${port}/v1` }],
    ['a public host', { endpoint: `http://example.com:${port}/v1` }],
    ['a loopback-lookalike host', { endpoint: `http://127.0.0.1.example.com:${port}/v1` }],
    ['another scheme', { endpoint: `https://127.0.0.1:${port}/v1` }],
    ['another port', { endpoint: `http://127.0.0.1:${Number(port) + 1}/v1` }],
    ['another path', { endpoint: `${SPLASH_ORIGIN}/v1/admin` }],
    ['a query string', { endpoint: `${SPLASH_ORIGIN}/v1?key=value` }],
    ['a fragment', { endpoint: `${SPLASH_ORIGIN}/v1#part` }],
    ['a username', { endpoint: `http://user@127.0.0.1:${port}/v1` }],
    ['a password', { endpoint: `http://:secret@127.0.0.1:${port}/v1` }],
    ['an unparseable endpoint', { endpoint: 'not a url' }],
  ])('refuses %s', (_label, changes) => {
    expect(isSplashApiPreset(preset(changes))).toBe(false);
  });
});

describe('splashPresetOffersInkling', () => {
  const deny = { mode: 'deny', patterns: [SPLASH_MODEL] };

  it.each([
    ['the model is listed', {}, true],
    ['no catalog is listed', { models: [] }, true],
    ['it is the default model outside the catalog', { models: [SPLASH_INKLING_ALIAS], defaultModel: SPLASH_MODEL }, true],
    ['the catalog omits it', { models: [SPLASH_INKLING_ALIAS] }, false],
    ['the access policy denies it', { modelAccess: deny }, false],
    ['a configured model survives the access policy', { modelAccess: deny, defaultModel: SPLASH_MODEL }, true],
  ])('when %s', (_label, changes, offered) => {
    expect(splashPresetOffersInkling(preset(changes))).toBe(offered);
  });
});

describe('enableSplashApiPreset', () => {
  // Stand in for the store's locked write: the assertion sees the records as they are at write time.
  const storeHolds = (current) => updateProvider.mockImplementation(async (_id, changes, { assertCatalog }) => {
    assertCatalog(current ? [current] : []);
    return { ...current, ...changes };
  });

  it('enables an eligible disabled preset', async () => {
    getProviderById.mockResolvedValue(preset());
    storeHolds(preset());
    await expect(enableSplashApiPreset()).resolves.toMatchObject({ enabled: true });
    expect(updateProvider).toHaveBeenCalledExactlyOnceWith('splash', { enabled: true }, { assertCatalog: expect.any(Function) });
  });

  it('returns an already enabled preset without writing', async () => {
    const enabled = preset({ enabled: true });
    getProviderById.mockResolvedValue(enabled);
    await expect(enableSplashApiPreset()).resolves.toBe(enabled);
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it.each([
    ['the preset is missing', null, null],
    ['the endpoint is not the local daemon', preset({ endpoint: 'http://example.com/v1' }), null],
    ['the required model is not offered', preset(), 'qwen4-35b-a3b'],
  ])('returns null without writing when %s', async (_label, record, requiredModel) => {
    getProviderById.mockResolvedValue(record);
    await expect(enableSplashApiPreset(requiredModel)).resolves.toBeNull();
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it.each([
    ['was repointed', preset({ endpoint: 'http://example.com/v1' })],
    ['dropped the required model', preset({ models: [SPLASH_INKLING_ALIAS] })],
    ['was removed', null],
  ])('refuses with 409 when the preset %s before the write', async (_label, current) => {
    getProviderById.mockResolvedValue(preset());
    storeHolds(current);
    await expect(enableSplashApiPreset(SPLASH_MODEL)).rejects.toMatchObject({ status: 409, code: 'SPLASH_PRESET_CHANGED' });
  });
});
