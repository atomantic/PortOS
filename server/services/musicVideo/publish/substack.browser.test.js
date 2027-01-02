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
const fixture = (legacy = false) => `<!doctype html><button id="create">Create</button>
<button id="video" hidden>Video</button>
${legacy ? '' : '<button id="thumbnail-select" hidden>Select file</button>'}
<button id="select" hidden ${legacy ? '' : 'aria-label="Choose a video or audio file to upload"'}>${legacy ? 'Select file' : 'Upload a video or audio file'}</button><input type=file id="file" hidden accept="video/*,audio/*">
<input type=file id="thumbnail" hidden accept="image/*"><input id="sidebar-title" placeholder="Add a title..."><textarea id="sidebar-description" placeholder="Add a description..."></textarea>
<textarea id="post-title" data-testid="post-title" placeholder="Title" hidden></textarea><textarea id="post-subtitle" placeholder="Add a subtitle…" hidden></textarea>
<div class="tiptap ProseMirror" data-testid="editor" aria-label="Start writing..." contenteditable="true" hidden></div>
<button id="continue" hidden>Continue</button><button id="publish" hidden>Publish</button>
<script>
const el = id => document.getElementById(id);
el('create').onclick = () => { el('video').hidden = false; };
el('video').onclick = () => { el('select').hidden = false; if (el('thumbnail-select')) el('thumbnail-select').hidden = false; history.replaceState({}, '', '/publish/post/123${legacy ? '' : '?mediaType=video'}'); };
el('select').onclick = () => el('file').click();
if (el('thumbnail-select')) el('thumbnail-select').onclick = () => el('thumbnail').click();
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
  it.each([false, true])('uses the native file chooser (legacy: %s), writes the text, and never continues or publishes', async (legacy) => {
    const dir = await mkdtemp(join(tmpdir(), 'pico-substack-fixture-'));
    const path = join(dir, 'synthetic.mp4');
    await writeFile(path, 'synthetic file chooser fixture only');
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage();
      await page.route('**/*', route => route.request().url() === 'https://example.substack.com/publish'
        ? route.fulfill({ contentType: 'text/html', body: fixture(legacy) }) : route.abort());
      const summary = await substackAdapter.prepare(page, {
        publication: 'example.substack.com', substackFormat: 'video',
        title: 'Synthetic title', subtitle: 'Synthetic subtitle', body: 'Synthetic body\n\nSecond paragraph',
        video: { name: 'synthetic.mp4', path },
      });
      expect(summary.video).toBe('Native video selected: synthetic.mp4');
      expect(await page.locator('#post-title').inputValue()).toBe('Synthetic title');
      expect(await page.locator('#post-subtitle').inputValue()).toBe('Synthetic subtitle');
      expect(await page.locator('.ProseMirror').textContent()).toBe('Synthetic body\n\nSecond paragraph');
      expect(await page.locator('#file').evaluate(el => el.files[0]?.name)).toBe('synthetic.mp4');
      expect(await page.locator('#thumbnail').evaluate(el => el.files.length)).toBe(0);
      expect(await page.locator('#sidebar-title').inputValue()).toBe('');
      expect(await page.locator('#sidebar-description').inputValue()).toBe('');
      expect(await page.evaluate(() => window.submission)).toBe(false);
    } finally {
      await browser.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
});
