/**
 * Music Video — print an HTML development artifact (the Cast & Sets sheet, a
 * catalog guide, an imported treatment) to a shareable PDF.
 *
 * The page renders in the same OS-jailed, network-less owned browser the
 * greybox capture uses: an imported artifact is untrusted HTML, and the sheet
 * PortOS writes embeds every image as a `data:` URI, so nothing needs the
 * network. Chrome's own print engine lays it out, so the PDF matches what the
 * viewer shows (dark background included) instead of a second layout to keep
 * in step with the sheet generators.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { PREVIEW_PAGE_CSP, previewIsolationPlan } from '../../lib/generatedPreviewSandbox.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { resolveDevArtifactDownload } from './devArtifactService.js';

// The preview policy, except that a remote image, stylesheet, font or script is
// allowed as far as the browser's request interception, which answers it empty:
// an imported page that links one still prints (without it) instead of the
// policy violation failing the export. Nothing reaches the network either way.
const PRINT_PAGE_CSP = PREVIEW_PAGE_CSP
  .replace("script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' http: https:")
  .replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' http: https:")
  .replace("img-src 'self' data: blob:", "img-src 'self' data: blob: http: https:")
  .replace("font-src 'self' data:", "font-src 'self' data: http: https:")
  .replace("media-src 'self' data: blob:", "media-src 'self' data: blob: http: https:");

// One print browser at a time: each export launches its own jailed Chrome.
const printQueue = createKeyCachedQueue();
const PRINT_TIMEOUT_MS = 90_000;
// CSS pixels laid out across a page width: Letter is 8.5in × 96px, and the
// sheets are designed for a ~1180px column, so print at 0.75 (≈1088px wide).
const PRINT_SCALE = 0.75;
// Read the PDF back in bounded chunks instead of one CDP message.
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

// Added after load, so a stored artifact is never rewritten: keep the page's
// colors (the body background reaches the page edge), keep a figure, card or
// heading whole on one page and with what follows it, and cap a sheet image at
// most of a page so one tall plate does not push a near-empty page ahead of it.
const PRINT_STYLE = `@page{size:letter;margin:0}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
figure,img,tr,dl,.subject,.set,h1,h2,h3{break-inside:avoid}
h1,h2,h3{break-after:avoid}
figure img{max-height:60vh;object-fit:contain}`;

const injectPrintStyle = `(() => {
  const style = document.createElement('style');
  style.textContent = ${JSON.stringify(PRINT_STYLE)};
  document.head ? document.head.append(style) : document.documentElement.append(style);
  return Promise.all([...document.images].map((img) => (img.complete ? null : new Promise((done) => {
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
  })))).then(() => true);
})()`;

/**
 * Whether this host can print: the export runs only in the OS-jailed preview
 * browser, so a host without Seatbelt or bubblewrap (Windows) refuses every
 * export. Resolves `{ available, reason }`; `reason` names the missing jail.
 * Read from the host, never inferred from the visiting browser's OS.
 */
export async function devArtifactPdfAvailability() {
  const { readPreviewIsolationSupport } = await import('../htmlComposition/ownedBrowser.js');
  const plan = previewIsolationPlan({ ...(await readPreviewIsolationSupport()), executable: 'chrome', profileDir: 'profile', isolation: 'required' });
  return plan.supported ? { available: true, reason: null }
    : { available: false, reason: `PDF export runs in the sandboxed preview browser. ${plan.reason}` };
}

/** A download name from the artifact title: letters, digits, dashes; never empty. */
export function devArtifactPdfFilename(artifact, version) {
  const base = String(artifact?.title || 'artifact')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 80).replace(/-+$/, '') || 'artifact';
  return `${base}-v${version}.pdf`;
}

async function readStream(page, handle) {
  const chunks = [];
  try {
    for (;;) {
      const { data, base64Encoded, eof } = await page.send('IO.read', { handle, size: READ_CHUNK_BYTES });
      if (data) chunks.push(Buffer.from(data, base64Encoded ? 'base64' : 'utf8'));
      if (eof) break;
    }
  } finally {
    await page.send('IO.close', { handle }).catch(() => {});
  }
  return Buffer.concat(chunks);
}

async function printHtml(html) {
  const { openComposition } = await import('../htmlComposition/browser.js');
  const parent = join(PATHS.data, 'music-video-pdf');
  await mkdir(parent, { recursive: true });
  const scratch = await mkdtemp(join(parent, 'print-'));
  let page;
  try {
    await writeFile(join(scratch, 'index.html'), html);
    page = await openComposition(relative(PATHS.data, scratch), {
      ownedBrowser: true, isolation: 'required', contentSecurityPolicy: PRINT_PAGE_CSP,
      signal: AbortSignal.timeout(PRINT_TIMEOUT_MS), lockLoopback: true, refuseUnknown: 'empty',
      // A page script error is reported, not fatal: the page still prints as drawn.
      previewBridge: true, onEvent: () => {},
    });
    await page.evaluate(injectPrintStyle, 'print style');
    const { stream } = await page.send('Page.printToPDF', {
      printBackground: true, preferCSSPageSize: true, scale: PRINT_SCALE, transferMode: 'ReturnAsStream',
    });
    const bytes = await readStream(page, stream);
    page.check();
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('The browser did not return a PDF');
    return bytes;
  } finally {
    await page?.close().catch((error) => console.error(`❌ Music Video PDF browser close failed: ${error.message}`));
    await rm(scratch, { recursive: true, force: true }).catch((error) => console.error(`❌ Music Video PDF scratch cleanup failed: ${error.message}`));
  }
}

/**
 * Print one version (null = current) of an HTML development artifact.
 * Resolves `{ bytes, filename }`; refuses non-HTML artifacts with 400 and a
 * file missing on this machine with 404.
 */
export async function renderDevArtifactPdf(projectId, artifactId, version = null, { print = printHtml } = {}) {
  const { path, mimeType, artifact, version: resolved } = await resolveDevArtifactDownload(projectId, artifactId, version);
  if (mimeType !== 'text/html') {
    throw new ServerError('Only HTML sheets can be exported as PDF', { status: 400, code: 'DEV_ARTIFACT_PDF_UNSUPPORTED' });
  }
  const html = await readFile(path, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') throw new ServerError('The artifact file is not on this machine', { status: 404, code: 'DEV_ARTIFACT_FILE_MISSING' });
    throw error;
  });
  const bytes = await printQueue('browser', () => print(html)).catch((error) => {
    if (error?.code === 'PREVIEW_ISOLATION_UNAVAILABLE') {
      throw new ServerError('PDF export needs the sandboxed preview browser, which is unavailable on this machine', { status: 503, code: 'DEV_ARTIFACT_PDF_UNAVAILABLE' });
    }
    if (error instanceof ServerError) throw error;
    console.error(`❌ Music Video PDF export ${artifactId} failed: ${error?.message || error}`);
    throw new ServerError('The sheet could not be printed to PDF', { status: 500, code: 'DEV_ARTIFACT_PDF_FAILED' });
  });
  console.log(`📄 Music Video PDF ${artifactId} v${resolved} exported (${Math.round(bytes.length / 1024)} KB)`);
  return { bytes, filename: devArtifactPdfFilename(artifact, resolved) };
}
