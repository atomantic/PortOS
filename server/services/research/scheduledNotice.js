/**
 * Tell the user about a scheduled version, only when it cites a new source or did not complete. Best effort: a
 * failed notification never changes the report. Each report keeps one alert, replaced by the next.
 */
import { compareSources } from '../../lib/brain/researchChanges.js';
import { NOTIFICATION_TYPES } from '../../lib/notificationTypes.js';
import { pluralize, trimToClause } from '../../lib/textUtils.js';
import { PRIORITY_LEVELS, replaceByMetadata } from '../notifications.js';
import { readPreviousComplete, readReport } from './store.js';

const QUESTION_MAX_CHARS = 160;

// No page title or answer text: both come from the web.
async function describe(report) {
  if (report.status === 'complete') {
    const previous = await readPreviousComplete(report);
    const count = compareSources(previous?.sources ?? [], report.sources).added.length;
    return count ? { title: 'Research found new sources', detail: `${pluralize(count, 'new source')}.` } : null;
  }
  // The user stopped this one.
  if (report.status === 'cancelled') return null;
  return { title: 'Scheduled research did not complete', detail: report.problem ?? 'No reason was recorded.' };
}

export async function notifyScheduledVersion(id) {
  try {
    const report = await readReport(id);
    if (!report.scheduled) return;
    const news = await describe(report);
    if (!news) return;
    await replaceByMetadata('researchSeriesId', report.seriesId, {
      type: NOTIFICATION_TYPES.RESEARCH_REFRESH,
      title: news.title,
      description: `“${trimToClause(report.question, QUESTION_MAX_CHARS)}”: ${news.detail}`,
      priority: PRIORITY_LEVELS.LOW,
      link: `/brain/research/${id}`,
      metadata: { researchSeriesId: report.seriesId },
    });
  } catch (error) {
    console.error(`❌ Research ${id} notification failed: ${error.code || error.message}`);
  }
}
