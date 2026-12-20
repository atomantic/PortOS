import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { browserSuiteCanRun, resolveTestChrome } from '../../../lib/browserSuiteGate.js';
import { startOwnedBrowserFixture } from '../../../test/browserFixture.js';
import { sunoHookAdapter } from './sunoHook.js';

const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Suno Hook draft browser', { Chrome: chrome });
const ID = '12345678-abcd-4abc-8abc-123456789abc';

// Every request is intercepted. This synthetic page deliberately gives the
// waveform an offscreen midpoint, as a translated long song strip would have.
function fixtureHtml(kind, initiallyOn) {
  const waveform = kind === 'fallback' ? '<canvas id="strip"></canvas>'
    : kind === 'shadow' ? '<div class="waveform" role="slider" aria-label="Audio window"></div>'
    : kind === 'missing' ? '<div class="waveform"></div>'
    : '<div id="strip" data-testid="hook-waveform"></div>';
  return String.raw`<!doctype html><html><head><style>
    body { margin: 0; overflow: hidden; }
    [hidden] { display: none !important; }
    .waveform, #strip { position: absolute; left: -3873px; top: 150px; width: 5550px; height: 80px; background: gray; }
    #pill { position: absolute; top: 100px; }
    #songs { position: absolute; top: 300px; }
    #post { position: absolute; top: 400px; }
  </style></head><body>
    <input type="file" accept="video/mp4"><button id="select">Select Song</button>
    <div id="songs" role="dialog" hidden><textarea placeholder="Search by song name"></textarea>
      <ul><li><a href="/song/${ID}">Synthetic song</a><p></p><button id="use">Use</button><button>A</button><button>B</button></li></ul>
    </div>
    <canvas width="20" height="20"></canvas>
    <span style="position:absolute;top:40px">3:07</span>
    ${kind === 'missing-window' ? '' : '<span id="pill">2:38</span>'}${waveform}
    <div style="position:absolute;top:130px"><span><span>0:00</span></span> / <span>0:26</span></div>
    <span style="position:absolute;top:250px">3:07</span>
    <button id="next">Next</button>
    <section id="post" hidden><textarea placeholder="Add a caption..."></textarea><div id="lyrics"></div><button id="publish">Post</button></section>
    <script>
      document.querySelector('input[type=file]').onchange = () => {
        const video = document.createElement('video');
        Object.defineProperties(video, { readyState: { value: 2 }, videoWidth: { value: 100 }, currentSrc: { value: 'blob:uploaded' } });
        document.body.append(video);
      };
      window.windowAt = 158; window.publishClicks = 0; window.points = []; window.dragCount = 0;
      window.searchSettled = false; window.usedAfterSearch = false;
      const strip = document.querySelector('.waveform, #strip');
      let down = null;
      strip.addEventListener('mousedown', event => { down = event.clientX; window.points.push([event.clientX, event.clientY]); });
      document.addEventListener('mouseup', event => {
        if (down === null) return;
        window.points.push([event.clientX, event.clientY]); window.dragCount++;
        window.windowAt = Math.max(0, window.windowAt - (event.clientX - down) / 21.4);
        document.getElementById('pill').textContent = Math.floor(window.windowAt / 60) + ':' + String(Math.floor(window.windowAt % 60)).padStart(2, '0');
        down = null;
      });
      document.getElementById('select').onclick = () => document.getElementById('songs').hidden = false;
      document.querySelector('#songs textarea').oninput = async event => {
        const response = await fetch('/api/search?query=' + encodeURIComponent(event.target.value));
        await response.json();
        if (kind.startsWith('article-')) {
          const shorter = event.target.value === 'Synthetic song';
          const link = document.querySelector('#songs a');
          link.href = shorter && kind === 'article-match' ? '/song/${ID}' : '/song/87654321-dcba-4cba-8cba-cba987654321';
          link.textContent = shorter ? 'The Synthetic song' : 'Other result';
          document.querySelector('#songs p').textContent = '4:18';
          window.searchSettled = shorter;
          return;
        }
        if ('${kind}' !== 'unchanged-results') document.querySelector('#songs a').innerHTML = '<span>Synthetic song</span>';
        window.searchSettled = true;
      };
      document.getElementById('use').onclick = () => {
        window.usedAfterSearch = window.searchSettled;
        document.getElementById('songs').hidden = true;
      };
      document.getElementById('next').onclick = () => document.getElementById('post').hidden = false;
      document.getElementById('publish').onclick = () => window.publishClicks++;
      const kind = '${kind}';
      const host = document.getElementById('lyrics');
      const root = kind === 'shadow' ? host.attachShadow({ mode: 'open' }) : host;
      const checked = ${initiallyOn};
      const toggle = named => '<button role="switch" ' + (named ? 'aria-label="Show Lyrics" ' : '') + 'aria-checked="' + checked + '">Toggle</button>';
      if (kind === 'checkbox') root.innerHTML = '<label>Show Lyrics<input type="checkbox" ' + (checked ? 'checked' : '') + '></label>';
      else if (kind === 'fallback') root.innerHTML = '<div><span>Show Lyrics</span>' + toggle(false) + '</div>';
      else if (kind !== 'missing') root.innerHTML = toggle(true) + (kind === 'ambiguous' ? toggle(true) : '');
      for (const button of root.querySelectorAll('[role=switch]')) button.onclick = () => setTimeout(() => button.setAttribute('aria-checked', button.getAttribute('aria-checked') !== 'true'), 50);
    </script></body></html>`;
}

