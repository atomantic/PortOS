import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the token source and the HTTP client so the sync runs offline.
vi.mock('./messageTokenExtractor.js', () => ({
  getToken: vi.fn(),
  clearTokenCache: vi.fn(),
}));
vi.mock('../lib/fetchWithTimeout.js', () => ({
  fetchWithTimeout: vi.fn(),
}));

import { getToken } from './messageTokenExtractor.js';
import { fetchWithTimeout } from '../lib/fetchWithTimeout.js';
import { mockJsonResponse, mockTextResponse } from '../lib/testHelper.js';
import { syncOutlookApi } from './messageApiSync.js';

const ACCOUNT = { id: 'acc-1', email: 'a@example.com' };

describe('syncOutlookApi — malformed-body masquerade guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getToken.mockResolvedValue({ token: 'fake-token' });
  });

  // The regression this guards: a non-JSON 200 body used to become
  // { messages: [], status: 'success' }, a truthy result that suppressed the
  // Playwright fallback in messageSync.js (and mid-pagination would prune still
  // -valid cached messages). It must return null to preserve the fallback.
  it('returns null (triggering the Playwright fallback) on a non-JSON 200 body', async () => {
    fetchWithTimeout.mockResolvedValue(mockTextResponse('<html><body>502 Bad Gateway</body></html>'));
    const result = await syncOutlookApi(ACCOUNT, { messages: [] }, null, { mode: 'full' });
    expect(result).toBeNull();
  });

  it('returns null on a blank 200 body', async () => {
    fetchWithTimeout.mockResolvedValue(mockTextResponse(''));
    const result = await syncOutlookApi(ACCOUNT, { messages: [] }, null, { mode: 'full' });
    expect(result).toBeNull();
  });

  // A legitimately-empty inbox still reports success (no spurious fallback).
  it('still reports success for a valid empty { value: [] } body', async () => {
    fetchWithTimeout.mockResolvedValue(mockJsonResponse({ value: [] }));
    const result = await syncOutlookApi(ACCOUNT, { messages: [] }, null, { mode: 'full' });
    expect(result.status).toBe('success');
    expect(result.messages).toEqual([]);
    expect(result.inboxComplete).toBe(true);
  });

  it('parses messages from a valid populated body', async () => {
    fetchWithTimeout.mockResolvedValue(mockJsonResponse({ value: [{ Id: 'msg-1', Subject: 'Hello' }] }));
    const result = await syncOutlookApi(ACCOUNT, { messages: [] }, null, { mode: 'unread' });
    expect(result.status).toBe('success');
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].subject).toBe('Hello');
    expect(result.inboxComplete).toBe(false);
  });
  it('does not certify a capped listing with another page', async () => {
    fetchWithTimeout.mockResolvedValue(mockJsonResponse({
      value: Array.from({ length: 200 }, (_, i) => ({ Id: 'mail-' + i })),
      '@odata.nextLink': 'https://outlook.office.com/next',
    }));
    const result = await syncOutlookApi(ACCOUNT, {}, null, { mode: 'full' });
    expect(result.messages).toHaveLength(200);
    expect(result.inboxComplete).toBe(false);
  });

  it('certifies a full snapshot only after its last page', async () => {
    const body = 'Synthetic body '.repeat(1000);
    const io = recordingOperatorIo();
    fetchWithTimeout.mockResolvedValueOnce(mockJsonResponse({
      value: [{ Id: 'a', Body: { Content: body } }], '@odata.nextLink': 'https://outlook.office.com/next',
    })).mockResolvedValueOnce(mockJsonResponse({ value: [{ Id: 'b' }] }));
    const result = await syncOutlookApi(ACCOUNT, {}, io, { mode: 'full' });
    expect(result.messages).toHaveLength(2);
    expect(result.inboxComplete).toBe(true);
    expect(result.messages[0].bodyText).toBe(body);
    expect(io.emit.mock.calls.map(([event]) => event)).toEqual(['messages:sync:progress', 'messages:sync:progress']);
    expect(JSON.stringify(io.emit.mock.calls)).not.toContain(body);
  });

  it('merges valid rows without certifying malformed membership', async () => {
    fetchWithTimeout.mockResolvedValue(mockJsonResponse({ value: [{ Id: 'a' }, {}] }));
    const result = await syncOutlookApi(ACCOUNT, {}, null, { mode: 'full' });
    expect(result.messages).toHaveLength(1);
    expect(result.inboxComplete).toBe(false);
  });

  it('passes redirect: error on every Outlook API fetch', async () => {
    fetchWithTimeout
      .mockResolvedValueOnce(mockJsonResponse({
        value: [{ Id: 'a' }],
        '@odata.nextLink': 'https://outlook.office.com/api/v2.0/me/messages?$skip=1',
      }))
      .mockResolvedValueOnce(mockJsonResponse({ value: [{ Id: 'b' }] }));

    const result = await syncOutlookApi(ACCOUNT, {}, null, { mode: 'full' });
    expect(result.inboxComplete).toBe(true);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchWithTimeout.mock.calls) {
      expect(init.redirect).toBe('error');
    }
  });

  it.each([
    ['http downgrade', 'http://outlook.office.com/api/v2.0/me/messages?$skip=10'],
    ['off-origin HTTPS', 'https://attacker.example/steal-token'],
    ['lookalike host', 'https://outlook.office.com.attacker.test/api/v2.0/me/messages'],
    ['non-default port', 'https://outlook.office.com:8443/api/v2.0/me/messages'],
    ['loopback IP', 'https://127.0.0.1/api/v2.0/me/messages'],
    ['empty string', ''],
    ['non-string value', 12345],
  ])('refuses %s @odata.nextLink without issuing a second fetch or logging URL/token', async (_label, badNextLink) => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fetchWithTimeout.mockResolvedValueOnce(mockJsonResponse({
        value: [{ Id: 'a' }],
        '@odata.nextLink': badNextLink,
      }));

      const result = await syncOutlookApi(ACCOUNT, {}, null, { mode: 'full' });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('success');
      expect(result.messages).toHaveLength(1);
      expect(result.inboxComplete).toBe(false);

      const logged = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .flat()
        .join('\n');
      expect(logged).toContain('refused invalid @odata.nextLink');
      expect(logged).not.toContain('fake-token');
      if (typeof badNextLink === 'string' && badNextLink) {
        expect(logged).not.toContain(badNextLink);
      }
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
