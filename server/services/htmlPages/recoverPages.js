/**
 * Recover a stored HTML Pages page that was cut short after the model had finished it, from the provider run's own saved output.
 *
 * A page is "cut" when its stored HTML is not a complete document: extraction always ends at `</html>`, so a stored page that does not end there was shortened by the store, not by the model. Pages saved before the store's size bound was raised were cut this way. The provider run's `output.txt` still holds the whole reply; a candidate is accepted only when its complete document starts with exactly the stored text, so a recovery can never swap in a different page.
 *
 * Disk reads only. Nothing here calls a model.
 */

import { extractHtmlDocument } from '../../lib/htmlPageBench.js';

// A provider run ends moments before its page is saved; a retry inside one page request adds a second run, still minutes apart at most.
const RUN_MATCH_WINDOW_MS = 30 * 60 * 1000;

/** True when the stored page holds HTML that stops short of a closing `</html>`. */
export const isCutPage = (page) => typeof page?.html === 'string' && page.html.length > 0 && !/<\/html>\s*$/i.test(page.html);

const near = (a, b) => {
  const at = Date.parse(a);
  const bt = Date.parse(b);
  return Number.isFinite(at) && Number.isFinite(bt) && Math.abs(at - bt) <= RUN_MATCH_WINDOW_MS;
};

/**
 * Provider run ids that may hold this page's reply: the id the page recorded, or for a page saved before ids were recorded,
 * runs from the same source, provider and model that ended near the page's finish time.
 */
async function candidateRunIds(run, page, { listRuns, source }) {
  if (page.agentRunId) return [page.agentRunId];
  if (!run.route || !page.finishedAt) return [];
  const { runs } = await listRuns(Number.MAX_SAFE_INTEGER, 0, source);
  return (runs || [])
    .filter((meta) => meta.providerId === run.route.providerId
      && (!run.route.model || meta.model === run.route.model)
      && near(meta.endTime || meta.startTime, page.finishedAt))
    .map((meta) => meta.id);
}

/**
 * The complete document for a cut page, or null when no saved run output holds one that extends the stored text.
 * @param {object} run the HTML Pages run record
 * @param {object} page one of its pages
 * @param {{ listRuns: Function, getRunOutput: Function, source: string, maxChars: number }} deps
 */
export async function recoverCutPage(run, page, deps) {
  if (!isCutPage(page)) return null;
  for (const id of await candidateRunIds(run, page, deps)) {
    const output = await deps.getRunOutput(id).catch(() => null);
    if (!output) continue;
    const doc = extractHtmlDocument(output);
    if (doc.length > page.html.length && doc.length <= deps.maxChars && doc.startsWith(page.html)) return doc;
  }
  return null;
}
