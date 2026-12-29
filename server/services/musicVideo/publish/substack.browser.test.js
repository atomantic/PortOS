// Synthetic publisher UI, with every request intercepted. Never connects to PortOS Browser.
import { describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserSuiteCanRun, resolveTestChrome } from '../../../lib/browserSuiteGate.js';
import { substackAdapter } from './substack.js';

const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Substack video composer', { Chrome: chrome });
const fixture = `<!doctype html><button id="create">Create</button>
<button id="video" hidden>Video</button>
<button id="select" hidden>Select file</button><input type=file id="file" hidden>
<textarea id="post-title" hidden></textarea><textarea id="post-subtitle" hidden></textarea>
<div class="ProseMirror" contenteditable="true" hidden></div>
<button id="continue" hidden>Continue</button><button id="publish" hidden>Publish</button>
<script>
const el = id => document.getElementById(id);
el('create').onclick = () => { el('video').hidden = false; };
el('video').onclick = () => { el('select').hidden = false; history.replaceState({}, '', '/publish/post/123'); };
el('select').onclick = () => el('file').click();
el('file').onchange = () => {
  for (const id of ['post-title', 'post-subtitle', 'continue', 'publish']) el(id).hidden = false;
  document.querySelector('.ProseMirror').hidden = false;
};
document.querySelector('.ProseMirror').onpaste = e => {
  e.preventDefault(); e.currentTarget.textContent = e.clipboardData.getData('text/plain');
};
window.submission = false;
el('continue').onclick = el('publish').onclick = () => { window.submission = true; };
</script>`;

describe.skipIf(!canRun)('Substack native video adapter in isolated Chromium', () => {
  it('uses a native file chooser, writes the text, and never continues or publishes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pico-substack-fixture-'));
    const path = join(dir, 'synthetic.mp4');
    await writeFile(path, 'synthetic file chooser fixture only');
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      await page.route('**/*', route => route.request().url() === 'https://example.substack.com/publish'
        ? route.fulfill({ contentType: 'text/html', body: fixture }) : route.abort());
      const summary = await substackAdapter.prepare(page, {
        publication: 'example.substack.com', substackFormat: 'video',
        title: 'Synthetic title', subtitle: 'Synthetic subtitle', body: 'Synthetic body',
        video: { name: 'synthetic.mp4', path },
      });
      expect(summary.video).toBe('Native video selected: synthetic.mp4');
      expect(await page.locator('#post-title').inputValue()).toBe('Synthetic title');
      expect(await page.locator('#post-subtitle').inputValue()).toBe('Synthetic subtitle');
      expect(await page.locator('.ProseMirror').textContent()).toBe('Synthetic body');
      expect(await page.locator('#file').evaluate(el => el.files[0]?.name)).toBe('synthetic.mp4');
      expect(await page.evaluate(() => window.submission)).toBe(false);
    } finally {
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
});
