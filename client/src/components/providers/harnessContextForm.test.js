// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { SPLASH_ORIGIN } from '../../../../server/lib/splashRuntime.js';
import { getHarnessContextTarget, harnessContextError, harnessContextPayload, parseHarnessContext } from './harnessContextForm.js';

describe('harness context input', () => {
  it.each([
    ['64K', 65536], ['256k', 262144], ['1M', 1000000], ['512,000', 512000],
    ['  ', null], ['1e6', undefined], ['1,2', undefined], ['511', undefined], ['3M', undefined],
  ])('parses %s without rounding', (raw, count) => {
    expect(parseHarnessContext(raw)).toBe(count);
  });

  it('will not reveal a masked OpenCode configuration', () => {
    const provider = { type: 'cli', command: 'opencode', defaultModel: 'example', splashBacked: true,
      envVars: { OPENCODE_CONFIG_CONTENT: '***' }, secretEnvVars: ['OPENCODE_CONFIG_CONTENT'] };
    expect(getHarnessContextTarget(provider)).toBeNull();
  });

  it.each(['inkling2-mini', 'qwen4-35b-a3b'])('follows Splash and reserves output for OpenCode model %s', (id) => {
    const model = `splash/${id}`;
    const provider = {
      type: 'tui', command: 'opencode', splashBacked: true, defaultModel: model,
      envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { splash: { options: { baseURL: `${SPLASH_ORIGIN}/v1` } } } }) },
    };
    const target = getHarnessContextTarget(provider);

    expect(target).toMatchObject({ id, model, followsRuntime: true, splashManaged: true, fallback: 65536, output: 8192 });
    expect(harnessContextError(target, '8K')).toMatch(/output limit/);
    expect(harnessContextPayload(target, '')).toEqual({ followRuntime: true });
    expect(harnessContextPayload(target, '128K')).toEqual({ model, tokens: 131072 });
  });

  it('leaves room for OpenCode input and output limits', () => {
    expect(harnessContextError({ output: 8192 }, '8K')).toMatch(/output limit/);
    expect(harnessContextError({ input: 32768, output: 8192 }, '16K')).toMatch(/input limit/);
    expect(harnessContextError({ input: 32768, output: 8192 }, '64K')).toBeNull();
  });
});
