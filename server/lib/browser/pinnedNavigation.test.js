import { describe, it, expect } from 'vitest';
import {
  hopMadeNoConnection, navigationWasCanceled, pickMainFrameHops,
  collectConnectedIps, collectWebSocketHosts, pageSharedWorkerEvents, ssrfPinRefusalReason,
} from './pinnedNavigation.js';
import { isPublicPinnedHost } from '../safeUrlFetch.js';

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

describe('strict pin over bracketed IPv6 and blocked hostnames (#27760)', () => {
  const PUBLIC_V6 = '2606:4700:4700::1111';
  const page = [req('1', 'https://example.com/'), resp('1', 'https://example.com/', '93.184.216.34')];
  const socket = (url) => ({ method: 'Network.webSocketCreated', params: { url } });
  const xhr = (remoteIPAddress) => ({
    method: 'Network.responseReceived',
    params: { requestId: 'x', type: 'XHR', response: { url: 'https://example.com/api', remoteIPAddress } },
  });
  const cachedHop = (url) => [
    req('1', 'https://example.com/a'),
    req('1', url, { redirectResponse: { url: 'https://example.com/a', remoteIPAddress: '93.184.216.34', status: 302 } }),
    resp('1', url, '', { fromDiskCache: true }),
  ];

  it.each(['[::1]', '[fe80::1]', '[fd00:ec2::254]', '[::ffff:127.0.0.1]'])('refuses a connection to %s', (ip) => {
    expect(ssrfPinRefusalReason([...page, xhr(ip)], isPublicPinnedHost)).toMatch(/disallowed address/);
  });

  it.each([
    'ws://[::1]:9/x', 'ws://[fe80::1]/', 'ws://[fd00:ec2::254]/', 'ws://[0:0:0:0:0:ffff:127.0.0.1]/',
    'ws://localhost:9/x', 'ws://sub.localhost/', 'ws://metadata.google.internal/x',
  ])('refuses a WebSocket to %s', (url) => {
    expect(ssrfPinRefusalReason([...page, socket(url)], isPublicPinnedHost)).toMatch(/WebSocket/);
  });

  it.each(['http://[::1]/', 'http://localhost/'])('refuses a cached hop to %s', (url) => {
    expect(ssrfPinRefusalReason(cachedHop(url), isPublicPinnedHost)).toMatch(/unverifiable address/);
  });

  it('admits public IPv6 connections, cached hops and WebSockets', () => {
    const msgs = [
      ...page, xhr(`[${PUBLIC_V6}]`), socket('wss://x.com/live'), socket(`wss://[${PUBLIC_V6}]/live`),
    ];
    expect(ssrfPinRefusalReason(msgs, isPublicPinnedHost)).toBeNull();
    expect(ssrfPinRefusalReason(cachedHop(`https://[${PUBLIC_V6}]/`), isPublicPinnedHost)).toBeNull();
  });

  it('hands custom predicates unbracketed addresses and hosts', () => {
    const seen = [];
    const record = (ip) => { seen.push(ip); return true; };
    ssrfPinRefusalReason([...cachedHop('http://[::1]/'), xhr('[::1]'), socket('ws://[::1]/')], record);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((host) => /[[\]]/.test(host))).toEqual([]);
  });
});

describe('child-session events (#27761)', () => {
  const page = [req('1', 'https://example.com/'), resp('1', 'https://example.com/', '93.184.216.34')];
  const onChild = (msg) => ({ ...msg, sessionId: 'child-session' });

  it('keeps child documents out of the main-frame verdict, with or without a top frame id', () => {
    const msgs = [
      ...page,
      onChild(req('2', 'https://frame.example/slow')),
      onChild(req('3', 'https://frame.example/cached')),
      onChild(resp('3', 'https://frame.example/cached', '', { fromDiskCache: true })),
    ];
    for (const topFrameId of ['top', null]) {
      expect(pickMainFrameHops(msgs, topFrameId)).toMatchObject({ finalUrl: 'https://example.com/', mainRequestIds: ['1'] });
      expect(ssrfPinRefusalReason(msgs, allowPublic, null, topFrameId)).toBeNull();
    }
  });

  it('never accepts a child document as the main-frame response', () => {
    const msgs = [onChild(req('1', 'https://frame.example/')), onChild(resp('1', 'https://frame.example/', '93.184.216.34'))];
    expect(ssrfPinRefusalReason(msgs, allowPublic)).toMatch(/no main-frame document response/);
  });

  it('refuses a disallowed connection or WebSocket made by a child', () => {
    const fetched = onChild({ method: 'Network.responseReceived', params: { requestId: 'x', type: 'Fetch', response: { url: 'https://frame.example/probe', remoteIPAddress: '169.254.169.254' } } });
    const socket = onChild({ method: 'Network.webSocketCreated', params: { url: 'ws://127.0.0.1/x' } });
    expect(ssrfPinRefusalReason([...page, fetched], allowPublic)).toMatch(/disallowed address/);
    expect(ssrfPinRefusalReason([...page, socket], allowPublic)).toMatch(/WebSocket/);
  });

  it('attributes shared workers by the origins the page loaded documents from', () => {
    const worker = (workerUrl) => ({ method: 'Network.responseReceived', params: {}, workerUrl });
    const msgs = [...page, resp('2', 'https://frame.example/a', '93.184.216.34'),
      { method: 'Network.responseReceived', params: { type: 'Script', response: { url: 'https://cdn.example/lib.js' } } }];
    const own = ['https://example.com/w.js', 'https://frame.example/w.js', 'blob:https://example.com/id', 'data:text/javascript,1', undefined].map(worker);
    const foreign = ['https://other-tab.example/w.js', 'http://example.com/w.js', 'https://cdn.example/w.js'].map(worker);
    expect(pageSharedWorkerEvents(msgs, [...own, ...foreign])).toEqual(own);
  });
});
