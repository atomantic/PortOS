import { afterEach, describe, expect, it, vi } from 'vitest';
const mocked = vi.hoisted(() => ({
  getSettings: vi.fn(), getConfig: vi.fn(), bufferedSpawn: vi.fn(), prepareCliSpawn: vi.fn((bin, args) => ({ command: bin, args })),
}));
vi.mock('../settings.js', () => ({ getSettings: mocked.getSettings }));
vi.mock('../cos/cosState.js', () => ({ getConfig: mocked.getConfig }));
vi.mock('../../lib/bufferedSpawn.js', () => ({
  bufferedSpawn: mocked.bufferedSpawn,
  prepareCliSpawn: mocked.prepareCliSpawn,
}));

import { evaluateGrokVideoRule, previewGrokVideoRule } from './persistentMindGrokVideoRule.js';

afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

const now = Date.parse('2026-12-10T19:00:00Z');
const HOUR = 3_600_000;
const testRule = { normalAbove: 50, nearResetAtLeast: 5, withinHours: 24 };
const valid = (usedPercent, delay = 48 * HOUR) => ({
  status: 'ok', period: 'weekly', usedPercent, resetsAt: new Date(now + delay).toISOString(),
});
describe('Mind Grok video weekly rule', () => {
  it('uses a strict normal threshold and an inclusive reset exception without rounding', () => {
    expect(evaluateGrokVideoRule(valid(49.99), testRule, now).decision).toBe('matches');
    expect(evaluateGrokVideoRule(valid(50), testRule, now).decision).toBe('hold');
    expect(evaluateGrokVideoRule(valid(95, 24 * HOUR), testRule, now).decision).toBe('matches');
    expect(evaluateGrokVideoRule(valid(95, 24 * HOUR + 1), testRule, now).decision).toBe('hold');
    expect(evaluateGrokVideoRule(valid(95.01, HOUR), testRule, now).decision).toBe('hold');
    expect(evaluateGrokVideoRule(valid(95, HOUR), { ...testRule, withinHours: 0 }, now).decision).toBe('hold');
  });

  it('uses only the configured render executable and a non-generating usage invocation', async () => {
    vi.stubEnv('XAI_API_KEY', undefined);
    vi.stubEnv('GROK_API_KEY', undefined);
    mocked.getSettings.mockResolvedValue({ imageGen: { grok: { enabled: true, grokPath: '/example/bin/grok' } } });
    mocked.getConfig.mockResolvedValue({ persistentMindWakeSignals: { grokVideoRule: testRule } });
    const resetsAt = new Date(Date.now() + HOUR).toISOString();
    mocked.bufferedSpawn.mockResolvedValue({ success: true,
      stdout: JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: 95, resetsAt }) });
    expect(await previewGrokVideoRule()).toMatchObject({ decision: 'matches', remaining: 5, resetsAt });
    expect(mocked.bufferedSpawn).toHaveBeenCalledExactlyOnceWith('/example/bin/grok', ['usage', '--json'],
      expect.objectContaining({ cwd: expect.any(String), shell: false }));
    vi.stubEnv('XAI_API_KEY', 'fake-key');
    mocked.bufferedSpawn.mockClear();
    expect(await previewGrokVideoRule()).toMatchObject({ decision: 'unknown' });
    expect(mocked.bufferedSpawn).not.toHaveBeenCalled();
  });

  it('refuses unverified, exhausted-window, API-key and partial telemetry', () => {
    for (const reading of [
      undefined, { ...valid(20), status: 'apiKey' }, { ...valid(20), period: 'monthly' },
      { ...valid(20), partialFailure: true }, valid(20, 0), { ...valid(20), resetsAt: null },
      { ...valid(20), resetsAt: 'December 11' }, valid(-1), valid(101),
    ]) {
      expect(evaluateGrokVideoRule(reading, testRule, now).decision).toBe('unknown');
    }
  });
});
