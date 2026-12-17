import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordClientError, _resetForTests } from './clientErrors.js';

let warn;
let now;
beforeEach(() => {
  _resetForTests();
  now = 100_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('recordClientError', () => {
  it('logs one line with the route, a redacted message, the first frame and the hash', () => {
    expect(recordClientError({
      type: 'error',
      message: 'fetch failed with apiKey="sk-abcdef0123456789abcdef0123"\nmore details',
      stack: 'Error: fetch failed\n    at AuthorizedRequest (https://example.com/assets/app.js:5:9) bearer abcdef0123456789abcdef\n    at AnotherFrame (api.js:9:1)',
      url: 'https://example.com/callback?token=keepout#access_token=keepout',
    })).toEqual({ accepted: true });

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^⚠️ client error: Browser error \[([0-9a-f]{16})\] \/callback: .*\[REDACTED\].* more details · at AuthorizedRequest \(\/assets\/app\.js:5:9\) \[REDACTED\]$/),
    );
    expect(warn.mock.calls[0][0]).not.toMatch(/keepout|sk-abcdef|bearer|AnotherFrame|[\r\n]/);
  });

  it('redacts before truncating and caps both diagnostic fields', () => {
    recordClientError({
      type: 'error',
      message: `${'m'.repeat(480)} password=example-private-value${'m'.repeat(1000)}`,
      stack: `fn@/${'s'.repeat(20000)}`,
    });
    const line = warn.mock.calls[0][0];
    expect(line).not.toContain('example-private-value');
    expect(line).toContain('[REDACTED]');
    expect(line.length).toBeLessThan(4600);
  });

  it('throttles distinct reports arriving within one second', () => {
    expect(recordClientError({ type: 'error', message: 'First error' })).toEqual({ accepted: true });
    expect(recordClientError({ type: 'error', message: 'Different error' })).toEqual({ accepted: false, reason: 'rate-limited' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps each group deduped for the full window even across other groups and cache-busted script URLs', () => {
    const day = 24 * 60 * 60 * 1000;
    const payload = { type: 'error', message: 'Recurring error', source: '/assets/app.js?version=1' };
    const firstSeen = now;
    expect(recordClientError(payload)).toEqual({ accepted: true });
    for (let index = 0; index < 260; index++) {
      now += 1000;
      recordClientError({ type: 'error', message: `Other error ${index}` });
    }
    now = firstSeen + day - 1;
    expect(recordClientError({ ...payload, source: '/assets/app.js?version=2' })).toEqual({ accepted: false, reason: 'duplicate' });
    expect(warn).toHaveBeenCalledTimes(261);

    now = firstSeen + day;
    expect(recordClientError(payload)).toEqual({ accepted: true });
    expect(warn).toHaveBeenCalledTimes(262);
  });

  describe('browser-extension errors', () => {
    it('does not log when thrown by an injected content script', () => {
      const result = recordClientError({
        type: 'error',
        message: "Cannot read properties of null (reading 'ethereum')",
        source: 'chrome-extension://examplewalletextensionid00000000/inpage.js',
        url: 'https://portos/dashboard',
      });

      expect(result).toEqual({ accepted: false, reason: 'extension' });
      expect(warn).not.toHaveBeenCalled();
    });

    it('does not spend the throttle slot, so a real error right behind it still lands', () => {
      // The whole reason the filter runs BEFORE the throttle gate: an
      // extension error accepted at T would drop a genuine PortOS error at
      // T+<1s as `rate-limited`, losing it permanently.
      recordClientError({
        type: 'unhandledrejection',
        message: 'Failed to connect to MetaMask',
      });
      const real = recordClientError({
        type: 'error',
        message: 'Genuine PortOS failure',
        source: '/assets/index.js',
      });

      expect(real.accepted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('Genuine PortOS failure');
    });

    it('still detects the frame when truncation would have cut it off', () => {
      // Why detection runs on the RAW payload: sanitize() caps the stack at
      // MAX_STACK_CHARS (4000), so an unusually long first line pushes the
      // originating frame past the cut and a post-sanitize check would let the
      // extension error through as if it were ours.
      const stack = [
        `TypeError: ${'x'.repeat(5000)}`,
        '    at inject (chrome-extension://examplewalletextensionid00000000/inpage.js:1:1)',
      ].join('\n');

      const result = recordClientError({ type: 'error', message: 'boom', stack });

      expect(result.reason).toBe('extension');
      expect(warn).not.toHaveBeenCalled();
    });

    it('does NOT drop a real PortOS error that merely ran through extension code', () => {
      // The extension frame is below ours, so PortOS threw it — it must reach
      // the log rather than be silently swallowed.
      const result = recordClientError({
        type: 'error',
        message: "Cannot read properties of undefined (reading 'id')",
        stack: [
          "TypeError: Cannot read properties of undefined (reading 'id')",
          '    at renderRow (https://portos/assets/index-abc.js:10:5)',
          '    at wrappedFetch (chrome-extension://examplewalletextensionid00000000/inpage.js:1:1)',
        ].join('\n'),
      });

      expect(result.accepted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('does NOT filter `crypto.randomUUID is not a function` — that is our own bug', () => {
      // Insecure-origin crash from PortOS's own code (see client/src/lib/uuid.js).
      // It superficially resembles extension noise; filtering it would hide a
      // real crash that fires from every toast.
      const result = recordClientError({
        type: 'unhandledrejection',
        message: 'crypto.randomUUID is not a function',
        url: 'http://example-host.ts.net:5554/apps/portos-demo',
      });

      expect(result.accepted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
