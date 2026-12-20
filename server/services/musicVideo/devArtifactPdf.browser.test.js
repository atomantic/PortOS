// Real-Chrome check of the sheet PDF export: a self-contained HTML sheet with an
// embedded image prints, in the jailed owned browser, to a multi-page Letter PDF
// that keeps the image, and a page that links remote files or throws still prints.
import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('portos-dev-artifact-pdf-');
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: ROOT }));
vi.mock('../../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: ROOT }));
vi.mock('../browserService.js', () => ({ loadConfig: async () => ({ chromePath: resolveTestChrome() }) }));

const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Sheet PDF export', { Chrome: chrome }, { onUnavailable: cleanupTempDataRoots });
// The export runs only in the OS-jailed preview browser, as generated previews do,
// so (like the greybox OS-jail proof) it runs on hosts providing that mechanism.
// test-memo: never — OS-jail availability decides whether the print can run.
const isolatedHost = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')
  || process.platform === 'linux' && existsSync('/usr/bin/bwrap');
const projects = await import('./projects/projects.js');
const { saveGeneratedDevArtifact } = await import('./devArtifactService.js');
const { renderDevArtifactPdf } = await import('./devArtifactPdf.js');

afterAll(cleanupTempDataRoots);

const sheet = (image) => `<!doctype html><html><head><meta charset="utf-8"><title>Sheet</title><style>
:root{--bg:#0b0f0d}body{margin:0;background:var(--bg);color:#e7ece9;font-family:Arial,sans-serif}
.wrap{max-width:1180px;margin:0 auto;padding:28px 20px}figure{margin:0 0 24px}img{display:block;width:100%}
section{min-height:900px}
</style></head><body><div class="wrap"><h1 id="title">Cast &amp; Sets</h1>
<section><h2>Lead</h2><figure><img src="${image}" alt="Lead"><figcaption>Lead · hero sheet</figcaption></figure></section>
<section><h2>Sets</h2><p>Big top, practice tent, ring.</p></section>
<img src="https://example.com/beacon.png" alt=""><link rel="stylesheet" href="https://example.com/site.css">
<script>document.getElementById('title').dataset.ran = '1'; missingFunction();</script>
</div></body></html>`;

describe.skipIf(!canRun || !isolatedHost)('dev artifact PDF export in the jailed browser', () => {
  it('prints a multi-page Letter PDF with the embedded image', { timeout: 120_000 }, async () => {
    const png = await sharp({ create: { width: 320, height: 180, channels: 3, background: { r: 200, g: 60, b: 40 } } }).png().toBuffer();
    const project = await projects.createProject({ name: 'Example Video' });
    const { artifact } = await saveGeneratedDevArtifact(project.id, {
      kind: 'cast-sets', title: 'Cast & Sets — Example Video', html: sheet(`data:image/png;base64,${png.toString('base64')}`), source: 'cast-and-sets',
    });

    const { bytes, filename } = await renderDevArtifactPdf(project.id, artifact.id);
    expect(filename).toBe('Cast-and-Sets-Example-Video-v1.pdf');
    const text = bytes.toString('latin1');
    expect(text.startsWith('%PDF-')).toBe(true);
    // Letter pages, more than one (the page is taller than a page), and the image kept.
    expect(text).toMatch(/\/MediaBox \[0 0 612 792\]/);
    expect(text.match(/\/Type \/Page\b/g)?.length).toBeGreaterThan(1);
    expect(text).toMatch(/\/Subtype \/Image/);
    // The scratch page is gone once the export resolves.
    expect(readdirSync(join(ROOT(), 'music-video-pdf'))).toEqual([]);
  });
});
