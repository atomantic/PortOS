/** Pure action-queue link and notification-bell badge helpers shared without pulling ActionQueuePreview. */
import { formatCount } from './formatters';

export const actionSelectionLink = (id) => `/review/${encodeURIComponent(id)}?view=today`;

export const isOptionalSoftwareUpdate = (item) =>
  item.source === 'updates' && item.isRecommendation === true && item.required !== true;

/** Badge count and aria label derived from the action queue for the notification bell trigger. */
export function getNotificationBellMeta(actionQueue) {
  const requiredCount = actionQueue.data?.items.filter((item) => item.required === true).length;
  const softwareCount = actionQueue.data?.items.filter(isOptionalSoftwareUpdate).length;
  const count = requiredCount == null ? null : requiredCount + softwareCount;
  const partialCount = actionQueue.data?.partial || Boolean(actionQueue.error);
  const sources = Object.values(actionQueue.data?.sources || {});
  const onlyUnverifiedChecks = !actionQueue.error && actionQueue.data?.partial
    && sources.some((source) => source.incomplete)
    && sources.every((source) => !source.error && !source.truncation && source.availability !== 'unavailable' && source.available !== false);
  const countSubject = softwareCount ? 'action item' : 'required action';
  const actionCountLabel = count == null
    ? (actionQueue.error ? 'actions unavailable' : 'loading actions')
    : count === 0 ? (partialCount ? 'action checks incomplete' : 'no action items')
      : `${partialCount ? 'at least ' : ''}${formatCount(count)} ${countSubject}${count === 1 ? '' : 's'}`;
  const showBadge = count > 0 || (partialCount && !onlyUnverifiedChecks);
  const badgeText = !count ? '?' : count > 99 ? '99+' : `${formatCount(count)}${partialCount ? '+' : ''}`;
  return { count, actionCountLabel, showBadge, badgeText };
}
