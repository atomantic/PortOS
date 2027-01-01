/**
 * Look for each source's quote on the page it cites, and save what was found with the report (#28168).
 *
 * The addresses come from a model that read untrusted pages, so every hop is public-only, size
 * limited and time limited. No provider is called and no page is stored. A check starts when a run
 * completes or on request, never at boot or when a page is opened.
 */
import { SOURCE_CHECK_RESULTS } from '../../lib/brain/researchSpec.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { ServerError } from '../../lib/errorHandler.js';
import { fetchPageText, renderPageText } from '../../lib/fetchPageText.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { assertResearchEnabled } from './feature.js';
import { findQuote, preparePage } from './quoteMatch.js';
import { announce, readReport, saveSourceChecks } from './store.js';

const [FOUND, NOT_FOUND, UNCHECKED] = SOURCE_CHECK_RESULTS;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const SITES_AT_ONCE = 4;
// Named entities a quote is likely to run into. The page-to-text step decodes only XML's own.
const ENTITIES = {
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', lsaquo: '‹', rsaquo: '›',
  ndash: '–', mdash: '—', hellip: '…', bull: '•', euro: '€', trade: '™', minus: '−',
  // Latin-1 names, in code point order from U+00A1.
  ...Object.fromEntries(('iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest '
    + 'Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig '
    + 'agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml')
    .split(' ').map((name, index) => [name, String.fromCodePoint(0xa1 + index)])),
};
const PROBLEMS = {
  unsafe: 'PortOS does not open this address.',
  type: 'The page is not text, for example a PDF.',
  size: 'The page is too large.',
  timeout: 'The page took too long to answer.',
  failed: 'The page could not be reached, or it redirected somewhere PortOS does not open.',
  unreadable: 'The page could not be read.',
};

// Shared by every check, so two reports that cite one site still ask it one page at a time.
const siteQueue = createKeyCachedQueue();
// Report id to the AbortController of its running check.
const running = new Map();

export const isCheckingSources = (id) => running.has(id);
export const cancelSourceCheck = (id) => running.get(id)?.abort();
export const cancelSourceChecks = () => { for (const controller of running.values()) controller.abort(); };

/** The text of one cited page, or why there is none. */
async function readPage(url, signal) {
  const page = await fetchPageText(url, { maxBytes: MAX_BYTES, timeoutMs: TIMEOUT_MS, signal });
  if (page.failure) return { problem: page.failure === 'status' ? `The site answered with HTTP ${page.status}.` : PROBLEMS[page.failure] };
  if (page.text.includes('\0') || page.text.startsWith('%PDF-')) return { problem: PROBLEMS.type };
  const text = renderPageText(page.text, page.contentType, { extraEntities: ENTITIES });
  if (!text.trim()) return { problem: 'The page has no readable text.' };
  // Bytes in another encoding decode to U+FFFD, so words that are there may not match.
  return { prepared: preparePage(text), damaged: text.includes('\uFFFD') };
}

function judge(page, quote) {
  if (page.problem) return { result: UNCHECKED, reason: page.problem };
  const match = findQuote(page.prepared, quote);
  if (!match) return { result: UNCHECKED, reason: 'This source has no quote to look for.' };
  if (match.found) return { result: FOUND, excerpt: match.excerpt };
  if (page.damaged) return { result: UNCHECKED, reason: 'The page uses a text encoding PortOS cannot read.' };
  return { result: NOT_FOUND };
}

const addressOf = (url) => url.replace(/#.*$/, '');

/** Each address once, sites side by side and the pages of one site in turn. */
async function readPages(sources, signal) {
  const sites = Map.groupBy(new Set(sources.map((source) => addressOf(source.url))), (url) => URL.parse(url)?.hostname ?? url);
  const pages = new Map();
  await mapWithConcurrency([...sites], SITES_AT_ONCE, async ([site, urls]) => {
    for (const url of urls) {
      if (signal.aborted) return;
      pages.set(url, await siteQueue(site, () => readPage(url, signal)));
    }
  });
  return pages;
}

async function check(id, sources, signal) {
  const pages = await readPages(sources, signal);
  if (signal.aborted) return;
  const checkedAt = new Date().toISOString();
  const checked = sources.map((source) => ({ ...source, check: { ...judge(pages.get(addressOf(source.url)), source.quote), checkedAt } }));
  if (!await saveSourceChecks(id, checked)) return;
  console.log(`🔗 Research ${id} sources checked: ${checked.filter((source) => source.check.result === FOUND).length} of ${checked.length} quotes found`);
}

/**
 * Start checking a complete report's sources. Answers with the report, marked `checking`; the
 * results arrive as a `brain:research:changed` event. A failed check leaves the report as it was.
 */
export async function startSourceCheck(id) {
  // Taken without yielding, so two requests cannot both start.
  if (running.has(id)) throw new ServerError('The sources of this report are already being checked.', { status: 409, code: 'RESEARCH_CHECK_RUNNING' });
  const controller = new AbortController();
  running.set(id, controller);
  let report;
  try {
    // After the reservation, so turning the feature off cannot miss this check.
    await assertResearchEnabled();
    report = await readReport(id);
    if (report.status !== 'complete') throw new ServerError('Only a complete report has sources to check.', { status: 409, code: 'RESEARCH_NOT_COMPLETE' });
  } catch (error) {
    running.delete(id);
    throw error;
  }
  announce([id], 'complete');
  void check(id, report.sources, controller.signal)
    .catch((error) => console.error(`❌ Research ${id} sources were not checked: ${error.code || error.message}`))
    .finally(() => {
      running.delete(id);
      announce([id], 'complete');
    });
  return { ...report, checking: true };
}
