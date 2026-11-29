import { describe, expect, it } from 'vitest';
import { buildVendorCliArgs, buildVendorSpawnConfig } from './providerVendors.js';

const grok = {
  id: 'grok-cli',
  type: 'cli',
  command: 'grok',
  args: [],
};

describe('Grok headless effort forwarding', () => {
  it.each([
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'xhigh'],
  ])('passes %s as the supported %s effort to CLI and spawn args', (effort, supportedEffort) => {
    const expected = ['--effort', supportedEffort];

    expect(buildVendorCliArgs(grok, [], { effort })).toEqual(expect.arrayContaining(expected));
    expect(buildVendorSpawnConfig(grok, { effectiveModel: null, effort }).args).toEqual(expect.arrayContaining(expected));
  });

  it('keeps an effort already pinned in provider args', () => {
    const provider = { ...grok, args: ['--effort', 'medium'] };
    const args = buildVendorCliArgs(provider, provider.args, { effort: 'high' });

    expect(args).toContain('--effort');
    expect(args).toContain('medium');
    expect(args).not.toContain('high');
  });
});
