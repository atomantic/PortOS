import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { startOwnedBrowserFixture } from '../../test/browserFixture.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { readLatestImageResponse } from './geminiWebDriver.js';
import { parseQuotaDeferral } from '../../lib/image/imageQuotaSignal.js';
import { checkGeminiComposerLimit, isGeminiBusyRefusal } from '../geminiWebSession.js';
import { readLatestResponse } from '../videoGen/geminiWebDriver.js';

/**
 * Gemini Web's answer readers in real Chrome, over stand-ins for both answer layouts: the
 * classic one (the words in `model-response-content`, the action bar beside it) and the React
 * island (words, an Edit button and the action bar all directly in the answer). An answer's
 * text is its own words only, never its buttons or the ligature names of its icon glyphs, so
 * a refusal or a no-image error reads as Gemini wrote it.
 */
const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Gemini Web answer text', { Chrome: chrome });

const REFUSAL = 'I can create more images as soon as your limit resets. Check your usage in Settings.';
const ICON_ROW = '<button aria-label="Good response"><mat-icon>thumb_up</mat-icon></button>'
  + '<button aria-label="Bad response"><span class="google-symbols">thumb_down</span></button>'
  + '<button aria-label="Redo"><span class="material-symbols-outlined">refresh</span></button>'
  + '<div role="button" aria-label="More"><i class="material-icons">more_horiz</i></div>';
const CLASSIC = `<model-response>
  <model-response-content><p>I can create more images as soon as your limit resets.</p><p>Check your usage in <b>Settings</b>.</p></model-response-content>
  <message-actions>${ICON_ROW}</message-actions>
</model-response>`;
const ISLAND = `<div data-testid="model-response" data-turn-status="settled">
  <button>Edit <mat-icon>edit</mat-icon></button>
  <p>I can create more images as soon as your limit resets.</p><p>Check your usage in <b>Settings</b>.</p>
  <div data-testid="chat-response-action-bar">${ICON_ROW}</div>
</div>`;

describe.skipIf(!canRun)('Gemini Web answer text in Chrome', () => {
  let fixture;
  let page;
  beforeAll(async () => {
    fixture = await startOwnedBrowserFixture({ chromium, launchOptions: { executablePath: chrome, headless: true } });
    page = await fixture.browser.newPage();
  });
  afterAll(async () => { await fixture?.close(); });

  it.each([
    ['Limit reached · Resets 11:35 AM', 12 * 3600 + 15 * 60],
    ['Limit resets at 11:35 PM', 15 * 60],
    ['Limit resets at 12:00 AM', 40 * 60],
    ['Limit reached · Resets 12:00 PM', 12 * 3600 + 40 * 60],
  ])('reads the browser clock for %s and defers queued renders', async (banner, seconds) => {
    const tab = await fixture.browser.newPage({ timezoneId: 'America/Los_Angeles' });
    try {
      await tab.clock.setFixedTime(new Date('2026-01-10T07:20:00Z'));
      const ui = banner.startsWith('Limit reached')
        ? `<div><span>${banner}</span><button>See usage</button></div>`
        : `<button role="menuitem" disabled>Upgrade plan<span>${banner}</span></button>`;
      await tab.setContent(`<div hidden>Limit resets at 1:00 AM</div>${ui}`);
      const err = await checkGeminiComposerLimit(tab).catch(error => error);
      expect(err).toMatchObject({ code: 'GEMINI_WEB_QUOTA_EXHAUSTED' });
      expect(err.message).toContain(banner.split(' ').slice(-2).join(' '));
      expect(isGeminiBusyRefusal(err)).toBe(false);
      expect(parseQuotaDeferral(err.message)?.resetsInMs).toBe(seconds * 1000);
    } finally {
      await tab.close();
    }
  });

  it('does not hold for another day while the reset minute is still displayed', async () => {
    const tab = await fixture.browser.newPage({ timezoneId: 'UTC' });
    try {
      await tab.clock.setFixedTime(new Date('2026-01-10T11:35:14Z'));
      await tab.setContent('<div>Limit reached · Resets 11:35 AM</div>');
      const err = await checkGeminiComposerLimit(tab).catch(error => error);
      expect(err.code).toBe('GEMINI_WEB_QUOTA_EXHAUSTED');
      expect(parseQuotaDeferral(err.message)).toBeNull();
    } finally {
      await tab.close();
    }
  });

  it('ignores old replies, hidden menus, prompts and ambiguous or invalid times', async () => {
    await page.setContent('<model-response>Limit resets at 2:40 PM</model-response>'
      + '<div hidden>Limit reached · Resets 3:01 AM</div><div role="textbox">Limit resets at 4:30 AM</div>'
      + '<user-query>Limit resets at 3:01 AM</user-query><p>Limit resets at 11:35</p><p>Limit resets at 13:90 AM</p>');
    await expect(checkGeminiComposerLimit(page)).resolves.toBeUndefined();
  });

  it.each(['<user-query>New prompt</user-query>', '<div data-testid="user-query">New prompt</div>'])(
    'ignores the earlier player while the newest prompt is unanswered (%s)', async (query) => {
      const waiting = '<model-response><audio preload="none" src="data:audio/wav,old"></audio></model-response>' + query;
      await page.setContent(waiting);
      expect(await readLatestResponse(page, 'audio, video')).toEqual({ responded: false });
      await page.setContent(waiting + '<div data-testid="model-response"><video preload="none" src="data:video/mp4,new"></video></div>');
      expect(await readLatestResponse(page, 'audio, video')).toMatchObject({ mediaUrl: 'data:video/mp4,new' });
    },
  );

  it.each([['classic', CLASSIC], ['React island', ISLAND]])('reads only the words of a finished %s answer', async (_layout, answer) => {
    await page.setContent(`<!doctype html><html><body><model-response><p>An earlier answer</p></model-response>${answer}</body></html>`);
    for (const read of [readLatestImageResponse, readLatestResponse]) {
      const state = await read(page);
      expect(state).toMatchObject({ responded: true, finished: true, text: REFUSAL });
    }
  });
});
