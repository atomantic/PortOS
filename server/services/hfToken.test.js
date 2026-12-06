import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetSettings, mockTryReadFile } = vi.hoisted(() => ({
  mockGetSettings: vi.fn(),
  mockTryReadFile: vi.fn(),
}));

vi.mock('../services/settings.js', () => ({ getSettings: mockGetSettings }));
vi.mock('../lib/fileUtils.js', () => ({ tryReadFile: mockTryReadFile }));

import { hfChildEnv } from './hfToken.js';

const TOKEN_ENV_KEYS = ['HF_TOKEN', 'HUGGINGFACE_HUB_TOKEN', 'HUGGINGFACEHUB_API_TOKEN'];

describe('hfChildEnv', () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = Object.fromEntries(['PATH', ...TOKEN_ENV_KEYS].map((key) => [key, process.env[key]]));
    process.env.PATH = '/portos/test-path';
    for (const key of TOKEN_ENV_KEYS) delete process.env[key];
    mockGetSettings.mockResolvedValue({ imageGen: {} });
    mockTryReadFile.mockResolvedValue(null);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('preserves PATH when no Hugging Face token resolves', async () => {
    const env = await hfChildEnv();

    expect(env.PATH).toBe('/portos/test-path');
    for (const key of TOKEN_ENV_KEYS) expect(env[key]).toBeUndefined();
  });

  it('merges explicit child overrides after the resolved token environment', async () => {
    const env = await hfChildEnv({ PYTHONUNBUFFERED: '1' });

    expect(env.PATH).toBe('/portos/test-path');
    expect(env.PYTHONUNBUFFERED).toBe('1');
  });

  it('strips server secrets while injecting a configured Hugging Face token and preserving PATH', async () => {
    vi.stubEnv('PRIVACY_VAULT_KEY', 'vault-secret');
    vi.stubEnv('PGPASSWORD', 'pg-secret');
    vi.stubEnv('PORTOS_API_TOKEN', 'portos-secret');
    vi.stubEnv('OPENAI_API_KEY', 'openai-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'anthropic-secret');
    vi.stubEnv('FAL_KEY', 'fal-secret');
    mockGetSettings.mockResolvedValue({ imageGen: { hfToken: 'hf_saved_token_example' } });
    try {
      const env = await hfChildEnv();
      expect(env.PATH).toBe('/portos/test-path');
      expect(env.HF_TOKEN).toBe('hf_saved_token_example');
      expect(env.HUGGINGFACE_HUB_TOKEN).toBe('hf_saved_token_example');
      expect(env.HUGGINGFACEHUB_API_TOKEN).toBe('hf_saved_token_example');
      for (const key of ['PRIVACY_VAULT_KEY', 'PGPASSWORD', 'PORTOS_API_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'FAL_KEY']) {
        expect(env[key]).toBeUndefined();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
