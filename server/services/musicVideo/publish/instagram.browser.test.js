// Isolated synthetic composer. No network requests, credentials or uploads to a real platform.
import { describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserSuiteCanRun, resolveTestChrome } from '../../../lib/browserSuiteGate.js';
import { instagramAdapter } from './instagram.js';

const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Instagram reel sharing', { Chrome: chrome });
const fixture = ({ on, mode, aiOn = false }) => `<!doctype html><meta charset="utf-8"><button id="create"><svg aria-label="New post" width="20" height="20"></svg></button>
<div role="dialog" id="composer" hidden><input type="file" accept="video/mp4" hidden>
<div id="crop" hidden><button><svg aria-label="Select crop" width="20" height="20"></svg></button><div id="original" hidden>Original</div></div>
<button id="next" hidden>Next</button><div id="fields" hidden>
<div aria-label="Add a caption..." contenteditable="true"></div>
<button id="shareTo" aria-expanded="${mode !== 'collapsed'}">Share to</button><div id="facebook" ${['missing', 'collapsed'].includes(mode) ? 'hidden' : ''}>
<span role="img" aria-label="Share to Facebook" style="display:inline-block;width:12px;height:12px"></span>
<span>Example Page</span> <span>Facebook · Public</span>
<span id="contradictoryName" hidden>Notifications</span>
<button role="switch" aria-checked="${on}" id="fb" ${mode === 'unnamed' ? '' : mode === 'contradictory-name' ? 'aria-label="Notifications"' : mode === 'contradictory-reference' ? 'aria-labelledby="contradictoryName" aria-label="Share reel to Facebook"' : 'aria-label="Share reel to Facebook"'} ${mode === 'unrelated-switch' ? 'hidden' : ''}></button>
${mode === 'ambiguous' ? '<button role="switch" aria-checked="true" aria-label="Unknown switch"></button>' : ''}</div>
<button id="advanced">Advanced settings</button><div id="ai" hidden><span>Add AI label</span><button role="switch" aria-checked="${aiOn}" id="aiSwitch"></button></div>
<button id="share">Share</button></div></div>
<div role="dialog" id="confirm" hidden><h2>${mode === 'permission' ? 'Connect Facebook?' : 'Stop sharing to Facebook?'}</h2>
<button id="reel">Don't share this reel</button><button id="global">Stop sharing all reels</button><button id="cancel">Cancel</button></div>
<script>
const el = id => document.getElementById(id);
window.clicks = { fb: 0, reel: 0, global: 0, share: 0 };
window.aiClicks = 0;
el('create').onclick = () => { el('composer').hidden = false; };
document.querySelector('input[type=file]').onchange = () => { el('crop').hidden = false; el('next').hidden = false; };
el('crop').querySelector('button').onclick = () => { el('original').hidden = false; };
let next = 0; el('next').onclick = () => { if (++next === 1) el('crop').hidden = true; else { el('next').hidden = true; el('fields').hidden = false; } };
el('shareTo').onclick = () => { el('shareTo').setAttribute('aria-expanded','true'); el('facebook').hidden = false; };
el('advanced').onclick = () => { el('ai').hidden = false; };
el('aiSwitch').onclick = () => { window.aiClicks++; el('aiSwitch').setAttribute('aria-checked', el('aiSwitch').getAttribute('aria-checked') === 'true' ? 'false' : 'true'); };
el('fb').onclick = () => { window.clicks.fb++; if (${JSON.stringify(mode)} === 'permission' || el('fb').getAttribute('aria-checked') === 'true') el('confirm').hidden = false; else el('fb').setAttribute('aria-checked','true'); };
el('reel').onclick = () => { window.clicks.reel++; el('fb').setAttribute('aria-checked','false'); el('confirm').hidden = true; };
el('global').onclick = () => window.clicks.global++;
el('share').onclick = () => window.clicks.share++;
</script>`;

describe.skipIf(!canRun)('Instagram reel sharing in isolated Chromium', () => {
  it.each([
    { on: true, want: undefined, mode: 'normal', expected: 'On for this reel', fb: 0, reel: 0 },
    { on: false, want: true, mode: 'normal', aiWant: true, expected: 'On for this reel', fb: 1, reel: 0 },
    { on: true, want: false, mode: 'normal', aiOn: true, aiWant: false, expected: 'Off for this reel', fb: 1, reel: 1 },
    { on: true, want: true, mode: 'normal', aiOn: true, aiWant: true, expected: 'On for this reel', fb: 0, reel: 0 },
    { on: false, want: undefined, mode: 'normal', expected: 'On for this reel', fb: 1, reel: 0 },
    { on: false, want: true, mode: 'unnamed', expected: 'On for this reel', fb: 1, reel: 0 },
    { on: false, want: true, mode: 'contradictory-name', expected: 'Could not verify', fb: 0, reel: 0 },
    { on: true, want: true, mode: 'contradictory-name', expected: 'Could not verify', fb: 0, reel: 0 },
    { on: false, want: true, mode: 'contradictory-reference', expected: 'Could not verify', fb: 0, reel: 0 },
    { on: true, want: false, mode: 'normal', expected: 'Off for this reel', fb: 1, reel: 1 },
    { on: false, want: false, mode: 'normal', expected: 'Off for this reel', fb: 0, reel: 0 },
    { on: true, want: false, mode: 'unrelated-switch', expected: 'Could not verify', fb: 0, reel: 0 },
    { on: true, want: false, mode: 'ambiguous', expected: 'Could not verify', fb: 0, reel: 0 },
    { on: false, want: true, mode: 'permission', expected: 'Could not verify', fb: 1, reel: 0 },
    { on: true, want: false, mode: 'permission', expected: 'Could not verify', fb: 1, reel: 0 },
    { on: true, want: true, mode: 'collapsed', expected: 'On for this reel', fb: 0, reel: 0 },
    { on: true, want: true, mode: 'missing', expected: 'Could not verify', fb: 0, reel: 0 },
  ])('uses only the connected reel control ($mode, $on → $want)', async scenario => {
    const dir = await mkdtemp(join(tmpdir(), 'instagram-reel-test-'));
    const path = join(dir, 'synthetic.mp4');
    await writeFile(path, 'synthetic chooser fixture');
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      await page.route('**/*', route => route.request().url() === 'https://www.instagram.com/'
        ? route.fulfill({ contentType: 'text/html', body: fixture(scenario) }) : route.abort());
      const summary = await instagramAdapter.prepare(page, { video: { path }, caption: 'Example caption', instagramShareToFacebook: scenario.want, aiLabel: scenario.aiWant });
      expect(summary['Facebook reel sharing']).toContain(scenario.expected);
      if (scenario.expected !== 'Could not verify') expect(summary['Facebook destination']).toBe('Example Page · Public');
      expect(await page.evaluate(() => window.clicks)).toEqual({ fb: scenario.fb, reel: scenario.reel, global: 0, share: 0 });
      expect(await page.locator('#aiSwitch').getAttribute('aria-checked')).toBe(String(scenario.aiOn === true || scenario.aiWant === true));
      expect(await page.evaluate(() => window.aiClicks)).toBe(scenario.aiWant === true && scenario.aiOn !== true ? 1 : 0);
      expect(summary.aiLabel).toMatch(scenario.aiWant === true ? /^On$/ : /Left unchanged/);
      expect(await page.locator('[aria-label="Add a caption..."]').textContent()).toBe('Example caption');
    } finally {
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
});
