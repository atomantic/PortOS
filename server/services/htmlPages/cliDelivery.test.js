import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractHtmlDocument } from '../../lib/htmlPageBench.js';
import { chooseHtmlDocument, createHtmlPagesWorkspace, htmlPagesCliDeliveryPrompt, readWorkspaceHtml, removeHtmlPagesWorkspace } from './cliDelivery.js';

const good = '<!doctype html>\n<html><body><p>film</p></body></html>';
const prose = 'After you approve this plan, the reply is only the document, starting at `<!doctype html>`.';
const dirs = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('html page delivery', () => {
  it('tells the agent it may use subagents and names the output file without being a document itself', () => {
    const prompt = htmlPagesCliDeliveryPrompt('Build the film.', '/tmp/portos-html-page/page.html');
    expect(prompt).toContain('You may use subagents');
    expect(prompt).toContain('/tmp/portos-html-page/page.html');
    expect(extractHtmlDocument(prompt)).toBe('');
  });

  it('prefers the written file over a prose reply that mentions the doctype', async () => {
    const dir = await createHtmlPagesWorkspace();
    dirs.push(dir);
    await writeFile(join(dir, 'page.html'), good);
    const files = await readWorkspaceHtml(dir);
    expect(chooseHtmlDocument({ reply: prose, files })).toBe(good);
    await removeHtmlPagesWorkspace(dir);
  });

  it('returns nothing when the reply and the workspace are both prose', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-html-page-'));
    dirs.push(dir);
    await writeFile(join(dir, 'notes.html'), `<p>${prose}</p>`);
    const files = await readWorkspaceHtml(dir);
    expect(chooseHtmlDocument({ reply: prose, files })).toBe('');
  });
});
