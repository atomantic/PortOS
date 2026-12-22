/**
 * Pure-logic tests for the exposure scan engine (issue #2144): search-vector
 * derivation (excludes non-scan types), URL fill, and verdict classification.
 * No network/DB — recordScanVerdict is mocked so scanBroker's classify→record
 * wiring is exercised without Postgres.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('./privacyBrokers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, recordScanVerdict: vi.fn(async (brokerId, verdict, opts) => ({ id: 'case-1', brokerId, state: verdict, ...opts })) };
});
vi.mock('../catalog/catalogIngestSources.js', () => ({ fetchUrlMainText: vi.fn(async () => null) }));
vi.mock('./privacyVault.js', () => ({ listScanEligibleValues: vi.fn(async () => []) }));
// #3658 consent gate — mocked so the pass runs without a DB, and so a test can
// flip it to the refusing behaviour to prove the guard is engine-enforced.
const SELF = '00000000-0000-4000-8000-000000000001';
const { assertSubjectConsentMock } = vi.hoisted(() => ({
  assertSubjectConsentMock: vi.fn(async (id) => ({ id: id || '00000000-0000-4000-8000-000000000001' })),
}));
vi.mock('./privacySubjects.js', () => ({
  resolveSubjectId: (id) => id || SELF,
  assertSubjectConsent: assertSubjectConsentMock,
  dispatchWithSubjectConsent: async (id, purpose, start) => { await assertSubjectConsentMock(id, purpose); return start(); },
}));

const {
  buildSearchVectors, fillSearchUrl, classifyScanResult, scanBroker, probeBroker, runScanPass,
} = await import('./privacyScan.js');
const brokers = await import('./privacyBrokers.js');

describe('buildSearchVectors — excludes non-scan types', () => {
  it('groups name/email/phone/address and IGNORES ssn/passport/etc.', () => {
    const v = buildSearchVectors([
      { type: 'legal_name', value: 'Jane Q Doe' },
      { type: 'email', value: 'jane@example.com' },
      { type: 'phone', value: '+1 503 555 0100' },
      { type: 'address', value: '1 Oak Ave, Portland, OR 97201', status: 'current' },
      { type: 'address', value: '9 Old Rd, Salem, OR 97301', status: 'previous' },
      // These must never appear in the vectors even if handed in:
      { type: 'ssn', value: '123-45-6789' },
      { type: 'passport', value: 'P123' },
      { type: 'financial_account', value: 'acct-9' },
    ]);
    expect(v.names).toEqual([{ full: 'Jane Q Doe', firstName: 'Jane', middle: ['Q'], lastName: 'Doe', suffix: '' }]);
    expect(v.emails).toEqual(['jane@example.com']);
    expect(v.phones).toEqual(['+1 503 555 0100']);
    expect(v.locations).toEqual([
      { city: 'Portland', state: 'OR', status: 'current' },
      { city: 'Salem', state: 'OR', status: 'previous' },
    ]);
    // No ssn/passport/financial value leaked anywhere.
    expect(JSON.stringify(v)).not.toContain('123-45-6789');
    expect(JSON.stringify(v)).not.toContain('P123');
  });
});

describe('fillSearchUrl', () => {
  it('fills name + location tokens URL-encoded', () => {
    const url = fillSearchUrl('https://b.example/{firstName}-{lastName}/{state}', {
      name: { firstName: 'Jane', lastName: 'Doe' }, location: { state: 'OR' },
    });
    expect(url).toBe('https://b.example/Jane-Doe/OR');
  });
  it('returns null with no name', () => {
    expect(fillSearchUrl('https://b.example/{firstName}', { name: { firstName: '', lastName: '' } })).toBe(null);
  });
});

describe('classifyScanResult', () => {
  const vectors = { names: [{ full: 'Jane Q Doe' }], locations: [{ city: 'Portland', state: 'OR' }] };

  it('404 is INCONCLUSIVE (no verdict)', () => {
    const r = classifyScanResult({ status: 404, html: 'nope', vectors });
    expect(r.verdict).toBe(null);
    expect(r.inconclusive).toBe(true);
  });
  it('antibot wall → blocked (never bypassed)', () => {
    const r = classifyScanResult({ status: 200, html: 'Please complete the reCAPTCHA', vectors });
    expect(r.verdict).toBe('blocked');
  });
  it('403 → blocked', () => {
    expect(classifyScanResult({ status: 403, html: '', vectors }).verdict).toBe('blocked');
  });
  it('HTTP 429 → blocked, even when the response resembles a result page', () => {
    const r = classifyScanResult({ status: 429, html: 'No results found', vectors });
    expect(r).toMatchObject({ verdict: 'blocked', evidence: { http_status: 429 } });
  });
  it('name + location → found', () => {
    const r = classifyScanResult({ status: 200, html: 'Listing: Jane Q Doe of Portland OR', vectors });
    expect(r.verdict).toBe('found');
    expect(r.found).toBe(true);
    expect(r.evidence.match_basis).toBe('name+location');
  });
  it('name only → indirect_exposure', () => {
    const r = classifyScanResult({ status: 200, html: 'A page mentioning Jane Q Doe somewhere', vectors });
    expect(r.verdict).toBe('indirect_exposure');
  });
  it('explicit empty search results → not_found', () => {
    const r = classifyScanResult({ status: 200, html: 'No matching results found', vectors });
    expect(r.verdict).toBe('not_found');
  });
  it('readable search results without the target → not_found', () => {
    const r = classifyScanResult({ status: 200, html: '<h1>1 result found</h1><p>Example Person</p>', vectors });
    expect(r.verdict).toBe('not_found');
  });
  it('a bare CDN mention of "cloudflare" on a real result page is NOT a wall', () => {
    const r = classifyScanResult({
      status: 200,
      html: '<script src="https://cdnjs.cloudflare.com/x.js"></script> Listing: Jane Q Doe of Portland OR',
      vectors,
    });
    expect(r.verdict).toBe('found');
  });
  it('a Cloudflare interstitial ("Just a moment...") → blocked', () => {
    const r = classifyScanResult({ status: 200, html: '<title>Just a moment...</title>', vectors });
    expect(r.verdict).toBe('blocked');
  });
});

describe('classifyScanResult — echoed queries and location matching (#25197)', () => {
  const vectors = {
    names: [{ full: 'Jane Placeholder' }],
    locations: [{ city: 'Sampletown', state: 'CA' }],
  };
  const classify = (html) => classifyScanResult({ status: 200, html, vectors });
  const page = (body, head = '') => `<html><head>${head}</head><body><nav>Home Search About Privacy</nav>${body}<p>${'Filler copy for the footer. '.repeat(25)}</p></body></html>`;

  it.each([
    ['an empty-results heading that echoes the name', '<h1>No results found for Jane Placeholder</h1>'],
    ['an empty count that echoes name and location', '<h1>0 results found for Jane Placeholder in Sampletown, CA</h1>'],
    ['an empty message with no echoed name', '<h1>No results found</h1>'],
  ])('%s → not_found', (_label, body) => {
    expect(classify(page(body))).toMatchObject({ verdict: 'not_found', found: false });
  });

  it('a namesake in another state is indirect_exposure, not found', () => {
    const r = classify(page('<h1>1 result found</h1><div class="card"><h3>Jane Placeholder</h3><p>Age 41</p><p>Boise, Idaho</p></div>'));
    expect(r).toMatchObject({ verdict: 'indirect_exposure', evidence: { match_basis: 'name_only' } });
  });

  it('a positive results heading that repeats the query is not a listing', () => {
    const r = classify(page('<h1>3 results found for Jane Placeholder in Sampletown, CA</h1><div>J. Placeholder</div>'));
    expect(r.verdict).toBe('not_found');
  });

  it('an empty-results message with the name elsewhere on the page is inconclusive', () => {
    const r = classify(page('<h1>No results found for Jane Placeholder</h1><p>Related: Jane Placeholder, Sampletown, CA</p>'));
    expect(r).toMatchObject({ verdict: null, inconclusive: true, evidence: { match_basis: 'empty_results_with_name' } });
  });

  it.each([
    ['the title', page('<h1>Welcome</h1>', '<title>Jane Placeholder - People Search</title>')],
    ['a bare title element', page('<title>Jane Placeholder</title><h1>Welcome</h1>')],
    ['a search input value', page('<form><input name="q" value="Jane Placeholder"></form><h1>Welcome</h1>')],
    ['a script', page('<script>window.q = "Jane Placeholder, Sampletown, CA";</script><h1>Welcome</h1>')],
    ['a URL attribute', page('<a href="/search/Jane Placeholder/CA">Browse</a><h1>Welcome</h1>')],
  ])('a name only in %s is not a match', (_label, html) => {
    expect(['found', 'indirect_exposure']).not.toContain(classify(html).verdict);
  });

  it.each(['OR', 'IN', 'ME', 'CA'])('the state %s does not match ordinary words', (state) => {
    const v = { names: vectors.names, locations: [{ city: 'Sampletown', state }] };
    const r = classifyScanResult({
      status: 200, vectors: v,
      html: page('<div>Jane Placeholder works in a cat cafe, or more precisely a mean and ordinary bar in town.</div>'),
    });
    expect(r.verdict).toBe('indirect_exposure');
  });

  it('matches the city as a whole word only', () => {
    const r = classify(page('<div>Jane Placeholder</div><div>Sampletownship</div>'));
    expect(r.verdict).toBe('indirect_exposure');
  });

  it('requires the location near the name occurrence', () => {
    const far = `<div>Jane Placeholder</div><p>${'Unrelated copy. '.repeat(40)}</p><div>Sampletown, CA</div>`;
    expect(classify(page(far)).verdict).toBe('indirect_exposure');
  });

  it('a real listing with city and state beside the name is found', () => {
    const r = classify(page('<h1>1 result found</h1><div class="card"><h3>Jane Placeholder</h3><p>Age 41</p><p>Sampletown, CA</p></div>'));
    expect(r).toMatchObject({ verdict: 'found', evidence: { match_basis: 'name+location', matched_name: 'Jane Placeholder', matched_location: 'Sampletown' } });
  });

  it('accepts the state alone, as an upper-case token or a full name', () => {
    const stateOnly = { names: vectors.names, locations: [{ city: null, state: 'CA' }] };
    const run = (body) => classifyScanResult({ status: 200, vectors: stateOnly, html: page(body) });
    expect(run('<div>Jane Placeholder, CA</div>').verdict).toBe('found');
    expect(run('<div>Jane Placeholder lives in California</div>').verdict).toBe('found');
  });

  it('a real listing in browser-rendered plain text is found', () => {
    const text = `Search results\n1 result found\nJane Placeholder\nAge 41\nSampletown, CA\n${'Footer copy. '.repeat(60)}`;
    expect(classify(text).verdict).toBe('found');
  });
});

describe('classifyScanResult — name spellings (#25307)', () => {
  const location = { city: 'Sampletown', state: 'CA' };
  const classify = (name, body) => classifyScanResult({
    status: 200,
    vectors: buildSearchVectors([
      { type: 'legal_name', value: name },
      { type: 'address', value: `${location.city}, ${location.state}` },
    ]),
    html: `<body><h1>2 results found</h1>${body}<p>${'Footer copy. '.repeat(60)}</p></body>`,
  });
  const card = (listed) => `<div><h3>${listed}</h3><p>Sampletown, CA</p></div>`;

  it.each([
    ['Jane Quill Placeholder', card('Jane Placeholder')],
    ['Jane Quill Placeholder', card('Jane Q Placeholder')],
    ['Jane Quill Placeholder', card('Jane Q. Placeholder')],
    ['Jane Placeholder', card('Jane Q Placeholder')],
    ['Jane Placeholder', card('Placeholder, Jane')],
    ['Jane Quill Placeholder', card('Placeholder, Jane Q.')],
    ['Jane Placeholder', card('Placeholder, Jane Quill')],
    ['Jane Placeholder', '<div>Placeholder, Jane Age 41 Sampletown, CA</div>'],
    ['Placeholder, Jane', card('Jane Placeholder')],
    ['Maria Del Carmen Sol Placeholder', card('Maria Del Carmen Sol Placeholder')],
    ['Jane Placeholder', '<div><span>1 result found</span> <span>Jane Placeholder</span> <span>Sampletown, CA</span></div>'],
    ['Jane Placeholder', '<div>1 result found for Jane Placeholder Jane Placeholder, Sampletown, CA</div>'],
    ['Jane Placeholder', '<div>Jane Placeholder, Sampletown, CA Criminal: no records</div>'],
    ['Jane Placeholder', '<nav>About Privacy</nav><h3>Placeholder, Jane</h3><p>Sampletown, CA</p>'],
    ['Jane Placeholder', '<table><tr><td>Jane</td><td>Placeholder</td><td>Sampletown, CA</td></tr></table>'],
    ['Jane Quill Placeholder', '<table><tr><td>Jane</td><td>Quill</td><td>Placeholder</td><td>Sampletown, CA</td></tr></table>'],
    ['Jane Placeholder', '<table><tr><td>Jane Placeholder</td><td>no results</td><td>Sampletown, CA</td></tr></table>'],
    ['Jane Placeholder', '<table><tr><td>Jane Placeholder</td><td>Sampletown, CA</td><td>no records</td></tr></table>'],
  ])('%s is found in %s', (name, body) => {
    expect(classify(name, body)).toMatchObject({ verdict: 'found', evidence: { matched_name: name } });
  });

  it.each([
    ['Jane Quill Placeholder', card('Jane R Placeholder')],
    ['Jane Quill Placeholder', card('Placeholder, Jane R')],
    ['Jane Quill Placeholder', card('Jane Rose Placeholder')],
    ['John Placeholder Jr.', card('John Placeholder Sr.')],
    ['John Placeholder Jr.', card('Placeholder, John Sr.')],
    ['Jane Placeholder', card('Jane Sample, Alex Placeholder')],
    ['Jane Placeholder', card('Alex Placeholder, Jane Sample')],
    ['Jane Placeholder', card('Jane and John Placeholder')],
    ['Jane Placeholder', '<div>Jane</div><div>Sample</div><div>Placeholder</div>'],
    ['Jane Placeholder', '<div>Jane Placeholder: 2 results found</div>'],
    ['Jane Placeholder', '<div>3 results for "Jane Q Placeholder" in Sampletown, California</div>'],
    ['Jane Placeholder', '<div>No records found for Jane Placeholder</div>'],
    ['Jane Placeholder', '<table><tr><td>Jane Sample</td><td>Alex Placeholder</td><td>Sampletown, CA</td></tr></table>'],
    ['Jane Quill Placeholder', '<table><tr><td>Placeholder, Jane Rose</td><td>Sampletown, CA</td></tr></table>'],
    ['Jane Placeholder', '<table><tr><td>3 results found for</td><td>Jane Placeholder</td></tr></table>'],
  ])('%s is not listed by %s', (name, body) => {
    expect(classify(name, body)).toMatchObject({ verdict: 'not_found' });
  });

  it('a stripped query location does not stand in for a namesake\'s', () => {
    const body = `<div>2 results found in Sampletown, CA</div>${'<div>Other listing copy.</div>'.repeat(20)}<div>Jane Placeholder, Boise, Idaho</div>`;
    expect(classify('Jane Placeholder', body).verdict).toBe('indirect_exposure');
  });

  it('keeps table cells apart in browser-rendered text', async () => {
    const vectors = buildSearchVectors([{ type: 'legal_name', value: 'Jane Placeholder' }]);
    const probed = await probeBroker({ id: 'b', urls: { search: 'https://b.example/{firstName}-{lastName}' } }, vectors, {
      fetchImpl: async () => ({ status: 403, text: async () => '' }),
      browserFetch: async () => ({ status: 200, text: '2 results found\nJane Sample\tAlex Placeholder\tSampletown, CA' }),
      urlSafe: async () => true,
    });
    expect(probed.verdict).toBe('not_found');
  });

  it('searches the surname, not the suffix', async () => {
    const vectors = buildSearchVectors([{ type: 'legal_name', value: 'John Placeholder Jr.' }]);
    const fetchImpl = vi.fn(async () => ({ status: 404, text: async () => '' }));
    await probeBroker({ id: 'b', urls: { search: 'https://b.example/{firstName}-{lastName}' } }, vectors, { fetchImpl, urlSafe: async () => true });
    expect(fetchImpl).toHaveBeenCalledWith('https://b.example/John-Placeholder', expect.anything());
  });
});

describe('classifyScanResult — "no records" as a field value (#25350)', () => {
  const vectors = {
    names: [{ full: 'Jane Placeholder' }],
    locations: [{ city: 'Sampletown', state: 'CA' }],
  };
  const classify = (body) => classifyScanResult({
    status: 200, vectors, html: `<body>${body}<p>${'Footer copy. '.repeat(60)}</p></body>`,
  });
  const lines = (...rows) => rows.map((row) => `<div>${row}</div>`).join('');
  const listing = ['1 result found', 'Jane Placeholder', 'Sampletown, CA'];

  it.each([
    ['one field', lines(...listing, 'Criminal', 'no records')],
    ['several fields', lines(...listing, 'Criminal:', 'No records.', 'Liens & Judgments', 'no records')],
    ['a label and value on one line', lines(...listing, 'Bankruptcy: no records')],
    ['a table row', `${lines(...listing)}<table><tr><td>Criminal Records</td><td>no records</td></tr></table>`],
  ])('%s under a listing is found', (_label, body) => {
    expect(classify(body)).toMatchObject({ verdict: 'found' });
  });

  it.each([
    ['the repeated name', lines('Jane Placeholder', 'No records')],
    ['the repeated name and location', lines('Jane Placeholder', 'Sampletown, CA', 'No records')],
    ['the repeated city', lines('Jane Placeholder', 'Sampletown', 'No records')],
    ['an earlier message on the same line', lines(...listing, 'No results: Criminal Records: no records')],
    ['a results heading', lines('Jane Placeholder', 'Search Results', 'No records')],
    ['a generic page heading', lines('Jane Placeholder', 'Sampletown, CA', 'People Directory', 'No records')],
    ['a label with no listing above', lines('Criminal', 'No records', 'Jane Placeholder', 'Sampletown, CA')],
    ['a second, unlabelled message', lines(...listing, 'Criminal', 'no records', 'Related people', 'Sampletown, CA', 'No records')],
  ])('"no records" after %s is still an empty-results message', (_label, body) => {
    expect(classify(body)).toMatchObject({ verdict: null, inconclusive: true });
  });
});

describe('classifyScanResult — repeated searches in other wordings (#25308)', () => {
  const vectors = buildSearchVectors([
    { type: 'legal_name', value: 'Jane Placeholder' },
    { type: 'address', value: 'Sampletown, CA' },
  ]);
  const block = (name) => `<div><h3>${name}</h3><p>Sampletown, CA</p></div>`;
  const others = block('Alex Sample') + block('John Example') + block('Mary Specimen');
  const card = block('Jane Placeholder');
  const page = (body) => `<body>${body}<p>${'Footer copy. '.repeat(60)}</p></body>`;
  const classify = (body) => classifyScanResult({ status: 200, vectors, html: page(body) });
  const QUERY = 'Jane Placeholder in Sampletown, CA';

  it.each([
    `We found 3 results for ${QUERY}`,
    `There are 0 people named ${QUERY}`,
    `We could not find ${QUERY}`,
    `We couldn't find any results for ${QUERY}`,
    `We couldn’t find any results for ${QUERY}`,
    `We weren't able to find a match for ${QUERY}`,
    `Sorry, we cannot locate ${QUERY}`,
    `We did not find anyone named ${QUERY}`,
    `Nobody named ${QUERY} was located`,
    `0 records found for ${QUERY}`,
    `Your search for ${QUERY} did not return any results`,
    `Showing 1 - 10 of 24 results for ${QUERY}`,
    `3 possible matches for ${QUERY}`,
    `We found 12 public records for Jane Placeholder living in Sampletown, CA`,
    `3 people found with the name ${QUERY}`,
  ])('"%s" is not a listing', (echo) => {
    expect(classify(`<div>${echo}</div>${others}`)).toMatchObject({ verdict: 'not_found' });
  });

  it.each(['We found 3 results for', 'There are 5 people named', 'Search results for'])(
    'keeps the card under "%s" found', (lead) => {
      expect(classify(`<h2>${lead} ${QUERY}</h2>${others}${card}`)).toMatchObject({ verdict: 'found' });
    },
  );

  it.each([
    ['a heading over other people', `<h1>${QUERY}</h1><p>12 results found</p>${others}`],
    ['a heading split across tags', `<h1><span>Jane</span> <span>Placeholder</span></h1><p>12 records found</p>${others}`],
    ['a nav', `<nav>${QUERY}</nav><p>2 results found</p>${others}`],
    ['a breadcrumb', `<div class="site breadcrumbs"><div>Home</div><span>Jane Placeholder</span></div><p>2 results found</p>${others}`],
  ])('a name only in %s is inconclusive', (_label, body) => {
    expect(classify(body)).toMatchObject({ verdict: null, inconclusive: true, evidence: { match_basis: 'heading_only' } });
  });

  it.each([
    ['a profile heading on a page with no count', '<h1>Jane Placeholder</h1><p>Age 41, Sampletown, CA</p>'],
    ['a card under a repeated heading', `<h1>${QUERY}</h1><p>12 results found</p>${others}${card}`],
    ['a card beside a breadcrumb', `<ol class="breadcrumb"><li>Jane Placeholder</li></ol><p>1 result found</p>${card}`],
    ['a card inside a wrapper that only mentions breadcrumbs', `<div class="has-breadcrumbs">${card}</div>`],
    ['a card after a script that quotes a tag', `<script>const open = '<nav>';</script><p>1 result found</p>${card}`],
    ['a card above help that asks a question', `${card}<p>Couldn't find any records you need? Try a nickname.</p>`],
    ['a card above conditional help', `${card}<p>If you could not find any records, search again.</p>`],
    ['a card above help about another person', `${card}<p>Can't find the person you want? Search again.</p>`],
    ['a card with a zero count field', `${card}<div>Criminal Records</div><div>0 records found</div>`],
  ])('%s is found', (_label, body) => {
    expect(classify(body)).toMatchObject({ verdict: 'found' });
  });

  // Browser-rendered text has no heading tags.
  const rendered = (text) => probeBroker({ id: 'b', urls: { search: 'https://b.example/{firstName}-{lastName}' } }, vectors, {
    fetchImpl: async () => ({ status: 403, text: async () => '' }),
    browserFetch: async () => ({ status: 200, text }),
    urlSafe: async () => true,
  });
  const strangers = 'Alex Sample\nSampletown, CA\n'.repeat(12);

  it('a rendered heading above a results count is not a listing', async () => {
    // The rendered page yields no verdict, so the HTTP wall stands.
    expect(await rendered(`${QUERY}\n12 results found\n${strangers}`)).toMatchObject({ verdict: 'blocked' });
    expect(classifyScanResult({ status: 200, vectors, plainText: true, html: `${QUERY}\n12 results found\n${strangers}` }))
      .toMatchObject({ verdict: null, evidence: { match_basis: 'heading_only' } });
  });

  it.each([
    ['a card under that heading', `${QUERY}\n12 results found\nJane Placeholder\nSampletown, CA\n`],
    ['a one-line card under the count', `1 result found\n${QUERY}\n`],
    ['a profile with no count', 'Jane Placeholder, Sampletown, CA\nAge 41\n'],
  ])('%s is found in rendered text', async (_label, text) => {
    expect(await rendered(text)).toMatchObject({ verdict: 'found' });
  });
});

describe('scanBroker — classify → record wiring', () => {
  const vectors = { names: [{ full: 'Jane Q Doe', firstName: 'Jane', lastName: 'Doe' }], locations: [{ city: 'Portland', state: 'OR' }] };
  const broker = { id: 'spokeo', urls: { search: 'https://b.example/{firstName}-{lastName}/{state}' } };

  afterEach(() => vi.useRealTimers());

  it.each(['read failure', 'deadline'])('keeps an HTTP 200 body %s inconclusive without recording not_found', async (failure) => {
    vi.useFakeTimers();
    brokers.recordScanVerdict.mockClear();
    const browserFetch = vi.fn();
    let started;
    const bodyStarted = new Promise(resolve => { started = resolve; });
    let requestSignal;
    const fetchImpl = vi.fn(async (_url, { signal }) => {
      requestSignal = signal;
      return { status: 200, text: () => {
        started();
        if (failure === 'read failure') return Promise.reject(new Error('broken body'));
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('body aborted')), { once: true }));
      } };
    });
    const pending = scanBroker(broker, vectors, { fetchImpl, browserFetch, urlSafe: async () => true });
    await bodyStarted;
    if (failure === 'deadline') {
      await vi.advanceTimersByTimeAsync(15000);
      expect(requestSignal.aborted).toBe(true);
    }
    expect(await pending).toEqual({ skipped: true, reason: 'fetch_failed' });
    expect(brokers.recordScanVerdict).not.toHaveBeenCalled();
    expect(browserFetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records a found verdict from the HTTP lane', async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200, text: async () => 'Found: Jane Q Doe in Portland, OR — full profile' }));
    const kase = await brokers.recordScanVerdict;
    kase.mockClear();
    const res = await scanBroker(broker, vectors, { fetchImpl, urlSafe: async () => true });
    expect(brokers.recordScanVerdict).toHaveBeenCalledWith('spokeo', 'found', expect.objectContaining({ found: true }));
    expect(res.state).toBe('found');
  });

  it('records the vault records behind a found listing URL, and none when nothing is listed', async () => {
    const sourced = { ...vectors, sources: [{ id: 'name-1', version: '1' }, { id: 'addr-1', version: '2' }] };
    const found = await probeBroker(broker, sourced, {
      fetchImpl: async () => ({ status: 200, text: async () => 'Found: Jane Q Doe in Portland, OR — full profile' }), urlSafe: async () => true,
    });
    expect(found.evidence).toMatchObject({ listing_urls: ['https://b.example/Jane-Doe/OR'], source_record_ids: ['name-1', 'addr-1'] });
    const walled = await probeBroker(broker, sourced, {
      fetchImpl: async () => ({ status: 403, text: async () => 'Access denied' }), browserFetch: async () => null, urlSafe: async () => true,
    });
    expect(walled.evidence).toMatchObject({ listing_urls: [], source_record_ids: [] });
  });

  it('skips a broker with no search URL (blind-scan not possible here)', async () => {
    brokers.recordScanVerdict.mockClear();
    const res = await scanBroker({ id: 'x', urls: {} }, vectors, { urlSafe: async () => true });
    expect(res).toEqual({ skipped: true, reason: 'no_search_url' });
    expect(brokers.recordScanVerdict).not.toHaveBeenCalled();
  });

  it('does NOT record on a 404 (inconclusive → stays unscanned)', async () => {
    brokers.recordScanVerdict.mockClear();
    const fetchImpl = vi.fn(async () => ({ status: 404, text: async () => 'not found' }));
    const res = await scanBroker(broker, vectors, { fetchImpl, urlSafe: async () => true });
    expect(res.skipped).toBe(true);
    expect(brokers.recordScanVerdict).not.toHaveBeenCalled();
  });

  it('skips when the URL is unsafe (SSRF guard)', async () => {
    const res = await scanBroker(broker, vectors, { urlSafe: async () => false });
    expect(res).toEqual({ skipped: true, reason: 'unsafe_or_unfillable_url' });
  });

  it('escalates a 403 wall to the browser lane and records its verdict', async () => {
    brokers.recordScanVerdict.mockClear();
    const fetchImpl = vi.fn(async () => ({ status: 403, text: async () => 'Access denied' }));
    // Substantive real-Chrome page (long enough to not look like a JS shell).
    const page = `Listing: Jane Q Doe in Portland, OR — full profile. ${'x'.repeat(700)}`;
    const browserFetch = vi.fn(async () => ({ status: 200, text: page }));
    const res = await scanBroker(broker, vectors, { fetchImpl, browserFetch, urlSafe: async () => true });
    expect(browserFetch).toHaveBeenCalledWith('https://b.example/Jane-Doe/OR');
    expect(res.state).toBe('found');
  });

  it('records blocked (with the search URL as evidence) when the browser lane also walls', async () => {
    brokers.recordScanVerdict.mockClear();
    const fetchImpl = vi.fn(async () => ({ status: 403, text: async () => 'Access denied' }));
    const browserFetch = vi.fn(async () => null);
    const res = await scanBroker(broker, vectors, { fetchImpl, browserFetch, urlSafe: async () => true });
    expect(res.state).toBe('blocked');
    expect(brokers.recordScanVerdict).toHaveBeenCalledWith('spokeo', 'blocked', expect.objectContaining({
      evidence: expect.objectContaining({ match_basis: 'antibot_wall', search_url: 'https://b.example/Jane-Doe/OR' }),
    }));
  });

  it('does NOT adopt a shell-length browser page on a wall (stays blocked, not not_found)', async () => {
    brokers.recordScanVerdict.mockClear();
    const fetchImpl = vi.fn(async () => ({ status: 403, text: async () => 'Access denied' }));
    const browserFetch = vi.fn(async () => ({ status: 200, text: 'Loading' }));
    const res = await scanBroker(broker, vectors, { fetchImpl, browserFetch, urlSafe: async () => true });
    expect(res.state).toBe('blocked');
  });

  it('adopts a SHORT browser page after a wall when it carries a positive name signal', async () => {
    brokers.recordScanVerdict.mockClear();
    const fetchImpl = vi.fn(async () => ({ status: 403, text: async () => 'Access denied' }));
    // Concise real result page (< JS-shell length) naming the person + city.
    const browserFetch = vi.fn(async () => ({ status: 200, text: 'Jane Q Doe — Portland, OR. 1 record.' }));
    const res = await scanBroker(broker, vectors, { fetchImpl, browserFetch, urlSafe: async () => true });
    expect(res.state).toBe('found');
  });

  it('a 404 carrying an incidental antibot token stays inconclusive (no wall escalation)', async () => {
    brokers.recordScanVerdict.mockClear();
    const fetchImpl = vi.fn(async () => ({ status: 404, text: async () => 'Not found — report a problem (reCAPTCHA)' }));
    const browserFetch = vi.fn(async () => ({ text: `Nobody here. ${'x'.repeat(700)}` }));
    const res = await scanBroker(broker, vectors, { fetchImpl, browserFetch, urlSafe: async () => true });
    expect(res.skipped).toBe(true);
    expect(browserFetch).not.toHaveBeenCalled();
    expect(brokers.recordScanVerdict).not.toHaveBeenCalled();
  });
});

describe('probeBroker — several legal names (#25348)', () => {
  const broker = { id: 'b', urls: { search: 'https://b.example/{firstName}-{lastName}' } };
  const FIRST = 'https://b.example/Jane-Former';
  const SECOND = 'https://b.example/Jane-Current';
  const vectorsFor = (...names) => buildSearchVectors(names.map((value) => ({ type: 'legal_name', value })));
  const filler = 'Search tips and site copy. '.repeat(30);
  const pages = {
    empty: { status: 200, html: `<h1>0 results found</h1><p>${filler}</p>` },
    listed: { status: 200, html: `<h1>1 result found</h1><h3>Jane Current</h3><p>${filler}</p>` },
    walled: { status: 403, html: 'Access denied' },
    limited: { status: 429, html: '' },
    missing: { status: 404, html: '' },
  };
  const probe = async (byUrl, vectors = vectorsFor('Jane Former', 'Jane Current')) => {
    const fetchImpl = vi.fn(async (url) => {
      const page = pages[byUrl[url]];
      if (!page) throw new Error('network down');
      return { status: page.status, text: async () => page.html };
    });
    const probed = await probeBroker(broker, vectors, { fetchImpl, browserFetch: async () => null, urlSafe: async () => true });
    return { probed, requested: fetchImpl.mock.calls.map(([url]) => url) };
  };

  it('finds a listing filed under the second name and cites that search', async () => {
    const { probed, requested } = await probe({ [FIRST]: 'empty', [SECOND]: 'listed' });
    expect(requested).toEqual([FIRST, SECOND]);
    expect(probed).toMatchObject({ verdict: 'indirect_exposure', url: SECOND, evidence: { search_url: SECOND } });
  });

  it('reports found, with the producing URL as the listing', async () => {
    const vectors = buildSearchVectors([
      { type: 'legal_name', value: 'Jane Former' },
      { type: 'legal_name', value: 'Jane Current' },
      { type: 'address', value: '1 Oak Ave, Sampletown, CA 90000' },
    ]);
    const listed = { status: 200, text: async () => '<h1>1 result found</h1><p>Jane Current, Sampletown, CA</p>' };
    const empty = { status: 200, text: async () => pages.empty.html };
    const probed = await probeBroker(broker, vectors, { fetchImpl: async (url) => (url === SECOND ? listed : empty), urlSafe: async () => true });
    expect(probed).toMatchObject({ verdict: 'found', evidence: { search_url: SECOND, listing_urls: [SECOND] } });
  });

  it('reports not_found only when every search came back empty', async () => {
    expect((await probe({ [FIRST]: 'empty', [SECOND]: 'empty' })).probed.verdict).toBe('not_found');
  });

  it.each([
    ['walled', 'blocked'],
    ['missing', null],
    ['dropped', undefined],
  ])('does not report not_found when the other search is %s', async (second, verdict) => {
    const { probed } = await probe({ [FIRST]: 'empty', [SECOND]: second });
    expect(probed.verdict).toBe(verdict);
  });

  it.each(['walled', 'limited'])('stops searching a broker that answers %s', async (first) => {
    const { probed, requested } = await probe({ [FIRST]: first, [SECOND]: 'listed' });
    expect(requested).toEqual([FIRST]);
    expect(probed).toMatchObject({ verdict: 'blocked', evidence: { search_url: FIRST } });
  });

  it.each([['dropped', 'missing'], ['missing', 'dropped']])('keeps the fetched response when one search is %s and the other %s', async (first, second) => {
    const { probed } = await probe({ [FIRST]: first, [SECOND]: second });
    expect(probed).toMatchObject({ skipped: true, reason: 'http_404' });
  });

  it('does not report not_found when one name cannot be searched', async () => {
    const { probed } = await probe({ [FIRST]: 'empty' }, vectorsFor('Jane Former', ','));
    expect(probed).toEqual({ skipped: true, reason: 'unsafe_or_unfillable_url' });
  });

  it('shares one search between records with the same first and last name', async () => {
    const { requested } = await probe({}, vectorsFor('Jane Former', 'Jane Q Former', 'jane former Jr.', 'Former, Jane'));
    expect(requested).toEqual([FIRST]);
  });
});

// ─── Consent gate (issue #3658) ─────────────────────────────────────────────
// NO CONSENT, NO ACTION. The scan pass must refuse a subject with no consent row
// BEFORE it decrypts a single vault value or fetches a single broker page — the
// refusal lives in the service, not in the UI that hides the Scan button.
describe('runScanPass consent gate — engine-enforced (#3658, #8332)', () => {
  it('refuses a subject without broker_scan consent (e.g. pii_vault only), before reading the vault', async () => {
    // Scope-aware stand-in for the real gate: this subject holds ONLY the
    // local-vault grant, so any broker purpose is refused.
    assertSubjectConsentMock.mockImplementationOnce(async (id, { scope }) => {
      if (scope === 'pii_vault') return { id };
      const err = new Error('no consent');
      err.status = 403;
      err.code = 'SUBJECT_CONSENT_REQUIRED';
      throw err;
    });
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockClear();
    await expect(runScanPass({ subjectId: 'subject-2' }))
      .rejects.toMatchObject({ code: 'SUBJECT_CONSENT_REQUIRED' });
    expect(vault.listScanEligibleValues).not.toHaveBeenCalled();
    expect(brokers.recordScanVerdict).not.toHaveBeenCalled();
  });

  it('scanBroker refuses a direct single-broker call without broker_scan consent, before any fetch', async () => {
    assertSubjectConsentMock.mockImplementationOnce(async () => {
      const err = new Error('no consent');
      err.status = 403;
      err.code = 'SUBJECT_CONSENT_REQUIRED';
      throw err;
    });
    const fetchImpl = vi.fn();
    const browserFetch = vi.fn();
    const broker = { id: 'b1', search: { url_template: 'https://broker.example.com/{firstName}-{lastName}' } };
    await expect(scanBroker(broker, { names: [{ full: 'Jane Doe', firstName: 'Jane', lastName: 'Doe' }], locations: [] }, {
      fetchImpl, browserFetch, urlSafe: async () => true, subjectId: 'subject-2',
    })).rejects.toMatchObject({ code: 'SUBJECT_CONSENT_REQUIRED' });
    expect(assertSubjectConsentMock).toHaveBeenLastCalledWith('subject-2', expect.objectContaining({ scope: 'broker_scan' }));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(browserFetch).not.toHaveBeenCalled();
    expect(brokers.recordScanVerdict).not.toHaveBeenCalled();
  });

  it('checks consent for the resolved subject and scopes the vault read to it', async () => {
    const vault = await import('./privacyVault.js');
    vault.listScanEligibleValues.mockClear();
    vault.listScanEligibleValues.mockResolvedValue([]);
    const result = await runScanPass({ subjectId: 'subject-2' });
    expect(assertSubjectConsentMock).toHaveBeenCalledWith('subject-2', { scope: 'broker_scan', action: 'broker exposure scan' });
    expect(vault.listScanEligibleValues).toHaveBeenCalledWith({ subjectId: 'subject-2' });
    // No name vector ⇒ the pass short-circuits without touching a broker.
    expect(result.reason).toBe('no_scan_vectors');
  });
});
