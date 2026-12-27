import { describe, expect, it, vi, beforeEach } from 'vitest';

const mock = vi.hoisted(() => ({
  getSettings: vi.fn(async () => ({})),
  getHfTokenInfo: vi.fn(async () => ({ token: null, source: 'none' })),
  jiraConfigured: false,
  datadogConfigured: false,
  spotifyStatus: { hasCredentials: false, hasTokens: false },
  stackerAccounts: [],
  githubAuth: { authenticated: false, status: 'not-authenticated' },
  getGitHubAuthStatus: vi.fn(),
}));

vi.mock('./settings.js', () => ({
  getSettings: mock.getSettings,
}));

vi.mock('./hfToken.js', () => ({
  getHfTokenInfo: mock.getHfTokenInfo,
}));

vi.mock('./jira.js', () => ({
  hasConfiguredInstances: vi.fn(async () => mock.jiraConfigured),
}));

vi.mock('./datadog.js', () => ({
  hasConfiguredInstances: vi.fn(async () => mock.datadogConfigured),
}));

vi.mock('./spotifyAuth.js', () => ({
  getAuthStatus: vi.fn(async () => mock.spotifyStatus),
}));

vi.mock('./stackerNews.js', () => ({
  listAccounts: vi.fn(async () => mock.stackerAccounts),
}));

vi.mock('./github/github.js', () => ({
  getGitHubAuthStatus: mock.getGitHubAuthStatus,
}));

import { getCredentialInventory } from './credentialInventory.js';

const byId = (credentials, id) => credentials.find((row) => row.id === id);

const secretShaped = /(hf_|sk-|ghp_|gho_|github_pat_|xox[baprs]-)/;

