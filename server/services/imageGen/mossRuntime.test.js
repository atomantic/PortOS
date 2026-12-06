import { describe, expect, it } from 'vitest';
import { mossChildEnv, mossHostProblem } from './mossRuntime.js';

const ENOUGH_MEMORY = 64 * 1024 ** 3;

describe('mossHostProblem', () => {
  it('refuses a real Intel Mac', () => {
    expect(mossHostProblem({
      platform: 'darwin', arch: 'x64', appleSilicon: false, osRelease: '25.0.0', memory: ENOUGH_MEMORY,
    })).toBe('MOSS Swift requires native Apple Silicon macOS.');
  });

  it('accepts Apple Silicon when Node reports x64', () => {
    expect(mossHostProblem({
      platform: 'darwin', arch: 'x64', appleSilicon: true, osRelease: '25.0.0', memory: ENOUGH_MEMORY,
    })).toBeNull();
  });

  it('refuses a non-Mac even if the caller claims Apple Silicon', () => {
    expect(mossHostProblem({
      platform: 'linux', arch: 'x64', appleSilicon: true, osRelease: '25.0.0', memory: ENOUGH_MEMORY,
    })).toBe('MOSS Swift requires native Apple Silicon macOS.');
  });
});

describe('mossChildEnv', () => {
  it('strips server secrets and MOSS/MLX override vars while preserving PATH', () => {
    const env = mossChildEnv({
      PATH: '/usr/bin',
      MOSS_DEBUG: '1',
      FLUX2VAE_MODE: 'fast',
      MLX_ENABLE_TF32: '1',
      PRIVACY_VAULT_KEY: 'vault-secret',
      PGPASSWORD: 'pg-secret',
      PORTOS_API_TOKEN: 'portos-secret',
      ANTHROPIC_API_KEY: 'anthropic-secret',
      FAL_KEY: 'fal-secret',
      HF_TOKEN: 'hf-secret',
    });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.MOSS_DEBUG).toBeUndefined();
    expect(env.FLUX2VAE_MODE).toBeUndefined();
    expect(env.MLX_ENABLE_TF32).toBeUndefined();
    for (const key of ['PRIVACY_VAULT_KEY', 'PGPASSWORD', 'PORTOS_API_TOKEN', 'ANTHROPIC_API_KEY', 'FAL_KEY', 'HF_TOKEN']) {
      expect(env[key]).toBeUndefined();
    }
  });
});
