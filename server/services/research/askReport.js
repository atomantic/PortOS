/** Read a saved report whole, for a question the user asks about it in Ask. */
import { ServerError } from '../../lib/errorHandler.js';
import { assertResearchEnabled } from './feature.js';
import { readReport } from './store.js';

const sourceLines = ({ number, title, url, quote }) => `[${number}] ${title}\nAddress: ${url}\nQuote: ${quote}`;

/** @returns {Promise<{ id: string, title: string, text: string }>} the report's own text, and its source list */
export async function readReportForAsk(reportId) {
  await assertResearchEnabled();
  const report = await readReport(reportId).catch((error) => {
    if (error.status !== 404) throw error;
    throw new ServerError('The attached report was deleted. Start a new conversation to go on without it.', { status: 409, code: 'ASK_REPORT_UNAVAILABLE' });
  });
  const text = report.status === 'complete'
    ? [report.body, '## Sources', ...report.sources.map(sourceLines)].join('\n\n')
    : report.rawText;
  if (!text) throw new ServerError('This report has no text to ask about.', { status: 409, code: 'ASK_REPORT_UNAVAILABLE' });
  return { id: report.id, title: report.question, text };
}