describe('credentialInventory', () => {
  beforeEach(() => {
    mock.getSettings.mockResolvedValue({});
    mock.getHfTokenInfo.mockResolvedValue({ token: null, source: 'none' });
    mock.jiraConfigured = false;
    mock.datadogConfigured = false;
    mock.spotifyStatus = { hasCredentials: false, hasTokens: false };
    mock.stackerAccounts = [];
    mock.githubAuth = { authenticated: false, status: 'not-authenticated' };
    mock.getGitHubAuthStatus.mockImplementation(async () => mock.githubAuth);
  });

  it('reports settings over env when both are set, without echoing the value', async () => {
    const { credentials, headline } = await getCredentialInventory({
      settings: { imageGen: { hfToken: 'hf_thisMustNeverLeaveTheServer' }, civitai: { apiKey: 'secret-civitai-key' }, videoGen: { topaz: { apiKey: 'private-topaz-key' } } },
      env: { HF_TOKEN: 'hf_envMustNotWin', CIVITAI_API_KEY: 'env-civitai' },
      envFile: new Map(),
      detectors: {},
    });

    expect(headline).toMatch(/no key at all/i);
    expect(byId(credentials, 'huggingface')).toMatchObject({ configured: true, source: 'settings' });
    expect(byId(credentials, 'civitai')).toMatchObject({ configured: true, source: 'settings' });
    expect(byId(credentials, 'topaz')).toMatchObject({ configured: true, source: 'settings', editable: true });
    expect(byId(credentials, 'google-cloud')).toMatchObject({ editable: true, keyFile: '.json' });
    expect(byId(credentials, 'topaz')).not.toHaveProperty('keyFile');
    expect(JSON.stringify({ credentials })).not.toMatch(secretShaped);
    expect(JSON.stringify({ credentials })).not.toContain('hf_thisMustNeverLeaveTheServer');
    expect(JSON.stringify({ credentials })).not.toContain('secret-civitai-key');
    expect(JSON.stringify({ credentials })).not.toContain('private-topaz-key');
  });

  it('distinguishes repo .env from inherited process.env', async () => {
    const envFile = new Map([['CIVITAI_API_KEY', 'from-dot-env'], ['ANTHROPIC_API_KEY', 'from-dot-env']]);
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: { ANTHROPIC_API_KEY: 'from-dot-env', OPENAI_API_KEY: 'shell-only' },
      envFile,
      detectors: {},
    });

    expect(byId(credentials, 'civitai')).toMatchObject({ configured: false, source: 'env-file-unread' });
    expect(byId(credentials, 'anthropic')).toMatchObject({ configured: true, source: 'env-file' });
    expect(byId(credentials, 'openai')).toMatchObject({ configured: true, source: 'env' });
    expect(JSON.stringify({ credentials })).not.toContain('from-dot-env');
    expect(JSON.stringify({ credentials })).not.toContain('shell-only');
  });

  it('counts a .env-only key only for a consumer that reads the file', async () => {
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: {},
      envFile: new Map([['FAL_KEY', 'from-dot-env'], ['STITCH_API_KEY', 'from-dot-env'], ['GH_TOKEN', 'from-dot-env']]),
      detectors: { stitch: async () => null },
    });

    expect(byId(credentials, 'fal')).toMatchObject({ configured: false, source: 'env-file-unread' });
    expect(byId(credentials, 'stitch')).toMatchObject({ configured: true, source: 'env-file' });
    expect(byId(credentials, 'github')).toMatchObject({ configured: false, source: 'env-file-unread' });
    expect(JSON.stringify({ credentials })).not.toContain('from-dot-env');
  });

  it('uses the huggingface CLI source when that is the only place a token exists', async () => {
    mock.getHfTokenInfo.mockResolvedValue({ token: 'hf_cliTokenMustNotLeak', source: 'cli' });
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: {},
      envFile: new Map(),
    });
    expect(byId(credentials, 'huggingface')).toMatchObject({ configured: true, source: 'cli' });
    expect(JSON.stringify({ credentials })).not.toContain('hf_cliTokenMustNotLeak');
  });

  it('reports a usable GitHub CLI login as configured', async () => {
    mock.githubAuth = { authenticated: true, status: 'ok', login: 'example-user' };
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: {},
      envFile: new Map(),
    });
    expect(byId(credentials, 'github')).toMatchObject({ configured: true, source: 'cli' });
    expect(JSON.stringify({ credentials })).not.toContain('example-user');
  });

  it('does not report a rejected GitHub environment token as configured', async () => {
    mock.githubAuth = {
      authenticated: false,
      status: 'not-authenticated',
      credentialSource: 'env',
    };
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: { GH_TOKEN: 'fake-invalid-token' },
      envFile: new Map(),
    });

    expect(byId(credentials, 'github')).toMatchObject({ configured: false, source: 'none' });
  });

  it('preserves the environment source after validating a working GitHub token', async () => {
    mock.githubAuth = {
      authenticated: true,
      status: 'ok',
      login: 'example-user',
      credentialSource: 'env',
    };
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: { GH_TOKEN: 'fake-valid-token' },
      envFile: new Map(),
    });

    expect(byId(credentials, 'github')).toMatchObject({ configured: true, source: 'env' });
    expect(mock.getGitHubAuthStatus).toHaveBeenCalledWith({ env: { GH_TOKEN: 'fake-valid-token' } });
  });

  it('reports the credential actually used when an unconsumed .env token exists', async () => {
    mock.githubAuth = {
      authenticated: true,
      status: 'ok',
      login: 'example-user',
      credentialSource: 'cli',
    };
    const env = {};
    const { credentials } = await getCredentialInventory({
      settings: {},
      env,
      envFile: new Map([['GH_TOKEN', 'fake-unconsumed-token']]),
    });

    expect(byId(credentials, 'github')).toMatchObject({ configured: true, source: 'cli' });
    expect(mock.getGitHubAuthStatus).toHaveBeenCalledWith({ env });
  });

  it.each(['unreachable', 'rate-limited'])('preserves known credential presence when GitHub verification is %s', async (status) => {
    mock.githubAuth = {
      authenticated: false,
      status,
      credentialSource: 'env',
    };
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: { GH_TOKEN: 'fake-present-token' },
      envFile: new Map(),
    });

    expect(byId(credentials, 'github')).toMatchObject({
      configured: true,
      source: 'env',
      verification: 'unavailable',
    });
  });

  it.each(['error', 'rate-limited'])('reports an unknown state instead of not configured when CLI verification is %s', async (status) => {
    mock.githubAuth = {
      authenticated: false,
      status,
      credentialSource: 'cli',
    };
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: {},
      envFile: new Map(),
    });

    expect(byId(credentials, 'github')).toMatchObject({
      configured: null,
      source: 'none',
      verification: 'unavailable',
    });
  });

  it('names the instance feature that stays dark without a JIRA token', async () => {
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: {},
      envFile: new Map(),
      detectors: { jira: async () => null },
    });
    expect(byId(credentials, 'jira')).toMatchObject({
      configured: false,
      source: 'none',
      unavailableFeatures: [{ id: 'jira', label: 'JIRA' }],
    });
  });

  it('treats a configured JIRA instance file as config, not env', async () => {
    mock.jiraConfigured = true;
    const { credentials } = await getCredentialInventory({
      settings: {},
      env: {},
      envFile: new Map(),
    });
    expect(byId(credentials, 'jira')).toMatchObject({ configured: true, source: 'config', unavailableFeatures: [] });
  });
});
