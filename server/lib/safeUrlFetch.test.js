/**
 * Tests for the SSRF-guarded public-URL fetch helpers. The DNS resolver and the
 * underlying HTTP request are mocked so the guard + redirect-revalidation
 * logic is exercised without a network.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { gzipSync } from 'node:zlib';
import { closeLoopbackServer, startLoopbackServer } from './testHelper.js';

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({
  default: { lookup: (...a) => lookupMock(...a) },
  lookup: (...a) => lookupMock(...a),
}));

const fetchMock = vi.fn();
vi.mock('./pinnedHttpRequest.js', () => ({
  pinnedHttpRequest: (...a) => fetchMock(...a),
}));

const {
  isPublicHttpUrlSafe, assertPublicHttpUrl, fetchPublicText, fetchPublicBinary, buildPinnedLookup,
  fetchPublicResponse, resolvePublicUrl, resolvePublicHttpUrl, isPrivateAddress, isBlockedIngestHost, isPublicPinnedHost,
} = await import('./safeUrlFetch.js');

const res = ({ ok = true, status = 200, headers = {}, text = '', body = new ArrayBuffer(0) } = {}) => ({
  ok,
  status,
  headers: new Map(Object.entries(headers)), // Headers-like: supports .get()
  text: async () => text,
  arrayBuffer: async () => body,
});

beforeEach(() => {
  lookupMock.mockReset();
  fetchMock.mockReset();
  lookupMock.mockResolvedValue({ address: '93.184.216.34' }); // public
});

describe('isPublicHttpUrlSafe', () => {
  it('accepts a public https URL', async () => {
    expect(await isPublicHttpUrlSafe('https://www.pinterest.com/x.rss')).toBe(true);
  });
  it('rejects non-http(s) schemes', async () => {
    expect(await isPublicHttpUrlSafe('file:///etc/passwd')).toBe(false);
    expect(await isPublicHttpUrlSafe('ftp://host/x')).toBe(false);
  });
  it('rejects loopback / metadata host literals without resolving', async () => {
    expect(await isPublicHttpUrlSafe('http://127.0.0.1/x')).toBe(false);
    expect(await isPublicHttpUrlSafe('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(lookupMock).not.toHaveBeenCalled();
  });
  it('rejects a hostname that RESOLVES to a blocked address', async () => {
    lookupMock.mockResolvedValue({ address: '127.0.0.1' });
    expect(await isPublicHttpUrlSafe('https://evil.example.com/x')).toBe(false);
  });
});

describe('isPublicHttpUrlSafe — strict blockPrivate posture', () => {
  it('allows a private/LAN host by default but rejects it under blockPrivate', async () => {
    lookupMock.mockResolvedValue({ address: '192.168.1.50', family: 4 });
    expect(await isPublicHttpUrlSafe('https://nas.local/feed')).toBe(true);
    expect(await isPublicHttpUrlSafe('https://nas.local/feed', { blockPrivate: true })).toBe(false);
  });
  it('rejects a private IPv4 LITERAL under blockPrivate (no resolve)', async () => {
    expect(await isPublicHttpUrlSafe('http://192.168.1.5/x')).toBe(true); // LAN allowed by default
    expect(await isPublicHttpUrlSafe('http://192.168.1.5/x', { blockPrivate: true })).toBe(false);
    expect(await isPublicHttpUrlSafe('http://10.1.2.3/x', { blockPrivate: true })).toBe(false);
    expect(lookupMock).not.toHaveBeenCalled();
  });
  it('rejects an IPv6 ULA literal under blockPrivate', async () => {
    expect(await isPublicHttpUrlSafe('http://[fd12:3456:789a::1]/x', { blockPrivate: true })).toBe(false);
  });
  it('rejects a CGNAT 100.64/10 literal (Tailscale) under blockPrivate', async () => {
    expect(await isPublicHttpUrlSafe('http://100.100.100.200/x', { blockPrivate: true })).toBe(false);
    expect(await isPublicHttpUrlSafe('http://100.64.0.1/x', { blockPrivate: true })).toBe(false);
    // 100.63.x / 100.128.x are public — must NOT be blocked (literal, no resolve).
    expect(await isPublicHttpUrlSafe('http://100.63.0.1/x', { blockPrivate: true })).toBe(true);
    expect(await isPublicHttpUrlSafe('http://100.128.0.1/x', { blockPrivate: true })).toBe(true);
  });
  it('rejects a CGNAT/private address a hostname RESOLVES to under blockPrivate', async () => {
    lookupMock.mockResolvedValue({ address: '100.100.42.7', family: 4 });
    expect(await isPublicHttpUrlSafe('https://tailnet.example.com/x', { blockPrivate: true })).toBe(false);
  });
  it('rejects the deprecated IPv4-compatible IPv6 form of a private v4 under blockPrivate', async () => {
    // new URL('http://[::192.168.1.1]') normalizes to hostname [::c0a8:101] —
    // the ffff-less compatible form. It must still decode to 192.168.1.1.
    expect(await isPublicHttpUrlSafe('http://[::192.168.1.1]/x', { blockPrivate: true })).toBe(false);
    expect(await isPublicHttpUrlSafe('http://[::10.0.0.1]/x', { blockPrivate: true })).toBe(false);
  });
  it('rejects a hostname that RESOLVES to a private address under blockPrivate', async () => {
    lookupMock.mockResolvedValue({ address: '10.0.0.42', family: 4 });
    expect(await isPublicHttpUrlSafe('https://home.example.com/x', { blockPrivate: true })).toBe(false);
  });
  it('still allows a genuinely public host under blockPrivate', async () => {
    lookupMock.mockResolvedValue({ address: '93.184.216.34', family: 4 });
    expect(await isPublicHttpUrlSafe('https://example.com/x', { blockPrivate: true })).toBe(true);
  });
});

describe('fetchPublicText — strict blockPrivate + throwOnUnsafe:false (RSS feed path)', () => {
  it('returns null (no fetch, no throw) for a host that resolves private', async () => {
    lookupMock.mockResolvedValue({ address: '10.0.0.5', family: 4 });
    fetchMock.mockResolvedValue(res({ text: 'secret' }));
    // The feeds path opts out of the 400 throw so its caller can show a friendly
    // "couldn't fetch" message; the request must still never leave the box.
    expect(await fetchPublicText('https://home.example.com/feed', { blockPrivate: true, throwOnUnsafe: false })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('still THROWS a 400 for an unsafe first hop by default (route contract)', async () => {
    lookupMock.mockResolvedValue({ address: '10.0.0.5', family: 4 });
    await expect(fetchPublicText('https://home.example.com/feed', { blockPrivate: true }))
      .rejects.toMatchObject({ status: 400, code: 'UNSAFE_URL' });
  });
});

describe('resolvePublicHttpUrl — every address', () => {
  const resolve = () => resolvePublicHttpUrl('https://multi.example.com/', { blockPrivate: true, allAddresses: true });
  it('returns every vetted answer of one lookup', async () => {
    const addresses = [{ address: '2606:4700::1', family: 6 }, { address: '93.184.216.34', family: 4 }];
    lookupMock.mockResolvedValue(addresses);
    expect(await resolve()).toEqual({ safe: true, address: '2606:4700::1', family: 6, addresses });
    expect(lookupMock).toHaveBeenCalledExactlyOnceWith('multi.example.com', { all: true });
  });
  it('refuses a name when any answer is private, and when there is none', async () => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.5', family: 4 }]);
    expect(await resolve()).toEqual({ safe: false });
    lookupMock.mockResolvedValue([]);
    expect(await resolve()).toEqual({ safe: false });
  });
});

describe('isPrivateAddress — ranges that are never a public host', () => {
  it.each(['224.0.0.1', '240.0.0.1', '255.255.255.255', '192.0.0.8', 'ff02::1', 'fec0::1', '::ffff:224.0.0.1'])('blocks %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });
  it.each(['223.255.255.1', '192.0.1.1', '198.18.0.5', '2606:4700::1'])('allows %s', (ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe('assertPublicHttpUrl', () => {
  it('throws a 400 UNSAFE_URL for a blocked target', async () => {
    await expect(assertPublicHttpUrl('http://localhost/x')).rejects.toMatchObject({ status: 400, code: 'UNSAFE_URL' });
  });
  it('resolves for a safe target', async () => {
    await expect(assertPublicHttpUrl('https://example.com/x')).resolves.toBeUndefined();
  });
});

describe('fetchPublicText', () => {
  it('returns the body on a 2xx', async () => {
    fetchMock.mockResolvedValue(res({ text: '<rss/>' }));
    expect(await fetchPublicText('https://example.com/feed.rss')).toBe('<rss/>');
  });
  it('returns null on a non-ok status', async () => {
    fetchMock.mockResolvedValue(res({ ok: false, status: 404 }));
    expect(await fetchPublicText('https://example.com/feed.rss')).toBeNull();
  });
  it('follows a redirect only after revalidating the target', async () => {
    fetchMock
      .mockResolvedValueOnce(res({ status: 301, headers: { location: 'https://cdn.example.com/feed.rss' } }))
      .mockResolvedValueOnce(res({ text: 'ok' }));
    expect(await fetchPublicText('https://example.com/feed.rss')).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('discards both redirect bodies and stops after one hop', async () => {
    const cancel = vi.fn().mockResolvedValue();
    fetchMock
      .mockResolvedValueOnce({ ...res({ status: 301, headers: { location: '/second' } }), body: { cancel } })
      .mockResolvedValueOnce({ ...res({ status: 307, headers: { location: '/third' } }), body: { cancel } });
    await expect(fetchPublicResponse('https://example.com/first')).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('drops a redirect to a blocked host (fails closed)', async () => {
    fetchMock.mockResolvedValueOnce(res({ status: 302, headers: { location: 'http://169.254.169.254/x' } }));
    expect(await fetchPublicText('https://example.com/feed.rss')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('returns null (no throw) on a malformed redirect Location', async () => {
    fetchMock.mockResolvedValueOnce(res({ status: 301, headers: { location: 'http://[bad' } }));
    expect(await fetchPublicText('https://example.com/feed.rss')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('connect-time IP pinning (DNS-rebinding TOCTOU, #1859)', () => {
  it('pins the vetted address, ignoring the hostname Node would re-resolve', () => {
    const lookup = buildPinnedLookup('93.184.216.34', 4);
    // Node can ask with { all: true } → array of { address, family } entries.
    let all;
    lookup('evil.example.com', { all: true }, (_e, addrs) => { all = addrs; });
    expect(all).toEqual([{ address: '93.184.216.34', family: 4 }]);
    // net.lookup single-address shape (no `all`).
    let single;
    lookup('evil.example.com', {}, (_e, addr, fam) => { single = [addr, fam]; });
    expect(single).toEqual(['93.184.216.34', 4]);
  });

  it('derives the family when the validation result omits it', () => {
    const lookup = buildPinnedLookup('2606:2800:220:1:248:1893:25c8:1946');
    let single;
    lookup('h', {}, (_e, addr, fam) => { single = [addr, fam]; });
    expect(single).toEqual(['2606:2800:220:1:248:1893:25c8:1946', 6]);
  });

  it('hands the request a lookup pinned to the validation-time address', async () => {
    // Validation resolves the host to a PUBLIC ip; the connection is pinned to
    // that exact address so a connect-time rebind to a private ip is impossible.
    lookupMock.mockResolvedValue({ address: '93.184.216.34', family: 4 });
    fetchMock.mockResolvedValue(res({ text: 'ok' }));
    await fetchPublicText('https://rebind.example.com/x');
    const lookup = fetchMock.mock.calls[0][1].lookup;
    const callback = vi.fn();
    lookup('example.com', { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }], 4);
  });

  it('fails closed when the validation lookup fails (no unpinned connect-time re-resolve)', async () => {
    lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
    // A hostname we can't vet must not fall through to an unpinned fetch — the
    // first hop throws like any other unsafe URL and never reaches the network.
    await expect(fetchPublicText('https://unresolvable.example.com/x'))
      .rejects.toMatchObject({ status: 400, code: 'UNSAFE_URL' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await isPublicHttpUrlSafe('https://unresolvable.example.com/x')).toBe(false);
  });

  it('connects to the pinned address for a non-resolving hostname and decodes gzip', async () => {
    const { pinnedHttpRequest } = await vi.importActual('./pinnedHttpRequest.js');
    const server = await startLoopbackServer((req, response) => {
      response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' });
      response.end(gzipSync(`host:${req.headers.host}`));
    });
    try {
      const { port } = server.address();
      // Exercise the real transport directly. At the public boundary the guard
      // rejects loopback before transport, as tested above.
      const response = await pinnedHttpRequest(`http://pin.example.invalid:${port}/`, {
        lookup: buildPinnedLookup('127.0.0.1', 4),
      }, 1000);
      expect(response.headers.get('content-type')).toBe('text/plain');
      await expect(response.text()).resolves.toBe(`host:pin.example.invalid:${port}`);
    } finally {
      await closeLoopbackServer(server);
    }
  });

  it('keeps the deadline armed while the response body is stalled', async () => {
    const { pinnedHttpRequest } = await vi.importActual('./pinnedHttpRequest.js');
    const server = await startLoopbackServer((_req, response) => {
      response.write('partial');
    });
    try {
      const response = await pinnedHttpRequest(`http://127.0.0.1:${server.address().port}/`, {}, 500);
      const reader = response.body.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('partial');
      await expect(reader.read()).rejects.toMatchObject({ code: 'ECONNRESET' });
    } finally {
      server.closeAllConnections();
      await closeLoopbackServer(server);
    }
  });
});

// Streaming response double — getReader() yields the given Uint8Array chunks.
const streamRes = (chunks, { headers = {}, ok = true, status = 200 } = {}) => {
  let i = 0;
  const cancel = vi.fn(async () => {});
  return {
    ok,
    status,
    headers: new Map(Object.entries(headers)),
    arrayBuffer: async () => new ArrayBuffer(0),
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
        cancel,
        releaseLock: () => {},
      }),
      _cancel: cancel,
    },
  };
};

describe('fetchPublicText — opt-in maxBytes cap', () => {
  const enc = (s) => new TextEncoder().encode(s);

  it('returns the streamed text when within the cap', async () => {
    fetchMock.mockResolvedValue(streamRes([enc('hel'), enc('lo')]));
    expect(await fetchPublicText('https://example.com/page', { maxBytes: 1024 })).toBe('hello');
  });

  it('calls onOversize only when the cap is exceeded', async () => {
    const onOversize = vi.fn();
    fetchMock.mockResolvedValue(res({ text: 'hello' }));
    await fetchPublicText('https://example.com/page', { maxBytes: 1024, onOversize });
    expect(onOversize).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(res({ text: 'x', headers: { 'content-length': String(99 * 1024 * 1024) } }));
    expect(await fetchPublicText('https://example.com/page', { maxBytes: 1024, onOversize })).toBeNull();
    expect(onOversize).toHaveBeenCalledOnce();
  });

  it('returns null when the declared Content-Length exceeds the cap', async () => {
    fetchMock.mockResolvedValue(res({ text: 'x', headers: { 'content-length': String(99 * 1024 * 1024) } }));
    expect(await fetchPublicText('https://example.com/page', { maxBytes: 1024 })).toBeNull();
  });

  it('aborts a no-Content-Length body that exceeds the cap (bounds peak memory)', async () => {
    const r = streamRes([new Uint8Array(600), new Uint8Array(600)]); // 1200 > cap
    fetchMock.mockResolvedValue(r);
    expect(await fetchPublicText('https://example.com/page', { maxBytes: 1024 })).toBeNull();
    expect(r.body._cancel).toHaveBeenCalled();
  });

  it('keeps the uncapped res.text() path when maxBytes is not passed', async () => {
    // A response with NO readable stream still works without maxBytes —
    // proving existing callers see no behavior change.
    fetchMock.mockResolvedValue(res({ text: 'plain body' }));
    expect(await fetchPublicText('https://example.com/page')).toBe('plain body');
  });
});

describe('fetchPublicBinary', () => {
  it('returns the buffer + content-type from a non-streaming response (fallback)', async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    fetchMock.mockResolvedValue(res({ body: bytes, headers: { 'content-type': 'image/jpeg' } }));
    const out = await fetchPublicBinary('https://i.pinimg.com/736x/x.jpg');
    expect(out.contentType).toBe('image/jpeg');
    expect(out.buffer).toBeInstanceOf(Buffer);
    expect(out.buffer.length).toBe(3);
  });
  it('rejects a body over the declared Content-Length cap', async () => {
    fetchMock.mockResolvedValue(res({ headers: { 'content-length': String(99 * 1024 * 1024) } }));
    expect(await fetchPublicBinary('https://i.pinimg.com/x.jpg', { maxBytes: 1024 })).toBeNull();
  });
  it('streams a chunked body and concatenates within the cap', async () => {
    const r = streamRes([new Uint8Array([1, 2]), new Uint8Array([3, 4])], { headers: { 'content-type': 'image/png' } });
    fetchMock.mockResolvedValue(r);
    const out = await fetchPublicBinary('https://i.pinimg.com/x.png', { maxBytes: 1024 });
    expect(out.buffer.length).toBe(4);
    expect(out.contentType).toBe('image/png');
  });
  it('aborts a no-Content-Length body that exceeds the cap (bounds peak memory)', async () => {
    const r = streamRes([new Uint8Array(600), new Uint8Array(600)]); // 1200 > cap, no content-length
    fetchMock.mockResolvedValue(r);
    expect(await fetchPublicBinary('https://evil.example.com/x', { maxBytes: 1024 })).toBeNull();
    expect(r.body._cancel).toHaveBeenCalled(); // stream was cancelled rather than fully read
  });
});


describe('resolvePublicUrl', () => {
  it('resolves a two-redirect share chain, pins each hop and cancels every body', async () => {
    const cancel = vi.fn().mockResolvedValue();
    fetchMock.mockResolvedValueOnce({ ...res({ status: 302, ok: false, headers: { location: 'https://api.pinterest.com/url_shortener/example/redirect/' } }), body: { cancel } })
      .mockResolvedValueOnce({ ...res({ status: 302, ok: false, headers: { location: 'https://www.pinterest.com/example/board/?invite_code=example' } }), body: { cancel } })
      .mockResolvedValueOnce({ ...res(), body: { cancel } });
    expect(await resolvePublicUrl('https://pin.it/example', { timeoutMs: 8000, blockPrivate: true }))
      .toBe('https://www.pinterest.com/example/board/?invite_code=example');
    expect(lookupMock.mock.calls.map(([host]) => host)).toEqual(['pin.it', 'api.pinterest.com', 'www.pinterest.com']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, options, timeout] of fetchMock.mock.calls) {
      expect(options.lookup).toBeTypeOf('function');
      expect(timeout).toBeLessThanOrEqual(8000);
    }
    expect(cancel).toHaveBeenCalledTimes(3);
  });

  it('stops before another fetch when the shared timeout budget expires', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(100).mockReturnValue(900);
    fetchMock.mockResolvedValue(res({ status: 302, ok: false, headers: { location: '/next' } }));
    try {
      expect(await resolvePublicUrl('https://pin.it/example', { timeoutMs: 800 })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][2]).toBe(700);
    } finally {
      now.mockRestore();
    }
  });

  it('refuses a redirect outside the caller allow-list before resolving or fetching it', async () => {
    fetchMock.mockResolvedValue(res({ status: 302, ok: false, headers: { location: 'https://example.com/board' } }));
    expect(await resolvePublicUrl('https://pin.it/example', { allowUrl: (url) => url.hostname === 'pin.it' })).toBeNull();
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect whose DNS resolves private under strict policy', async () => {
    lookupMock.mockResolvedValueOnce({ address: '93.184.216.34' }).mockResolvedValueOnce({ address: '192.168.1.1' });
    fetchMock.mockResolvedValue(res({ status: 302, ok: false, headers: { location: 'https://www.pinterest.com/example/board/' } }));
    expect(await resolvePublicUrl('https://pin.it/example', { blockPrivate: true })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds redirect loops and fails closed on missing/malformed locations and network errors', async () => {
    fetchMock.mockResolvedValue(res({ status: 302, ok: false, headers: { location: '/loop' } }));
    expect(await resolvePublicUrl('https://pin.it/example', { maxRedirects: 2 })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockResolvedValue(res({ status: 302, ok: false }));
    expect(await resolvePublicUrl('https://pin.it/example')).toBeNull();
    fetchMock.mockResolvedValue(res({ status: 302, ok: false, headers: { location: 'http://[' } }));
    expect(await resolvePublicUrl('https://pin.it/example')).toBeNull();
    fetchMock.mockRejectedValue(new Error('network failure'));
    expect(await resolvePublicUrl('https://pin.it/example')).toBeNull();
  });
});

describe('fetchPublicResponse — POST', () => {
  const post = (url, options) => fetchPublicResponse(url, { method: 'POST', body: 'a=b', headers: { 'x-example': '1' }, blockPrivate: true, ...options });

  it('sends the method and body once, pinned to the vetted address', async () => {
    fetchMock.mockResolvedValue(res({ status: 202 }));
    expect((await post('https://example.com/leave')).status).toBe(202);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://example.com/leave');
    expect(options).toMatchObject({ method: 'POST', body: 'a=b', headers: { 'x-example': '1' } });
    options.lookup('rebound.example.com', {}, (_error, address) => expect(address).toBe('93.184.216.34'));
  });

  it.each([301, 302, 303, 307, 308])('returns a %s redirect instead of sending the write again', async (status) => {
    fetchMock.mockResolvedValue(res({ ok: false, status, headers: { location: 'https://other.example.com/' } }));
    expect((await post('https://example.com/leave')).status).toBe(status);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('refuses a name that resolves to a private address, and reports a lost reply as null', async () => {
    lookupMock.mockResolvedValueOnce({ address: '192.168.1.5', family: 4 });
    await expect(post('https://example.com/leave')).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await post('https://example.com/leave')).toBeNull();
  });
});

describe('IP literal canonicalization (#27760)', () => {
  const privateLiterals = [
    '::1', '::', '::0', '0:0:0:0:0:0:0:1', 'fe80::1', 'FE80::1%en0', 'fc00::1', 'fd00:ec2::254',
    'fd00:ec2:0:0:0:0:0:254', '::ffff:127.0.0.1', '::FFFF:192.168.1.1', '0:0:0:0:0:ffff:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1', '127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.169.254', '100.100.100.200',
  ];
  const publicLiterals = ['93.184.216.34', '2606:4700:4700::1111', '2606:4700:4700:0:0:0:0:1111', '::ffff:93.184.216.34'];
  const forms = (ip) => (ip.includes(':') ? [ip, `[${ip}]`] : [ip]);

  it('isPrivateAddress classifies bare, bracketed and expanded literals', () => {
    for (const ip of privateLiterals.flatMap(forms)) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of publicLiterals.flatMap(forms)) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('isPrivateAddress fails closed on anything that is not an IP literal', () => {
    for (const value of [undefined, null, '', '[]', 'localhost', 'sub.localhost', 'metadata.google.internal', 'x.com', '1.2.3', '999.1.1.1']) {
      expect(isPrivateAddress(value), String(value)).toBe(true);
    }
  });

  it('isBlockedIngestHost catches expanded IPv6 loopback, unspecified and mapped forms', () => {
    const blocked = [
      '0:0:0:0:0:0:0:1', '::0', '0:0:0:0:0:ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '[0:0:0:0:0:0:0:1]',
      '::1%lo0', 'fd00:ec2:0:0:0:0:0:254', 'LOCALHOST.',
    ];
    for (const host of blocked) expect(isBlockedIngestHost(host), host).toBe(true);
    expect(isBlockedIngestHost('2606:4700:4700::1111')).toBe(false);
  });

  it('decodes an IPv4 address carried by a NAT64, 6to4 or IPv4-translated literal', () => {
    const blocked = [
      '64:ff9b::127.0.0.1', '64:ff9b:1::7f00:1',
      // RFC 6052 /48, /56, /64, and /96 local-use NAT64 metadata & loopback layouts
      '64:ff9b:1:a9fe:a9:fe00::', '64:ff9b:1:12a9:fe:a9fe::', '64:ff9b:1:1234:a9:fea9:fe00::',
      '64:ff9b:1:1234:5678:9abc:169.254.169.254',
      '64:ff9b:1:7f00:0:100::', '64:ff9b:1:127f:0:1::', '64:ff9b:1:1234:7f:0:100::',
      // Ambiguous u=0 local-use NAT64 fails closed rather than inferring a safe public IP
      '64:ff9b:1::93.184.216.34',
      '2002:7f00:1::', '2002:7f00:1:0:0:0:0:1', '::ffff:0:127.0.0.1', '::ffff:100.100.100.200',
    ];
    const lan = [
      '64:ff9b::192.168.1.1', '64:ff9b:1:1234:5678::192.168.1.1', '2002:c0a8:101::1', '::ffff:0:10.0.0.1',
    ];
    const open = [
      '64:ff9b::93.184.216.34', '64:ff9b:1:1234:5678::93.184.216.34', '2002:5db8:d822::1', '::ffff:0:93.184.216.34', '2001:db8::7f00:1',
    ];
    for (const ip of blocked.flatMap(forms)) expect([isBlockedIngestHost(ip), isPrivateAddress(ip)], ip).toEqual([true, true]);
    for (const ip of lan.flatMap(forms)) expect([isBlockedIngestHost(ip), isPrivateAddress(ip)], ip).toEqual([false, true]);
    for (const ip of open.flatMap(forms)) expect([isBlockedIngestHost(ip), isPrivateAddress(ip)], ip).toEqual([false, false]);
  });

  it('isPublicPinnedHost refuses blocked names and every private literal', () => {
    const hosts = ['', null, 'localhost', 'LocalHost.', 'sub.localhost', 'metadata.google.internal', '192.168.1.1.',
      ...privateLiterals.flatMap(forms)];
    for (const host of hosts) expect(isPublicPinnedHost(host), String(host)).toBe(false);
  });

  it('isPublicPinnedHost admits public literals and hostnames', () => {
    for (const host of ['x.com', 'stacker.news', 'api.x.com.', ...publicLiterals.flatMap(forms)]) {
      expect(isPublicPinnedHost(host), host).toBe(true);
    }
  });
});