describe.skipIf(!canRun)('Suno Hook synthetic draft UI in Chrome', () => {
  let fixture;
  let video;
  beforeAll(async () => {
    fixture = await startOwnedBrowserFixture({ chromium, launchOptions: { executablePath: chrome, headless: true } });
    video = join(fixture.temp, 'synthetic.mp4');
    await writeFile(video, 'Synthetic upload fixture');
  }, 30000);
  afterAll(() => fixture?.close());

  it.each([
    { kind: 'article-match', initial: true, wanted: false },
    { kind: 'article-mismatch', initial: true, wanted: false, problem: /unique link to the selected song/ },
    { kind: 'unchanged-results', initial: true, wanted: false },
    { kind: 'checkbox', initial: true, wanted: false },
    { kind: 'shadow', initial: false, wanted: true },
    { kind: 'fallback', initial: true, wanted: false },
    { kind: 'ambiguous', initial: true, wanted: false, problem: /multiple Show Lyrics controls/ },
    { kind: 'missing', initial: true, wanted: false, problem: /no unambiguous Show Lyrics label/ },
    { kind: 'missing-window', initial: true, wanted: false, problem: /no window label to read/, windowProblem: true },
  ])('drags the visible strip and verifies $kind lyrics without posting', async ({ kind, initial, wanted, problem, windowProblem }) => {
    const context = await fixture.browser.newContext({ viewport: { width: 1000, height: 700 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    const errors = [], unexpected = [];
    page.on('pageerror', error => errors.push(error.message));
    page.waitForTimeout = async () => { expect(errors).toEqual([]); };
    const queries = [];
    const article = kind.startsWith('article-');
    await context.route('**/*', route => {
      if (route.request().url() === 'https://suno.com/hooks/create' && route.request().resourceType() === 'document') {
        return route.fulfill({ contentType: 'text/html', body: fixtureHtml(kind, initial) });
      }
      if (route.request().url().startsWith('https://suno.com/api/search?query=') && route.request().resourceType() === 'fetch') {
        queries.push(new URL(route.request().url()).searchParams.get('query'));
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ clips: [{ id: ID, title: 'Synthetic song', metadata: { duration: 258 } }] }) });
      }
      unexpected.push(route.request().resourceType());
      return route.abort();
    });
    try {
      const prepare = sunoHookAdapter.prepare(page, { video: { path: video }, songId: ID, title: article ? 'The Synthetic song' : 'Synthetic song',
        durationSec: 258, startSec: windowProblem ? 187 : 20, caption: 'Synthetic caption', showLyrics: wanted });
      if (problem) await expect(prepare).rejects.toThrow(problem);
      else {
        expect(await prepare).toMatchObject({ showLyrics: wanted, caption: 'Synthetic caption' });
        const control = page.locator('[role=switch],input[type=checkbox]');
        expect(await control.evaluate(el => el.getAttribute('aria-checked') === 'true' || el.checked === true)).toBe(wanted);
      }
      const state = await page.evaluate(() => ({ at: window.windowAt, points: window.points, drags: window.dragCount, posts: window.publishClicks,
        usedAfterSearch: window.usedAfterSearch }));
      expect(queries).toEqual(article ? ['The Synthetic song', 'Synthetic song'] : ['Synthetic song']);
      expect(state.usedAfterSearch).toBe(kind !== 'article-mismatch');
      if (windowProblem || kind === 'article-mismatch') {
        expect(state.at).toBe(158);
        expect(state.drags).toBe(0);
        expect(await page.locator('#post').isVisible()).toBe(false);
      } else {
        expect(Math.abs(state.at - 20)).toBeLessThanOrEqual(1);
        expect(state.drags).toBeGreaterThan(1);
      }
      expect(state.points.every(([x, y]) => x >= 0 && x < 1000 && y >= 150 && y <= 230)).toBe(true);
      expect(state.posts).toBe(0);
      expect(await page.locator('input[type=file]').evaluate(input => input.files[0].name)).toBe('synthetic.mp4');
      expect(unexpected).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 30000);
});
