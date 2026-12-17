import { describe, it, expect } from 'vitest';
import {
  hopMadeNoConnection, navigationWasCanceled, pickMainFrameHops,
  collectConnectedIps, collectWebSocketHosts, ssrfPinRefusalReason,
} from './browserPinnedNavigation.js';

const req = (requestId, url, extra = {}) => ({
  method: 'Network.requestWillBeSent',
  params: { requestId, loaderId: requestId, type: 'Document', frameId: 'top', request: { url }, ...extra },
});
const resp = (requestId, url, remoteIPAddress, extra = {}) => ({
  method: 'Network.responseReceived',
  params: { requestId, type: 'Document', response: { url, remoteIPAddress, status: 200, ...extra } },
});
const allowPublic = (ip) => !/^(127\.|10\.|169\.254\.|localhost$)/.test(ip);

describe('browserPinnedNavigation (pure SSRF gate)', () => {
  it('accepts a clean public navigation', () => {
    const msgs = [req('1', 'https://example.com/'), resp('1', 'https://example.com/', '93.184.216.34')];
    expect(ssrfPinRefusalReason(msgs, allowPublic)).toBeNull();
  });

  it('refuses when no main-frame response was seen', () => {
    expect(ssrfPinRefusalReason([], allowPublic)).toMatch(/no main-frame document response/);
  });

  it('refuses a redirect hop that dialed a blocked address', () => {
    const msgs = [
      req('1', 'https://example.com/'),
      req('1', 'http://169.254.169.254/', { redirectResponse: { url: 'https://example.com/', remoteIPAddress: '169.254.169.254', status: 302 } }),
      resp('1', 'http://169.254.169.254/', '93.184.216.34'),
    ];
    expect(ssrfPinRefusalReason(msgs, allowPublic)).toMatch(/disallowed address/);
  });

  it('refuses an empty remote IP with no explanation', () => {
    const msgs = [req('1', 'https://example.com/'), resp('1', 'https://example.com/', '')];
    expect(ssrfPinRefusalReason(msgs, allowPublic)).toMatch(/unverifiable address/);
  });

  it('admits a cached hop only after a verified hop of the same navigation', () => {
    const cachedResp = resp('1', 'https://example.com/b', '', { fromDiskCache: true });
    const verified = [req('1', 'https://example.com/a'), req('1', 'https://example.com/b', {
      redirectResponse: { url: 'https://example.com/a', remoteIPAddress: '93.184.216.34', status: 302 },
    }), cachedResp];
    expect(ssrfPinRefusalReason(verified, allowPublic)).toBeNull();
    const unverified = [req('1', 'https://example.com/b'), cachedResp];
    expect(ssrfPinRefusalReason(unverified, allowPublic)).toMatch(/unverifiable address/);
  });

  it('refuses a cached hop whose own host is blocked', () => {
    const msgs = [
      req('1', 'https://example.com/a'),
      req('1', 'http://127.0.0.1/', { redirectResponse: { url: 'https://example.com/a', remoteIPAddress: '93.184.216.34', status: 302 } }),
      resp('1', 'http://127.0.0.1/', '', { fromDiskCache: true }),
    ];
    expect(ssrfPinRefusalReason(msgs, allowPublic)).toMatch(/unverifiable address/);
  });

  it('refuses a navigation still in flight but not a canceled one', () => {
    const base = [req('1', 'https://example.com/'), resp('1', 'https://example.com/', '93.184.216.34'), req('2', 'https://example.com/next')];
    expect(ssrfPinRefusalReason(base, allowPublic)).toMatch(/still in flight/);
    const canceled = [...base, { method: 'Network.loadingFailed', params: { requestId: '2', canceled: true } }];
    expect(ssrfPinRefusalReason(canceled, allowPublic)).toBeNull();
  });

  it('refuses a sub-resource connection to a blocked address', () => {
    const msgs = [
      req('1', 'https://example.com/'), resp('1', 'https://example.com/', '93.184.216.34'),
      { method: 'Network.responseReceived', params: { requestId: 'x', type: 'XHR', response: { url: 'http://10.0.0.1/', remoteIPAddress: '10.0.0.1' } } },
    ];
    expect(ssrfPinRefusalReason(msgs, allowPublic)).toMatch(/disallowed address/);
  });

  it('refuses a WebSocket to a blocked host', () => {
    const msgs = [
      req('1', 'https://example.com/'), resp('1', 'https://example.com/', '93.184.216.34'),
      { method: 'Network.webSocketCreated', params: { url: 'ws://localhost/x' } },
    ];
    expect(ssrfPinRefusalReason(msgs, allowPublic)).toMatch(/WebSocket/);
  });

  it('classifies no-connection hops and canceled loads', () => {
    expect(hopMadeNoConnection({ fromDiskCache: true })).toBe(true);
    expect(hopMadeNoConnection({ serviceWorkerResponseSource: 'network' })).toBe(false);
    expect(hopMadeNoConnection(null)).toBe(false);
    expect(navigationWasCanceled({ errorText: 'net::ERR_ABORTED' })).toBe(true);
    expect(navigationWasCanceled({ errorText: 'net::ERR_CONNECTION_RESET' })).toBe(false);
  });

  it('collects connected IPs and websocket hosts', () => {
    expect(collectConnectedIps([resp('1', 'https://a/', '1.2.3.4')])).toEqual([{ url: 'https://a/', remoteIPAddress: '1.2.3.4' }]);
    expect(collectWebSocketHosts([{ method: 'Network.webSocketCreated', params: { url: 'wss://h.example/p' } }]))
      .toEqual([{ url: 'wss://h.example/p', host: 'h.example' }]);
  });

  it('uses frameId to ignore sub-frame documents when topFrameId is given', () => {
    const msgs = [
      req('1', 'https://example.com/'), resp('1', 'https://example.com/', '93.184.216.34'),
      req('2', 'https://frame.example/', { frameId: 'child' }),
    ];
    expect(pickMainFrameHops(msgs, 'top').pendingMainRequestIds).toEqual([]);
  });
});
