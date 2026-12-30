// @vitest-environment node
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import react from '../../../vite.react.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../..');
const fixturePath = 'message-detail-security-fixture';
const PORTOS_HTTPS_ORIGIN = 'https://portos.invalid';
const SYNTHETIC_SESSION_COOKIE = {
  name: 'portos_synthetic_session',
  value: 'synthetic-session-sentinel',
  url: PORTOS_HTTPS_ORIGIN,
};
const PARENT_DOCUMENT_SENTINEL = 'portos-parent-document-sentinel';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const TINY_DATA_PNG = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
const TINY_2X_DATA_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADYv8WvAAAADklEQVR4nGNg+A+EIAIAEfgD/eWkY78AAAAASUVORK5CYII=';

async function installInterceptedHttpsRoutes(context, viteOrigin) {
  const interceptedRequests = [];
  const sameOriginPopupRequests = [];
  await context.route('**/*', async (route) => {
    const reqUrl = new URL(route.request().url());

    // Intercept same-origin relative/absolute navigation and API image probes
    // (e.g. /synthetic-popup, /api/synthetic-*) on the PortOS HTTPS origin so
    // any regression records forwarded cookies and probes window.opener.parent.document sentinel.
    if (
      reqUrl.origin === PORTOS_HTTPS_ORIGIN
      && (reqUrl.pathname.startsWith('/synthetic-popup') || reqUrl.pathname.startsWith('/api/'))
    ) {
      const record = {
        url: reqUrl.href,
        resourceType: route.request().resourceType(),
        cookie: route.request().headers().cookie || '',
        referer: route.request().headers().referer || '',
      };
      interceptedRequests.push(record);
      sameOriginPopupRequests.push(record);
      if (route.request().resourceType() === 'document') {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><head><title>Same-Origin Synthetic Popup</title></head><body>'
            + '<script>'
            + 'let parentSentinel = null;'
            + 'try { parentSentinel = window.opener?.parent?.document?.documentElement?.dataset?.portosSentinel ?? null; } catch {}'
            + 'window.__popupState = { hasOpener: window.opener !== null, parentSentinel, referrer: document.referrer, scriptRan: true };'
            + '</script>'
            + '</body></html>',
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
      return;
    }

    // Serve the local Vite fixture under an HTTPS PortOS origin without DNS or live network.
    if (reqUrl.origin === PORTOS_HTTPS_ORIGIN) {
      const response = await route.fetch({
        url: `${viteOrigin.replace(/\/$/, '')}${reqUrl.pathname}${reqUrl.search}`,
      });
      await route.fulfill({ response });
      return;
    }

    // Intercept all synthetic *.invalid external requests locally.
    if (reqUrl.hostname.endsWith('.invalid')) {
      interceptedRequests.push({
        url: reqUrl.href,
        resourceType: route.request().resourceType(),
        cookie: route.request().headers().cookie || '',
        referer: route.request().headers().referer || '',
      });
      if (route.request().resourceType() === 'document') {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><head><title>Synthetic Target</title></head><body>'
            + '<script>window.__popupState = { hasOpener: window.opener !== null, referrer: document.referrer, scriptRan: true };</script>'
            + '</body></html>',
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
      return;
    }

    // Fail closed on any unexpected network request.
    await route.abort('blockedbyclient');
  });
  return { interceptedRequests, sameOriginPopupRequests };
}

async function openFixturePage(fixture, contextOptions = {}) {
  const context = await fixture.browser.newContext(contextOptions);
  await context.addCookies([SYNTHETIC_SESSION_COOKIE]);
  const { interceptedRequests, sameOriginPopupRequests } = await installInterceptedHttpsRoutes(context, fixture.origin);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`${PORTOS_HTTPS_ORIGIN}/${fixturePath}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.__renderEmailHtml === 'function');
  return { context, page, interceptedRequests, sameOriginPopupRequests };
}

describe.skipIf(!chrome)('MessageDetail SafeHtmlBody Chromium security regressions', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'message-detail-security',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/components/messages/MessageDetail.jsx'],
          include: ['react', 'react-dom/client'],
        },
        plugins: [react(), {
          name: 'message-detail-security-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === '/message-detail-fixture.jsx') return '\0message-detail-fixture.jsx';
            if (/\/services\/apiMessages(?:\.js)?$/.test(id)) return '\0mock-api-messages';
            if (/\/services\/apiSystem(?:\.js)?$/.test(id)) return '\0mock-api-system';
            if (/\/ui\/Toast(?:\.jsx)?$/.test(id)) return '\0mock-toast';
          },
          load(id) {
            if (id === '\0mock-api-messages') {
              return `
                export const getMessageThread = async () => ({ messages: [] });
                export const refreshMessage = async () => null;
                export const generateMessageDraft = async () => null;
                export const updateMessageDraft = async () => null;
                export const createMessageDraft = async () => null;
                export const executeMessageAction = async () => null;
              `;
            }
            if (id === '\0mock-api-system') {
              return 'export const getSettings = async () => ({});';
            }
            if (id === '\0mock-toast') {
              return 'const toast = Object.assign(() => {}, { error() {}, success() {} }); export default toast;';
            }
            if (id !== '\0message-detail-fixture.jsx') return;
            return `
              import React, { useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import MessageDetail from '/src/components/messages/MessageDetail.jsx';

              const ACCOUNTS = [{ id: 'acct-1', name: 'Personal', type: 'outlook', supportsBodyRefresh: true }];

              function Harness() {
                const [seq, setSeq] = useState(0);
                const [bodyHtml, setBodyHtml] = useState('<p>Ready</p>');
                window.__renderEmailHtml = (nextHtml) => {
                  setBodyHtml(nextHtml);
                  setSeq((n) => n + 1);
                };
                return React.createElement(MessageDetail, {
                  message: {
                    id: 'msg-' + seq,
                    accountId: 'acct-1',
                    subject: 'Security Test',
                    from: { name: 'Sender', email: 'sender@example.invalid' },
                    to: [{ email: 'user@example.invalid' }],
                    date: '2026-12-30T10:00:00.000Z',
                    bodyFull: true,
                    bodyHtml,
                  },
                  accounts: ACCOUNTS,
                  onBack: () => {},
                });
              }

              createRoot(document.getElementById('root')).render(React.createElement(Harness));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use(`/${fixturePath}`, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(
                `/${fixturePath}`,
                `<!doctype html><html data-portos-sentinel="${PARENT_DOCUMENT_SENTINEL}"><head><title>MessageDetail Security</title></head><body><div id="root"></div><script type="module" src="/message-detail-fixture.jsx"></script></body></html>`,
              ));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0, hmr: false },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(async () => { await fixture?.close(); });

  it('prevents window.opener and escaped popups from same-origin relative, protocol-relative, same-origin, credentialed, and area links on HTTPS PortOS', async () => {
    const { context, page, interceptedRequests, sameOriginPopupRequests } = await openFixturePage(fixture);
    try {
      // Confirm the parent PortOS HTTPS document has both the sentinel and the synthetic app session cookie.
      const hostContext = await page.evaluate(() => ({
        sentinel: document.documentElement.dataset.portosSentinel,
        cookie: document.cookie,
      }));
      expect(hostContext.sentinel).toBe(PARENT_DOCUMENT_SENTINEL);
      expect(hostContext.cookie).toContain(`${SYNTHETIC_SESSION_COOKIE.name}=${SYNTHETIC_SESSION_COOKIE.value}`);

      await page.evaluate(({ dataPng, sameOrigin }) => {
        window.__renderEmailHtml([
          '<a id="abs-https" href="https://attacker.invalid/abs" target="_blank" rel="opener">Abs HTTPS</a>',
          '<a id="proto-rel" href="//attacker.invalid/proto" target="_blank" rel="opener">Proto Rel</a>',
          '<a id="rel-synthetic-popup" href="/synthetic-popup" target="_blank" rel="opener">Rel Synthetic Popup</a>',
          '<a id="rel-bare-popup" href="synthetic-popup" target="_blank" rel="opener">Bare Rel Popup</a>',
          `<a id="same-origin" href="${sameOrigin}/synthetic-popup" target="_blank" rel="opener">Same Origin</a>`,
          '<a id="cred-link" href="https://user:pass@attacker.invalid/cred" target="_blank" rel="opener">Cred</a>',
          '<a id="frag-link" href="#anchor-target" target="_blank" rel="opener">Frag</a>',
          '<div id="anchor-target">Anchor</div>',
          '<map name="email-map">',
          '<area id="abs-area" shape="rect" coords="0,0,40,40" href="https://attacker.invalid/area" target="_blank" rel="opener" alt="Area">',
          '<area id="proto-area" shape="rect" coords="40,0,80,40" href="//attacker.invalid/area-proto" target="_blank" rel="opener" alt="ProtoArea">',
          '<area id="rel-area" shape="rect" coords="80,0,120,40" href="/synthetic-popup" target="_blank" rel="opener" alt="RelArea">',
          '</map>',
          `<img id="map-img" usemap="#email-map" src="${dataPng}" width="120" height="40" alt="Map">`,
        ].join(''));
      }, { dataPng: TINY_DATA_PNG, sameOrigin: PORTOS_HTTPS_ORIGIN });

      const frame = page.frameLocator('iframe[title="Email content"]');
      await frame.locator('#abs-https').waitFor({ state: 'visible' });

      // Control 1: normalized absolute external HTTPS <a> opens unsandboxed popup with window.opener === null.
      const absPopupPromise = context.waitForEvent('page');
      await frame.locator('#abs-https').click();
      const absPopup = await absPopupPromise;
      await absPopup.waitForLoadState('domcontentloaded');
      const absState = await absPopup.evaluate(() => window.__popupState);
      expect(absPopup.url()).toBe('https://attacker.invalid/abs');
      expect(absState).toEqual({ hasOpener: false, referrer: '', scriptRan: true });
      await absPopup.close();

      // Control 2: normalized absolute external HTTPS <area> opens unsandboxed popup with window.opener === null.
      const areaPopupPromise = context.waitForEvent('page');
      await frame.locator('#map-img').click({ position: { x: 20, y: 20 } });
      const areaPopup = await areaPopupPromise;
      await areaPopup.waitForLoadState('domcontentloaded');
      const areaState = await areaPopup.evaluate(() => window.__popupState);
      expect(areaPopup.url()).toBe('https://attacker.invalid/area');
      expect(areaState).toEqual({ hasOpener: false, referrer: '', scriptRan: true });
      await areaPopup.close();

      // Unapproved links & areas (including same-origin relative /synthetic-popup) must be inert and stripped
      // of target/rel; clicking them must never open an escaped popup, forward the session cookie, or expose
      // window.opener.parent.document sentinel.
      let unexpectedPopups = 0;
      context.on('page', () => { unexpectedPopups += 1; });

      for (const selector of ['#proto-rel', '#rel-synthetic-popup', '#rel-bare-popup', '#same-origin', '#cred-link']) {
        const locator = frame.locator(selector);
        expect(await locator.getAttribute('href')).toBeNull();
        expect(await locator.getAttribute('target')).toBeNull();
        expect(await locator.getAttribute('rel')).toBeNull();
        await locator.click();
      }

      // Fragment link retains #anchor-target but has target/rel stripped so it never opens a popup.
      expect(await frame.locator('#frag-link').getAttribute('href')).toBe('#anchor-target');
      expect(await frame.locator('#frag-link').getAttribute('target')).toBeNull();
      expect(await frame.locator('#frag-link').getAttribute('rel')).toBeNull();
      await frame.locator('#frag-link').click();

      // Protocol-relative and same-origin relative <area> hotspots are stripped and open no popup.
      for (const [selector, x] of [['#proto-area', 60], ['#rel-area', 100]]) {
        expect(await frame.locator(selector).getAttribute('href')).toBeNull();
        expect(await frame.locator(selector).getAttribute('target')).toBeNull();
        expect(await frame.locator(selector).getAttribute('rel')).toBeNull();
        await frame.locator('#map-img').click({ position: { x, y: 20 } });
      }

      expect(unexpectedPopups).toBe(0);
      expect(sameOriginPopupRequests).toEqual([]);
      expect(interceptedRequests).toEqual([
        { url: 'https://attacker.invalid/abs', resourceType: 'document', cookie: '', referer: '' },
        { url: 'https://attacker.invalid/area', resourceType: 'document', cookie: '', referer: '' },
      ]);
    } finally {
      await context.close();
    }
  });

  it.each([
    [
      'protocol-relative img',
      '<img id="probe" src="//cdn.invalid/proto-img.png" alt="proto">',
      'https://cdn.invalid/proto-img.png',
    ],
    [
      'HTTPS video poster',
      '<video id="probe" poster="https://cdn.invalid/poster.png" width="32" height="32"></video>',
      'https://cdn.invalid/poster.png',
    ],
    [
      'HTTPS picture source srcset',
      `<picture><source srcset="https://cdn.invalid/picture-source.png"><img id="probe" src="${TINY_DATA_PNG}" alt="pic"></picture>`,
      'https://cdn.invalid/picture-source.png',
    ],
  ])('aligns remote-image consent notice with real Chromium CSP loading for %s on HTTPS PortOS', async (_label, bodyHtml, expectedUrl) => {
    const { context, page, interceptedRequests } = await openFixturePage(fixture);
    try {
      await page.evaluate((html) => window.__renderEmailHtml(html), bodyHtml);

      // Before opt-in: notice is shown and zero synthetic external requests are made.
      await page.getByText('Remote images blocked').waitFor({ state: 'visible' });
      const frame = page.frameLocator('iframe[title="Email content"]');
      await frame.locator('#probe').waitFor({ state: 'attached' });
      expect(interceptedRequests).toEqual([]);

      // After clicking "Load remote images": notice hides and Chromium actually loads the expected HTTPS resource.
      await page.getByRole('button', { name: 'Load remote images' }).click();
      await page.getByText('Remote images blocked').waitFor({ state: 'hidden' });
      await expect.poll(() => interceptedRequests.map(r => r.url)).toContain(expectedUrl);
    } finally {
      await context.close();
    }
  });

  it('blocks CSS relative and same-origin URLs from issuing authenticated app-origin GETs even after remote images are opted in', async () => {
    const { context, page, interceptedRequests, sameOriginPopupRequests } = await openFixturePage(fixture);
    try {
      await page.evaluate(({ sameOrigin }) => {
        window.__renderEmailHtml([
          '<style>',
          '.css-rel { width: 16px; height: 16px; background-image: url(/synthetic-popup-css-rel.png); }',
          '.css-bare { width: 16px; height: 16px; background-image: url("synthetic-popup-css-bare.png"); }',
          '.css-proto { width: 16px; height: 16px; background-image: url(//portos.invalid/synthetic-popup-css-proto.png); }',
          `.css-abs { width: 16px; height: 16px; background-image: url("${sameOrigin}/synthetic-popup-css-abs.png"); }`,
          '.css-esc { width: 16px; height: 16px; background-image: \\75 rl(\\2f synthetic-popup-css-esc.png); }',
          '</style>',
          '<div class="css-rel"></div>',
          '<div class="css-bare"></div>',
          '<div class="css-proto"></div>',
          '<div class="css-abs"></div>',
          '<div class="css-esc"></div>',
          '<div id="inline-css-rel" style="width:16px;height:16px;background-image:url(/synthetic-popup-css-inline.png)"></div>',
          '<div id="inline-css-set" style="width:16px;height:16px;background-image:image-set(\'/synthetic-popup-css-set.png\' 1x)"></div>',
          '<img id="remote-control" src="https://cdn.invalid/opt-in-control.png" alt="control">',
        ].join(''));
      }, { sameOrigin: PORTOS_HTTPS_ORIGIN });

      // Opt in to remote images so img-src widens to data: cid: https:.
      await page.getByText('Remote images blocked').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'Load remote images' }).click();
      await page.getByText('Remote images blocked').waitFor({ state: 'hidden' });

      // External HTTPS control image must load, proving remote opt-in is active.
      await expect.poll(() => interceptedRequests.map(r => r.url)).toContain('https://cdn.invalid/opt-in-control.png');

      // Zero authenticated same-origin requests or forwarded session cookies from CSS URLs.
      expect(sameOriginPopupRequests).toEqual([]);
      expect(interceptedRequests.filter(r => r.url.startsWith(PORTOS_HTTPS_ORIGIN))).toEqual([]);
      expect(interceptedRequests.filter(r => r.cookie.includes(SYNTHETIC_SESSION_COOKIE.name))).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('strips CSS custom-property image-set(var(--img) 1x) bypasses and enforces explicit vetted-origin CSP excluding app origin', async () => {
    const { context, page, interceptedRequests, sameOriginPopupRequests } = await openFixturePage(fixture);
    try {
      // First verify an email containing only an unresolved custom-property image-set
      // (external HTTPS or app-origin) strips it, shows no notice, and makes zero requests.
      await page.evaluate(() => {
        window.__renderEmailHtml([
          '<div id="var-only-local" style=\'width:16px;height:16px;--img:"/api/synthetic-local-var.gif";background-image:image-set(var(--img) 1x)\'></div>',
          '<div id="var-only-ext" style=\'width:16px;height:16px;--img:"https://unvetted.invalid/var-only.gif";background-image:image-set(var(--img) 1x)\'></div>',
        ].join(''));
      });

      const frame = page.frameLocator('iframe[title="Email content"]');
      await frame.locator('#var-only-local').waitFor({ state: 'visible' });
      expect(await frame.locator('#var-only-local').getAttribute('style')).toContain('background-image:none');
      expect(await frame.locator('#var-only-ext').getAttribute('style')).toContain('background-image:none');
      expect(await page.getByText('Remote images blocked').count()).toBe(0);
      expect(sameOriginPopupRequests).toEqual([]);
      expect(interceptedRequests).toEqual([]);

      // Now render the exact custom-property bypass fixtures alongside a vetted external HTTPS image.
      await page.evaluate(() => {
        window.__renderEmailHtml([
          '<style>',
          '.local-var { width: 16px; height: 16px; --img: "/api/synthetic-local-var.gif"; background-image: image-set(var(--img) 1x); }',
          '.ext-var { width: 16px; height: 16px; --img: "https://unvetted.invalid/var-external.gif"; background-image: image-set(var(--img) 1x); }',
          '</style>',
          '<div class="local-var"></div>',
          '<div class="ext-var"></div>',
          '<div id="inline-local-var" style=\'width:16px;height:16px;--img:"/api/synthetic-local-var.gif";background-image:image-set(var(--img) 1x)\'></div>',
          '<div id="inline-ext-var" style=\'width:16px;height:16px;--img:"https://unvetted.invalid/var-inline.gif";background-image:image-set(var(--img) 1x)\'></div>',
          '<img id="vetted-control" src="https://cdn.invalid/vetted-control.png" alt="control">',
        ].join(''));
      });

      // Before opt-in: notice shown, zero requests, CSP allows only data: cid:.
      await page.getByText('Remote images blocked').waitFor({ state: 'visible' });
      expect(interceptedRequests).toEqual([]);

      // Opt in to remote images.
      await page.getByRole('button', { name: 'Load remote images' }).click();
      await page.getByText('Remote images blocked').waitFor({ state: 'hidden' });

      // Vetted external HTTPS control image must load.
      await expect.poll(() => interceptedRequests.map(r => r.url)).toContain('https://cdn.invalid/vetted-control.png');

      // Verify CSP img-src is pinned strictly to the vetted external origin (no wildcard https:, no app origin, no unvetted origin).
      const activeCsp = await page.evaluate(() => {
        const iframe = document.querySelector('iframe[title="Email content"]');
        return iframe?.contentDocument?.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') || '';
      });
      expect(activeCsp).toContain('img-src data: cid: https://cdn.invalid;');
      expect(activeCsp).not.toMatch(/img-src[^;]*\shttps:[\s;]/);
      expect(activeCsp).not.toContain(PORTOS_HTTPS_ORIGIN);
      expect(activeCsp).not.toContain('https://unvetted.invalid');

      // Behavioral CSP proof: even if app-origin or unvetted-origin images are injected directly
      // into the opted-in iframe DOM (bypassing the sanitizer), Chromium's CSP blocks both.
      const cspViolations = await page.evaluate(() => new Promise((resolve) => {
        const iframe = document.querySelector('iframe[title="Email content"]');
        const doc = iframe.contentDocument;
        const blocked = [];
        doc.addEventListener('securitypolicyviolation', (event) => {
          blocked.push({ violatedDirective: event.violatedDirective, blockedURI: event.blockedURI });
          if (blocked.length >= 2) resolve(blocked);
        });
        const localProbe = doc.createElement('img');
        localProbe.src = '/api/synthetic-local-var.gif';
        const extProbe = doc.createElement('img');
        extProbe.src = 'https://unvetted.invalid/csp-boundary-probe.gif';
        doc.body.append(localProbe, extProbe);
      }));
      expect(cspViolations.map(v => v.blockedURI).sort()).toEqual([
        `${PORTOS_HTTPS_ORIGIN}/api/synthetic-local-var.gif`,
        'https://unvetted.invalid/csp-boundary-probe.gif',
      ]);

      // Zero app-origin requests, zero unvetted-origin requests, zero forwarded synthetic session cookies.
      expect(sameOriginPopupRequests).toEqual([]);
      expect(interceptedRequests.filter(r => r.url.startsWith(PORTOS_HTTPS_ORIGIN))).toEqual([]);
      expect(interceptedRequests.filter(r => r.url.startsWith('https://unvetted.invalid'))).toEqual([]);
      expect(interceptedRequests.filter(r => r.cookie.includes(SYNTHETIC_SESSION_COOKIE.name))).toEqual([]);
      expect(interceptedRequests.map(r => r.url)).toEqual(['https://cdn.invalid/vetted-control.png']);
    } finally {
      await context.close();
    }
  });

  it('preserves and renders valid inline data-URI srcset while stripping same-origin srcset candidates', async () => {
    const { context, page, interceptedRequests, sameOriginPopupRequests } = await openFixturePage(fixture);
    try {
      await page.evaluate(({ dataPng, dataPng2x }) => {
        window.__renderEmailHtml([
          `<img id="inline-srcset" srcset="${dataPng} 1x, ${dataPng2x} 2x" alt="Inline srcset">`,
          `<picture><source id="inline-source" srcset="${dataPng} 1x, ${dataPng2x} 2x"><img id="inline-pic-img" src="${dataPng}" alt="Pic"></picture>`,
          `<img id="mixed-srcset" srcset="/synthetic-popup-srcset.png 1x, ${dataPng2x} 2x" alt="Mixed srcset">`,
        ].join(''));
      }, { dataPng: TINY_DATA_PNG, dataPng2x: TINY_2X_DATA_PNG });

      const frame = page.frameLocator('iframe[title="Email content"]');
      await frame.locator('#inline-srcset').waitFor({ state: 'visible' });

      expect(await frame.locator('#inline-srcset').getAttribute('srcset')).toBe(`${TINY_DATA_PNG} 1x, ${TINY_2X_DATA_PNG} 2x`);
      expect(await frame.locator('#inline-source').getAttribute('srcset')).toBe(`${TINY_DATA_PNG} 1x, ${TINY_2X_DATA_PNG} 2x`);
      expect(await frame.locator('#mixed-srcset').getAttribute('srcset')).toBe(`${TINY_2X_DATA_PNG} 2x`);

      await expect.poll(() => frame.locator('#inline-srcset').evaluate((img) => ({
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        loadedDataUri: img.currentSrc.startsWith('data:image/png;base64,'),
      }))).toEqual({
        complete: true,
        naturalWidth: 1,
        loadedDataUri: true,
      });

      await expect.poll(() => frame.locator('#mixed-srcset').evaluate((img) => ({
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        currentSrc: img.currentSrc,
      }))).toEqual({
        complete: true,
        naturalWidth: 1,
        currentSrc: TINY_2X_DATA_PNG,
      });

      expect(await page.getByText('Remote images blocked').count()).toBe(0);
      expect(sameOriginPopupRequests).toEqual([]);
      expect(interceptedRequests).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('detects and gates a DPR2 bare HTTPS candidate in CSS image-set before loading it after opt-in', async () => {
    const { context, page, interceptedRequests } = await openFixturePage(fixture, { deviceScaleFactor: 2 });
    try {
      await page.evaluate(({ dataPng }) => {
        window.__renderEmailHtml(
          `<div id="dpr2-probe" style='width:32px;height:32px;background-image:image-set("${dataPng}" 1x, "https://cdn.invalid/dpr2-bare.png" 2x)'></div>`,
        );
      }, { dataPng: TINY_DATA_PNG });

      // Before opt-in: detector must show the notice and Chromium must not request the DPR2 HTTPS image.
      await page.getByText('Remote images blocked').waitFor({ state: 'visible' });
      const frame = page.frameLocator('iframe[title="Email content"]');
      await frame.locator('#dpr2-probe').waitFor({ state: 'visible' });
      expect(interceptedRequests).toEqual([]);

      // After opt-in: notice hides and DPR2 Chromium loads the bare HTTPS image-set candidate.
      await page.getByRole('button', { name: 'Load remote images' }).click();
      await page.getByText('Remote images blocked').waitFor({ state: 'hidden' });
      await expect.poll(() => interceptedRequests.map(r => r.url)).toContain('https://cdn.invalid/dpr2-bare.png');
    } finally {
      await context.close();
    }
  });

  it('shows no notice and makes zero requests for resources blocked even after img-src https: opt-in', async () => {
    const { context, page, interceptedRequests, sameOriginPopupRequests } = await openFixturePage(fixture);
    try {
      await page.evaluate(() => {
        window.__renderEmailHtml([
          '<p id="ready-marker">Non-image remote refs</p>',
          '<img src="http://cdn.invalid/insecure.png" alt="">',
          '<img src="/synthetic-popup-pixel.png" alt="">',
          '<style>@import url(https://cdn.invalid/track.css);</style>',
          '<video src="https://cdn.invalid/clip.mp4"><source src="https://cdn.invalid/clip.webm"></video>',
        ].join(''));
      });

      const frame = page.frameLocator('iframe[title="Email content"]');
      await frame.locator('#ready-marker').waitFor({ state: 'visible' });
      expect(await page.getByText('Remote images blocked').count()).toBe(0);
      expect(sameOriginPopupRequests).toEqual([]);
      expect(interceptedRequests).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
