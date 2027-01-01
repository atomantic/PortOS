/** Synthetic, fully intercepted official-UI shape; no user's browser or network requests. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { startOwnedBrowserFixture } from '../../test/browserFixture.js';
import { createStitchBrowserSession, findStitchWorkspaceUrl, withStitchBrowser } from './browser.js';

const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Stitch browser loop selector fixture', { Chrome: chrome });
const site = 'https://stitch.google.com';
const iframe = 'https://jules-web.uc.r.appspot.com';
const overview = '/loop/example-123/example-repo/loops';
const loop = `${overview}/improve-quality`;
const insight = `${loop}/insights/insight-1`;
const insight2 = `${loop}/insights/insight-2`;
const entry = { workspaceSlug: 'example-123', repoSlug: 'example-repo', loopId: 'loop-1', loopName: 'Improve quality' };
const metadata = { workspaceLabel: 'Example repo', candidate: { insightId: 'insight-1', itemId: 'item-1', insightTitle: 'Reduce duplicate code', solutionTitle: 'Extract shared helper' } };
const metadata2 = { ...metadata, candidate: { insightId: 'insight-2', itemId: 'item-2', insightTitle: 'Improve checks', solutionTitle: 'Verify invariants' } };
const imageMarker = rank => `<img alt="${rank}" src="data:image/svg+xml,%3Csvg/%3E">`;
const statusCircleMarker = (rank, { label = rank, glyph = rank, attributes = '' } = {}) =>
  `<span role="img" aria-label="${label}" data-testid="status-circle-letter" ${attributes}><span aria-hidden="true" data-testid="status-icon-letter">${glyph}</span></span>`;
const card = (rank, title, id, renderMarker = imageMarker) => `<div data-slot="clickable-card">${renderMarker(rank)}<button aria-label="View solution: ${title}">${title}</button><div data-slot="solution-row-actions"><button onclick="document.body.dataset.started='${id}'">Start</button></div></div>`;

describe.skipIf(!canRun)('Stitch browser visible recommended Start', () => {
  let fixture, context;
  beforeAll(async () => { fixture = await startOwnedBrowserFixture({ chromium, launchOptions: { executablePath: chrome, headless: true } }); }, 30000);
  afterAll(() => fixture?.close());
  afterEach(async () => { await context?.close(); context = null; });
  async function connectFor({ wrongOrigin = false, workspaceLabel = 'Example repo', loopTitle = 'Improve quality', insightTitle = 'Reduce duplicate code', insightHref = `${site}${insight}`, alternateOnly = false, duplicate = false, wrongRepo = false, dialog = false, aliasRepo = null, rateLimited = false, rateLimitNavigation = () => false, rateLimitSubresource = false, rankCards = null, rankMarker = imageMarker, holdAnimationFrames = false } = {}) {
    context = await fixture.browser.newContext({ serviceWorkers: 'block' });
    const frameOrigin = wrongOrigin ? 'https://example.invalid' : iframe;
    const contextPath = overview.replace(/\/loops$/, '/context');
    const banner = `<header><button>${workspaceLabel}</button></header><nav aria-label="Navigation"><a target="_top" href="${site}${wrongRepo ? overview.replace('example-repo', 'other-repo') : overview}">Loops</a><a target="_top" href="${site}${contextPath}">Context</a></nav>${holdAnimationFrames ? '<script>window.requestAnimationFrame=()=>0</script>' : ''}`;
    const pages = {
      [contextPath]: () => `<button role="tab" onclick="top.location.href='${site}${contextPath}?contextTab=code'">Code</button><div role="tabpanel" aria-label="Code"><a href="https://github.com/${(typeof aliasRepo === 'function' ? aliasRepo() : aliasRepo) ?? 'example/example-repo'}">Repository</a></div>`,
      [overview]: `<h2><a target="_top" onclick="sessionStorage.setItem('loop-nav','1')" href="${site}${loop}">${loopTitle}</a></h2>`,
      [loop]: `<h1>${loopTitle}</h1><section aria-label="Tasks"><a target="_top" onclick="sessionStorage.setItem('insight-nav','1')" href="${insightHref}">${insightTitle}</a><a target="_top" onclick="sessionStorage.setItem('insight-nav','1')" href="${site}${insight2}">${metadata2.candidate.insightTitle}</a></section>`,
      [insight]: `<h1>${insightTitle}</h1><div role="tabpanel" aria-label="Solutions">${rankCards ? `<h2>Alternate approaches</h2>${rankCards.map(([letter, title], i) => card(letter, title, `visible-${i}`, rankMarker)).join('')}` : `${alternateOnly ? '' : `<p>Recommended solution</p>${card('A', metadata.candidate.solutionTitle, 'A')}`}${duplicate ? `<p>Recommended solution</p>${card('A', metadata.candidate.solutionTitle, 'duplicate')}` : ''}<p>Alternate approach</p>${card('B', metadata.candidate.solutionTitle, 'B')}<p>Alternate approach</p>${card('C', metadata.candidate.solutionTitle, 'C')}`}</div>${dialog ? '<div role="dialog">Confirm?</div>' : ''}<script>if(!sessionStorage.getItem('loop-nav')||!sessionStorage.getItem('insight-nav'))document.querySelector('[role=tabpanel]').replaceChildren()</script>`,
      [insight2]: `<h1>${metadata2.candidate.insightTitle}</h1><div role="tabpanel" aria-label="Solutions"><p>Recommended solution</p>${card('A', metadata2.candidate.solutionTitle, 'A2')}<p>Alternate approach</p>${card('B', metadata2.candidate.solutionTitle, 'B2')}</div><script>if(!sessionStorage.getItem('loop-nav')||!sessionStorage.getItem('insight-nav'))document.querySelector('[role=tabpanel]').replaceChildren()</script>`,

    };
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === site && (rateLimited && url.pathname === overview || rateLimitNavigation(url))) return route.fulfill({ status: 429, body: 'Rate limited' });
      if (rateLimitSubresource && url.origin === site && url.pathname === `${overview}/asset.png`) return route.fulfill({ status: 429, body: 'Rate limited' });
      const outerPath = url.origin === site ? url.pathname : `/loop${url.pathname}`;
      if (!Object.hasOwn(pages, outerPath)) return route.abort();
      if (url.origin === site) return route.fulfill({ contentType: 'text/html', body: `<iframe src="${frameOrigin}${url.pathname.slice(5)}" style="width:800px;height:500px"></iframe><iframe src="https://accounts.google.com/hfcr" style="display:none"></iframe>${rateLimitSubresource ? `<img src="${site}${overview}/asset.png">` : ''}` });
      if (url.origin === frameOrigin) {
        const content = pages[outerPath];
        return route.fulfill({ contentType: 'text/html', body: `${banner}${typeof content === 'function' ? content() : content}` });
      }
      return route.abort();
    });
    await context.newPage(); // existing tab: adapter must never close/navigate it
    return async () => ({ browser: { close: vi.fn(async () => {}) }, context });
  }
  async function connectWorkspace({ duplicate = false, wrongRepo = false, wrongOrigin = false, wrongLoop = false } = {}) {
    context = await fixture.browser.newContext({ serviceWorkers: 'block' });
    const initial = '/loop/another-123/other-repo/loops';
    const contextPath = overview.replace(/\/loops$/, '/context');
    const workspaceMenu = `<header><button aria-haspopup="menu">Example Account Menu</button><button aria-haspopup="menu">Notifications</button><button aria-haspopup="menu" onclick="document.querySelector('[role=menu]').hidden=false">Other repo</button></header><div role="menu" hidden><a role="menuitem" data-slot="dropdown-menu-item" target="_top" href="${site}${overview}">Example repo</a>${duplicate ? `<a role="menuitem" data-slot="dropdown-menu-item" target="_top" href="${site}${overview}">Example repo</a>` : ''}</div>`;
    const banner = `<header><button>Example repo</button></header><nav aria-label="Navigation"><a target="_top" href="${site}${overview}">Loops</a><a target="_top" href="${site}${contextPath}">Context</a></nav>`;
    const pages = {
      [initial]: workspaceMenu,
      [overview]: `${banner}<h2>${wrongLoop ? 'Wrong loop' : entry.loopName}</h2>`,
      [contextPath]: `${banner}<button role="tab" onclick="top.location.href='${site}${contextPath}?contextTab=code'">Code</button><div role="tabpanel" aria-label="Code"><a href="https://github.com/example/${wrongRepo ? 'other' : 'real-repo'}">Repository</a></div>`,
    };
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === site && url.pathname === '/loop/') return route.fulfill({ contentType: 'text/html', body: `<script>setTimeout(()=>location.replace('${site}${initial}'),20)</script>` });
      const outerPath = url.origin === site ? url.pathname : `/loop${url.pathname}`;
      if (!Object.hasOwn(pages, outerPath)) return route.abort();
      const frameOrigin = wrongOrigin ? 'https://example.invalid' : iframe;
      if (url.origin === site) return route.fulfill({ contentType: 'text/html', body: `<iframe src="${frameOrigin}${url.pathname.slice(5)}${url.search}" style="width:800px;height:500px"></iframe>` });
      if (url.origin === frameOrigin) return route.fulfill({ contentType: 'text/html', body: pages[outerPath] });
      return route.abort();
    });
    await context.newPage();
    return async () => ({ browser: { close: vi.fn(async () => {}) }, context });
  }
  const workspace = { workspaceId: 'workspace-1', label: metadata.workspaceLabel, repoSlug: 'real-repo', repository: 'example/real-repo', loops: [{ loopName: entry.loopName }] };
  it('finds an exact workspace Loops URL through visible switcher and Code repository without Start', async () => {
    const connect = await connectWorkspace();
    expect(await findStitchWorkspaceUrl(workspace, { connect, timeout: 1000 })).toEqual({ url: `${site}${overview}` });
    expect(context.pages()).toHaveLength(1);
    expect(context.pages()[0].url()).toBe('about:blank');
  });
  it.each([
    [{ duplicate: true }, 'browser-workspace-unverified'],
    [{ wrongRepo: true }, 'browser-workspace-unverified'],
    [{ wrongOrigin: true }, 'browser-layout-unverified'],
    [{ wrongLoop: true }, 'browser-loop-unverified'],
  ])('refuses ambiguous or wrong workspace URL lookup %j', async (scenario, reason) => {
    await expect(findStitchWorkspaceUrl(workspace, { connect: await connectWorkspace(scenario), timeout: 1000 })).rejects.toThrow(reason);
    expect(context.pages()).toHaveLength(1);
  });

  it('rechecks an aliased browser path against the connected GitHub repo before any Start authority', async () => {
    const aliased = { ...entry, repository: 'example/real-repo' };
    const connect = await connectFor({ aliasRepo: 'example/real-repo' });
    const run = vi.fn(async () => {});
    await withStitchBrowser(aliased, metadata, run, { connect, timeout: 2000 });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('refuses alias rebinding to a different GitHub repo before recommendation authority', async () => {
    const aliased = { ...entry, repository: 'example/real-repo' };
    const connect = await connectFor({ aliasRepo: 'example/other' });
    const run = vi.fn();
    await expect(withStitchBrowser(aliased, metadata, run, { connect, timeout: 1000 })).rejects.toThrow('browser-workspace-unverified');
    expect(run).not.toHaveBeenCalled();
  });
  it.each([[2, 'B'], [3, 'C']])('selects only exact rank %s (%s) for a reviewed evaluation and rechecks the connected repo', async (rank, letter) => {
    const connect = await connectFor();
    const evaluated = { ...metadata, evaluation: true, candidate: { ...metadata.candidate, rank } };
    await withStitchBrowser({ ...entry, repository: 'example/example-repo' }, evaluated, async control => {
      await control.start(async ({ verify, click }) => { await verify(); await click(() => {}); });
      const frame = context.pages().find(p => p.url() !== 'about:blank').frames().find(f => f.url().startsWith(iframe));
      expect(await frame.locator('body').getAttribute('data-started')).toBe(letter);
    }, { connect, timeout: 2000 });
    expect(context.pages()).toHaveLength(1);
  });
  const rankCards = [['C', 'Third option'], ['A', 'Extract shared helper'], ['B', 'Second option']];
  const rankDiscovery = { ...metadata, evaluation: true, rankDiscoveryTitles: ['Second option', 'Third option', 'Extract shared helper'] };
  const visibleProof = [{ title: 'Second option', rank: 2 }, { title: 'Third option', rank: 3 }, { title: 'Extract shared helper', rank: 1 }];
  const connectedEntry = { ...entry, repository: 'example/example-repo' };
  it('collects explicit rank A/B/C under Alternate approaches without invoking any Start callback', async () => {
    const connect = await connectFor({ rankCards });
    const start = vi.fn();
    expect(await withStitchBrowser(connectedEntry, rankDiscovery, start, { connect, timeout: 1500 })).toEqual(visibleProof);
    expect(start).not.toHaveBeenCalled();
    expect(context.pages()).toHaveLength(1);
  });
  it('reads the live-shaped Stitch status circle with explicit aria-label and no alt without Start', async () => {
    const connect = await connectFor({ rankCards, rankMarker: statusCircleMarker });
    const start = vi.fn();
    expect(await withStitchBrowser(connectedEntry, rankDiscovery, start, { connect, timeout: 1500 })).toEqual(visibleProof);
    expect(start).not.toHaveBeenCalled();
    expect(context.pages()).toHaveLength(1);
  });
  it.each([
    ['native image with contradictory aria-label', rank => `<img alt="${rank}" aria-label="D" src="data:image/svg+xml,%3Csvg/%3E">`],
    ['status circle with conflicting alt', rank => statusCircleMarker(rank, { attributes: 'alt="D"' })],
    ['status circle with conflicting visible glyph', rank => statusCircleMarker(rank, { glyph: 'D' })],
    ['status circle with a hidden matching alias and visible conflicting glyph', rank => `<span role="img" aria-label="${rank}" data-testid="status-circle-letter"><span data-testid="status-icon-letter" aria-hidden="true" style="display:none">${rank}</span><span data-testid="status-icon-letter">D</span></span>`],
    ['status circle with sole hidden glyph', rank => `<span role="img" aria-label="${rank}" data-testid="status-circle-letter" style="display:inline-block;width:20px;height:20px"><span data-testid="status-icon-letter" aria-hidden="true" style="visibility:hidden">${rank}</span></span>`],
    ['status circle with sole transparent glyph', rank => `<span role="img" aria-label="${rank}" data-testid="status-circle-letter"><span style="opacity:0"><span data-testid="status-icon-letter" aria-hidden="true">${rank}</span></span></span>`],
    ['status circle with indirect label', rank => statusCircleMarker(rank, { attributes: 'aria-labelledby="unknown-label"' })],
    ['unverified role=img span', rank => `<span role="img" aria-label="${rank}">${rank}</span>`],
  ])('refuses %s during discovery without invoking Start', async (_name, rankMarker) => {
    const connect = await connectFor({ rankCards, rankMarker });
    const start = vi.fn();
    await expect(withStitchBrowser(connectedEntry, rankDiscovery, start, { connect, timeout: 1000 })).rejects.toThrow('browser-recommended-unverified');
    expect(start).not.toHaveBeenCalled();
    expect(context.pages()).toHaveLength(1);
  });
  it.each([
    [['A', 'Extract shared helper'], ['A', 'Second option'], ['C', 'Third option']],
    [['A', 'Extract shared helper'], ['B', 'Second option'], ['C', 'Wrong title']],
    [['A', 'Extract shared helper'], ['B', 'Second option']],
    [['A', 'Extract shared helper'], ['B', 'Extract shared helper'], ['C', 'Third option']],
    [['A', 'Extract shared helper'], ['B', 'Second option'], ['D', 'Third option']],
  ])('refuses ambiguous or incomplete rank cards %j', async (...cards) => {
    // Vitest expands each array row into individual positional arguments.
    const connect = await connectFor({ rankCards: cards });
    const start = vi.fn();
    await expect(withStitchBrowser(connectedEntry, rankDiscovery, start, { connect, timeout: 1000 })).rejects.toThrow('browser-recommended-unverified');
    expect(start).not.toHaveBeenCalled();
  });
  it.each([['native img', imageMarker], ['Stitch status circle', statusCircleMarker]])('revalidates the full explicit rank proof for an A %s without Recommended label before dispatch', async (_kind, rankMarker) => {
    const connect = await connectFor({ rankCards, rankMarker });
    const selected = { ...metadata, evaluation: true, visibleRankProof: visibleProof, candidate: { ...metadata.candidate, rank: 1 } };
    await withStitchBrowser(connectedEntry, selected, async control => {
      await control.start(async ({ verify, click }) => { await verify(); await click(() => {}); });
      const frame = context.pages().find(p => p.url() !== 'about:blank').frames().find(f => f.url().startsWith(iframe));
      expect(await frame.locator('body').getAttribute('data-started')).toBe('visible-1');
    }, { connect, timeout: 1500 });
  });
  it('refuses delivery when an alternative status-circle label conflicts with its glyph', async () => {
    const connect = await connectFor({ rankCards, rankMarker: rank => statusCircleMarker(rank, { glyph: rank === 'B' ? 'C' : rank }) });
    const selected = { ...metadata, evaluation: true, visibleRankProof: visibleProof, candidate: { ...metadata.candidate, rank: 1 } };
    const start = vi.fn();
    await expect(withStitchBrowser(connectedEntry, selected, start, { connect, timeout: 1000 })).rejects.toThrow('browser-recommended-unverified');
    expect(start).not.toHaveBeenCalled();
    expect(context.pages()).toHaveLength(1);
  });
  it('refuses a changed alternative rank mapping even while the selected A remains visible', async () => {
    const connect = await connectFor({ rankCards: [['B', 'Third option'], ['A', 'Extract shared helper'], ['C', 'Second option']] });
    const start = vi.fn();
    const selected = { ...metadata, evaluation: true, visibleRankProof: visibleProof, candidate: { ...metadata.candidate, rank: 1 } };
    await expect(withStitchBrowser(connectedEntry, selected, start, { connect, timeout: 1000 })).rejects.toThrow('browser-recommended-unverified');
    expect(start).not.toHaveBeenCalled();
  });
  it('clicks only the verified rank-A card after authorization, and closes only its scratch tab', async () => {
    const connect = await connectFor();
    const prepare = vi.fn(async () => {});
    await withStitchBrowser(entry, metadata, async control => {
      await control.start(async ({verify, click}) => { await verify(); await prepare(); await click(() => {}); });
      const page = context.pages().find(p => p.url() !== 'about:blank');
      const frame = page.frames().find(f => f.url().startsWith(iframe));
      expect(await frame.locator('body').getAttribute('data-started')).toBe('A');
    }, { connect, timeout: 2000 });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(context.pages()).toHaveLength(1);
    expect(context.pages()[0].url()).toBe('about:blank');
  });
  it.each(['direct', 'evaluation'])('reuses one scratch tab in %s mode between two exact candidates without another goto and leaves the browser queue', async mode => {
    const evaluated = mode === 'evaluation';
    const sessionEntry = evaluated ? connectedEntry : entry;
    const first = evaluated ? { ...metadata, evaluation: true, candidate: { ...metadata.candidate, rank: 2 } } : metadata;
    const second = evaluated ? { ...metadata2, evaluation: true, candidate: { ...metadata2.candidate, rank: 2 } } : metadata2;
    const readRepo = vi.fn(() => 'example/example-repo');
    const connect = vi.fn(await connectFor({ aliasRepo: readRepo }));
    const { serializeBrowserOperation, browserOperationInProgress } = await import('../musicVideo/publish/browser.js');
    const session = createStitchBrowserSession(sessionEntry, { connect, timeout: 2000 });
    const start = control => control.start(async ({verify, click}) => { await verify(); await click(() => {}); });
    try {
      await withStitchBrowser(sessionEntry, first, start, { session });
      const firstRepoReads = readRepo.mock.calls.length;
      if (evaluated) expect(firstRepoReads).toBeGreaterThan(0);
      const scratch = context.pages().find(p => p.url() !== 'about:blank');
      const goto = vi.spyOn(scratch, 'goto');
      expect(await scratch.frames().find(f => f.url().startsWith(iframe)).locator('body').getAttribute('data-started')).toBe(evaluated ? 'B' : 'A');
      expect(browserOperationInProgress()).toBeNull();
      const unrelated = vi.fn(async () => {});
      await serializeBrowserOperation(unrelated, { label: 'unrelated fixture' });
      expect(unrelated).toHaveBeenCalledTimes(1);
      await withStitchBrowser(sessionEntry, second, start, { session });
      if (evaluated) expect(readRepo.mock.calls.length).toBeGreaterThan(firstRepoReads);
      expect(context.pages()).toHaveLength(2);
      expect(context.pages()).toContain(scratch);
      expect(scratch.url()).toBe(`${site}${insight2}`);
      expect(await scratch.frames().find(f => f.url().startsWith(iframe)).locator('body').getAttribute('data-started')).toBe(evaluated ? 'B2' : 'A2');
      expect(goto).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
    expect(context.pages()).toHaveLength(1);
    expect(context.pages()[0].url()).toBe('about:blank');
  });
  it('rechecks the alias repository on the next candidate despite the reused browser tab', async () => {
    const aliased = { ...entry, repository: 'example/real-repo' };
    let repo = 'example/real-repo';
    const connect = await connectFor({ aliasRepo: () => repo });
    const session = createStitchBrowserSession(aliased, { connect, timeout: 2000 });
    const visit = vi.fn(async () => {});
    try {
      await withStitchBrowser(aliased, metadata, visit, { session });
      repo = 'example/other';
      await expect(withStitchBrowser(aliased, metadata2, visit, { session })).rejects.toThrow('browser-workspace-unverified');
      expect(visit).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
    expect(context.pages()).toHaveLength(1);
  });
  it.each(['return', 'insight', 'alias-code'])('preserves a top-level 429 on %s navigation during the second candidate and removes its response listener', async phase => {
    let second = false;
    const contextPath = overview.replace(/\/loops$/, '/context');
    const aliased = phase === 'alias-code' ? { ...entry, repository: 'example/real-repo' } : entry;
    const connect = await connectFor({ aliasRepo: 'example/real-repo', rateLimitNavigation: url => second && (
      phase === 'return' ? url.pathname === overview
        : phase === 'insight' ? url.pathname === insight2
          : url.pathname === contextPath && url.search === '?contextTab=code'
    ) });
    const session = createStitchBrowserSession(aliased, { connect, timeout: 1000 });
    const visit = vi.fn(async () => {});
    try {
      await withStitchBrowser(aliased, metadata, visit, { session });
      const scratch = context.pages().find(p => p.url() !== 'about:blank');
      const off = vi.spyOn(scratch, 'off');
      second = true;
      await expect(withStitchBrowser(aliased, metadata2, visit, { session })).rejects.toThrow('browser-rate-limited');
      expect(visit).toHaveBeenCalledTimes(1);
      expect(off).not.toHaveBeenCalledWith('response', expect.any(Function));
      await session.close();
      expect(off).toHaveBeenCalledWith('response', expect.any(Function));
    } finally {
      await session.close();
    }
    expect(context.pages()).toHaveLength(1);
  });
  it('observes a delayed official navigation 429 between visits and refuses the next navigation', async () => {
    let limited = false;
    const connect = await connectFor({ rateLimitNavigation: url => limited && url.pathname === insight });
    const session = createStitchBrowserSession(entry, { connect, timeout: 1000 });
    const start = control => control.start(async ({ verify, click }) => { await verify(); await click(() => {}); });
    try {
      await withStitchBrowser(entry, metadata, start, { session });
      const scratch = context.pages().find(p => p.url() !== 'about:blank');
      // Simulate a delayed post-Start reload from the real page during the quiet gap.
      limited = true;
      const response = await scratch.reload({ waitUntil: 'domcontentloaded' });
      expect(response.status()).toBe(429);
      expect(() => session.checkNavigation()).toThrow('browser-rate-limited');
      const request = vi.fn();
      scratch.on('request', request);
      const second = vi.fn();
      await expect(withStitchBrowser(entry, metadata2, second, { session })).rejects.toThrow('browser-rate-limited');
      expect(second).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
    expect(context.pages()).toHaveLength(1);
  });
  it('retains a terminal scoped navigation 429 while the scratch tab waits to close', async () => {
    let limited = false;
    const connect = await connectFor({ rateLimitNavigation: url => limited && url.pathname === insight });
    const { serializeBrowserOperation } = await import('../musicVideo/publish/browser.js');
    const session = createStitchBrowserSession(entry, { connect, timeout: 1000 });
    try {
      await withStitchBrowser(entry, metadata, async control => control.start(async ({ verify, click }) => { await verify(); await click(() => {}); }), { session });
      const scratch = context.pages().find(p => p.url() !== 'about:blank');
      const entered = Promise.withResolvers();
      const proceed = Promise.withResolvers();
      const queued = serializeBrowserOperation(async () => {
        entered.resolve();
        await proceed.promise;
        limited = true;
        expect((await scratch.reload({ waitUntil: 'domcontentloaded' })).status()).toBe(429);
      }, { label: 'terminal fixture' });
      await entered.promise;
      const closing = session.close();
      expect(() => session.checkNavigation()).not.toThrow();
      proceed.resolve();
      await queued;
      await closing;
      expect(() => session.checkNavigation()).toThrow('browser-rate-limited');
      expect(context.pages()).toHaveLength(1);
    } finally {
      await session.close();
    }
  });
  it('does not treat a same-origin subresource 429 as an official navigation rate limit', async () => {
    const connect = await connectFor({ rateLimitSubresource: true });
    const visit = vi.fn(async () => {});
    await withStitchBrowser(entry, metadata, visit, { connect, timeout: 1000 });
    expect(visit).toHaveBeenCalledTimes(1);
  });
  it('dry-run inspects but never dispatches a click', async () => {
    const connect = await connectFor();
    await withStitchBrowser(entry, metadata, async () => {
      const frame = context.pages().find(p => p.url() !== 'about:blank').frames().find(f => f.url().startsWith(iframe));
      expect(await frame.locator('body').getAttribute('data-started')).toBeNull();
    }, { connect, timeout: 2000 });
  });
  it('refuses navigation inside the iframe after authorization, before Start', async () => {
    const connect = await connectFor();
    await expect(withStitchBrowser(entry, metadata, async control => {
      await control.start(async ({verify, click}) => {
        const frame = context.pages().find(p => p.url() !== 'about:blank').frames().find(f => f.url().startsWith(iframe));
        await frame.goto('about:blank');
        await verify();
        await click(() => {});
      });
    }, { connect, timeout: 2000 })).rejects.toThrow('browser-start-unavailable');
  });
  it('refuses a same-origin inner route drift even with the original card still mounted', async () => {
    const connect = await connectFor();
    await expect(withStitchBrowser(entry, metadata, async control => {
      await control.start(async ({ verify, click }) => {
        const frame = context.pages().find(p => p.url() !== 'about:blank').frames().find(f => f.url().startsWith(iframe));
        await frame.evaluate(() => history.replaceState(null, '', '/other-repo/loops/other/insights/other'));
        await verify();
        await click(() => {});
      });
    }, { connect, timeout: 2000 })).rejects.toThrow('browser-start-unavailable');
  });
  it('checks exact inner path synchronously at dispatch even after verify has passed', async () => {
    const connect = await connectFor();
    const dispatched = vi.fn();
    await expect(withStitchBrowser(entry, metadata, async control => {
      await control.start(async ({ verify, click }) => {
        await verify();
        const frame = context.pages().find(p => p.url() !== 'about:blank').frames().find(f => f.url().startsWith(iframe));
        await frame.evaluate(() => history.replaceState(null, '', '/other-repo/loops/other/insights/other'));
        await click(dispatched);
      });
    }, { connect, timeout: 2000 })).rejects.toThrow('browser-start-unavailable');
    expect(dispatched).not.toHaveBeenCalled();
  });
  it.each([
    [{ rateLimited: true }, 'browser-rate-limited'],
    [{ wrongOrigin: true }, 'browser-layout-unverified'],
    [{ holdAnimationFrames: true }, 'browser-layout-unverified'],
    [{ workspaceLabel: 'Wrong workspace' }, 'browser-workspace-unverified'],
    [{ wrongRepo: true }, 'browser-workspace-unverified'],
    [{ loopTitle: 'Wrong loop' }, 'browser-loop-unverified'],
    [{ insightHref: `${site}${loop}/insights/other` }, 'browser-insight-unverified'],
    [{ alternateOnly: true }, 'browser-recommended-unverified'],
    [{ duplicate: true }, 'browser-recommended-unverified'],
    [{ dialog: true }, 'browser-confirmation-unverified'],
  ])('refuses unexpected UI %j before authorization or click', async (scenario, expected) => {
    const connect = await connectFor(scenario);
    const run = vi.fn();
    await expect(withStitchBrowser(entry, metadata, run, { connect, timeout: 900 })).rejects.toThrow(expected);
    expect(run).not.toHaveBeenCalled();
    expect(context.pages()).toHaveLength(1);
  });
});
