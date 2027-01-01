// #28168: source checks through the real public-address guard, with a fake network and store.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ enabled: true, report: null, saved: null, announced: [], routes: {}, requests: [], open: new Map(), mostOpen: new Map() }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async () => state.enabled }));
vi.mock('./store.js', () => ({
  readReport: async () => state.report,
  saveSourceChecks: async (_id, sources) => { state.saved = sources; return true; },
  announce: (ids) => { state.announced.push(...ids); },
}));
vi.mock('node:dns/promises', () => ({ default: { lookup: async (host) => ({ address: host === 'inside.example.com' ? '10.0.0.5' : '203.0.113.10', family: 4 }) } }));
vi.mock('../../lib/pinnedHttpRequest.js', () => ({
  pinnedHttpRequest: async (url) => {
    const { hostname } = new URL(url);
    state.requests.push(url);
    state.open.set(hostname, (state.open.get(hostname) ?? 0) + 1);
    state.mostOpen.set(hostname, Math.max(state.mostOpen.get(hostname) ?? 0, state.open.get(hostname)));
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    state.open.set(hostname, state.open.get(hostname) - 1);
    const route = state.routes[url];
    if (!route) throw new Error('connection refused');
    return route();
  },
}));

const { cancelSourceChecks, isCheckingSources, startSourceCheck } = await import('./sourceChecks.js');

const ID = '00000000-0000-4000-8000-000000000001';
const page = (body, type = 'text/html; charset=utf-8', status = 200) => () => new Response(body, { status, headers: { 'content-type': type } });
const redirect = (location) => () => new Response(null, { status: 302, headers: { location } });
const source = (number, url, quote = 'Otters hold hands.') => ({ number, title: 'Example page', url, quote });
const report = (sources) => ({ id: ID, status: 'complete', body: 'They do [1].', sources });

async function check(sources) {
  state.report = report(sources);
  await expect(startSourceCheck(ID)).resolves.toMatchObject({ checking: true, body: 'They do [1].' });
  await vi.waitFor(() => expect(isCheckingSources(ID)).toBe(false));
  return state.saved?.map((item) => item.check);
}

beforeEach(() => {
  Object.assign(state, { enabled: true, report: null, saved: null, announced: [], routes: {}, requests: [] });
  state.open.clear();
  state.mostOpen.clear();
});

describe('checking sources', () => {
  it('finds quotes, reads each address once and one page of a site at a time, and keeps the report', async () => {
    state.routes = {
      'https://example.com/a': page('<p>Otters <b>hold</b>\nhands&rsquo; paws &amp; more. Otters hold hands.</p>'),
      'https://example.com/b': page('Nothing of the sort.', 'text/plain'),
      'https://example.org/moved': redirect('https://example.org/new'),
      'https://example.org/new': page('<p>Otters hold hands.</p>'),
    };
    const sources = [
      source(1, 'https://example.com/a'), source(2, 'https://example.com/a#part', 'hands’ paws'),
      source(3, 'https://example.com/b'), source(4, 'https://example.org/moved'),
    ];
    const checks = await check(sources);
    expect(checks.map((item) => item.result)).toEqual(['found', 'found', 'not_found', 'found']);
    expect(checks[0]).toMatchObject({ excerpt: expect.stringContaining('Otters hold hands'), checkedAt: expect.any(String) });
    expect(state.requests.filter((url) => url.startsWith('https://example.com/a'))).toHaveLength(1);
    expect(state.mostOpen.get('example.com')).toBe(1);
    expect(state.saved.map(({ check: _check, ...rest }) => rest)).toEqual(sources);
    // Announced when it starts and again once it is no longer running.
    expect(state.announced).toEqual([ID, ID]);
  });

  it.each([
    ['a redirect to a private address', redirect('http://192.168.1.5/admin'), /could not be reached, or it redirected/],
    ['a redirect to a name that resolves to one', redirect('https://inside.example.com/'), /could not be reached, or it redirected/],
    ['an oversized page', page('Otters hold hands. '.repeat(120_000)), /too large/],
    ['a PDF', page('%PDF-1.7 Otters hold hands.', 'application/pdf'), /not text/],
    ['a PDF without a content type', () => new Response(new TextEncoder().encode('%PDF-1.7 Otters hold hands.')), /not text/],
    ['a refusal', page('Otters hold hands.', 'text/html', 403), /HTTP 403/],
    ['an unreachable page', undefined, /could not be reached/],
    ['a page with no text', page('<script>app()</script>'), /no readable text/],
    ['another text encoding', page(new Uint8Array([79, 116, 116, 233, 114, 115])), /encoding/],
  ])('cannot check %s, and asks nothing private', async (_name, route, reason) => {
    state.routes = { 'https://example.com/a': route };
    const [result] = await check([source(1, 'https://example.com/a')]);
    expect(result).toMatchObject({ result: 'unchecked', reason: expect.stringMatching(reason) });
    expect(state.requests).toEqual(['https://example.com/a']);
  });

  it('refuses a private first address, and does not look for an empty quote', async () => {
    state.routes = { 'https://example.com/a': page('Otters hold hands.') };
    const checks = await check([source(1, 'http://127.0.0.1:5555/api'), source(2, 'https://example.com/a', '""')]);
    expect(checks).toMatchObject([
      { result: 'unchecked', reason: 'PortOS does not open this address.' },
      { result: 'unchecked', reason: expect.stringContaining('no quote') },
    ]);
    expect(state.requests).toEqual(['https://example.com/a']);
  });

  it('runs one check per report at a time', async () => {
    state.report = report([source(1, 'https://example.com/a')]);
    const first = startSourceCheck(ID);
    await expect(startSourceCheck(ID)).rejects.toMatchObject({ status: 409, code: 'RESEARCH_CHECK_RUNNING' });
    await first;
    await vi.waitFor(() => expect(isCheckingSources(ID)).toBe(false));
  });

  it('saves nothing when it is stopped', async () => {
    state.report = report([source(1, 'https://example.com/a')]);
    await startSourceCheck(ID);
    cancelSourceChecks();
    await vi.waitFor(() => expect(isCheckingSources(ID)).toBe(false));
    expect(state.saved).toBeNull();
  });

  it('refuses an unfinished report and a feature that is off, and frees the report', async () => {
    state.report = { id: ID, status: 'partial', sources: null };
    await expect(startSourceCheck(ID)).rejects.toMatchObject({ code: 'RESEARCH_NOT_COMPLETE' });
    state.enabled = false;
    await expect(startSourceCheck(ID)).rejects.toMatchObject({ code: 'RESEARCH_FEATURE_OFF' });
    expect(isCheckingSources(ID)).toBe(false);
    expect(state.requests).toEqual([]);
  });
});
