/** Capture the HTML document an agentic CLI wrote, instead of a chat summary. */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractHtmlDocument, scoreHtmlPage } from '../../lib/htmlPageBench.js';

export const HTML_PAGE_OUTPUT_NAME = 'page.html';

const SKIP_DIRS = new Set(['node_modules', '.git']);

/** A private directory whose `page.html` is the run's deliverable. */
export const createHtmlPagesWorkspace = () => mkdtemp(join(tmpdir(), 'portos-html-page-'));

export const removeHtmlPagesWorkspace = (dir) => rm(dir, { recursive: true, force: true });

/**
 * Tell an agentic CLI where the document goes. The sentence is not itself a document:
 * `<!doctype html>` is not alone at the start of a line.
 * @param {string} prompt
 * @param {string} outputPath
 */
export function htmlPagesCliDeliveryPrompt(prompt, outputPath) {
  return `${prompt}

Agent delivery:
You may use subagents. Write the complete HTML document to this exact file and do not finish until that file exists:
${outputPath}
That file must begin with a line that is <!doctype html>, then an <html> element, and it must close with </html>. A prose summary is not the page. Do not commit, and do not modify files outside this directory.`;
}

async function walkHtml(dir, depth, into) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < 4) await walkHtml(path, depth + 1, into);
      continue;
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.html')) continue;
    const text = await readFile(path, 'utf8').catch(() => '');
    if (text) into.push({ path, text, preferred: entry.name === HTML_PAGE_OUTPUT_NAME });
  }
}

/** HTML files written under the workspace, preferred name first. */
export async function readWorkspaceHtml(dir) {
  const found = [];
  await walkHtml(dir, 0, found);
  return found;
}

/**
 * The best real document among the chat reply and files the agent wrote.
 * A file wins a tie with the reply so a summary that also quotes a document does not replace the file.
 * @param {{ reply?: string, files?: Array<{ text: string, preferred?: boolean }> }} input
 * @returns {string}
 */
export function chooseHtmlDocument({ reply = '', files = [] } = {}) {
  const candidates = [];
  for (const file of files) {
    const doc = extractHtmlDocument(file.text);
    if (doc) candidates.push({ doc, preferred: file.preferred === true, fromFile: true });
  }
  const fromReply = extractHtmlDocument(reply);
  if (fromReply) candidates.push({ doc: fromReply, preferred: false, fromFile: false });
  if (!candidates.length) return '';
  candidates.sort((a, b) => {
    const score = scoreHtmlPage(b.doc).passed - scoreHtmlPage(a.doc).passed;
    if (score) return score;
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
    if (a.fromFile !== b.fromFile) return a.fromFile ? -1 : 1;
    return b.doc.length - a.doc.length;
  });
  return candidates[0].doc;
}
