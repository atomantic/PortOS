/** Source-owned feedback for an actual Mind research artifact. Feedback is
 * private trajectory evidence, never a publish, retry or new wake request. */
import { createHash } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { NOTIFICATION_TYPES } from '../../lib/notificationTypes.js';
import { completeNotificationActions, getNotifications } from '../notifications.js';
import { appendPersistentMindAnnotation } from './persistentMindContext.js';

export async function rateMindResearchRender(renderId, { rating, comment = '' } = {}) {
  if (!['positive', 'negative'].includes(rating)) {
    throw new ServerError('Choose thumbs up or thumbs down', { status: 400, code: 'INVALID_MIND_OUTPUT_RATING' });
  }
  if (comment.length > 1000) {
    throw new ServerError('Mind feedback can be up to 1000 characters', { status: 400, code: 'INVALID_MIND_OUTPUT_RATING' });
  }
  const type = NOTIFICATION_TYPES.MIND_RESEARCH_READY;
  const matches = (entry) => entry.type === type && entry.metadata?.renderId === renderId;
  const records = await getNotifications({ type, includeHidden: true });
  const record = records.find((entry) => matches(entry) && entry.actionCompleted !== true);
  if (!record) return null;
  const id = `research-feedback-${createHash('sha256').update(renderId).digest('hex')}`;
  const verdict = rating === 'positive' ? 'thumbs up' : 'thumbs down';
  const result = await appendPersistentMindAnnotation({
    id,
    text: `Owner rated Mind research draft ${renderId}: ${verdict}.${comment.trim() ? ` Feedback: ${comment.trim()}` : ''}`,
    outputFeedback: { kind: 'research-draft', rating, target: renderId, link: record.link },
  });
  if (result.error) throw new ServerError(result.error, { status: 409, code: 'MIND_OUTPUT_FEEDBACK_CONFLICT' });
  await completeNotificationActions(matches);
  return { success: true };
}
