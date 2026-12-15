import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { startOwnedBrowserFixture } from '../../test/browserFixture.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { readLatestImageResponse } from './geminiWebDriver.js';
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

  it.each([['classic', CLASSIC], ['React island', ISLAND]])('reads only the words of a finished %s answer', async (_layout, answer) => {
    await page.setContent(`<!doctype html><html><body><model-response><p>An earlier answer</p></model-response>${answer}</body></html>`);
    for (const read of [readLatestImageResponse, readLatestResponse]) {
      const state = await read(page);
      expect(state).toMatchObject({ responded: true, finished: true, text: REFUSAL });
    }
  });
});
