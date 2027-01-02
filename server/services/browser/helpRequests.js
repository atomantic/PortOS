/** Requests for the user's help with one PortOS Browser tab: one notification per tab, which also records when the user is done. */

import { ServerError } from '../../lib/errorHandler.js';
import { isCdpTab } from '../../lib/cdpOriginMatch.js';
import { liveTabPath } from '../../lib/browser/liveTabPath.js';
import { NOTIFICATION_TYPES } from '../../lib/notificationTypes.js';
import { completeNotificationActions, getNotifications, replaceByMetadata } from '../notifications.js';
import { listCdpPages } from './cdpClient.js';

const TYPE = NOTIFICATION_TYPES.BROWSER_HELP_REQUEST;

// Only the origin: the rest of a sign-in address can hold tokens.
const originOf = (url) => (/^https?:/.test(url) && URL.canParse(url) ? new URL(url).origin : undefined);

const toRequest = ({ metadata, description, timestamp, actionCompleted }) => ({
  targetId: metadata.targetId,
  reason: description,
  requestedAt: timestamp,
  status: actionCompleted ? 'done' : 'waiting',
});

/** Newest first. A dismissed notification still waits for the user. */
export async function listTabHelpRequests() {
  return (await getNotifications({ type: TYPE, includeHidden: true })).map(toRequest);
}

/**
 * Ask the user to take over one open tab and return at once. A repeat for the same tab replaces its
 * notification. `site` is the address to offer when the tab is closed. By default it is the tab's own site.
 */
export async function requestTabHelp({ targetId, reason, site }) {
  const tab = (await listCdpPages({ strict: true })).find((entry) => entry.id === targetId && isCdpTab(entry));
  if (!tab) throw new ServerError('That tab is not open in PortOS Browser', { status: 404, code: 'TAB_NOT_FOUND' });
  const text = reason.replace(/\s+/g, ' ').trim();
  const current = (await listTabHelpRequests()).find((request) => request.targetId === targetId);
  if (current?.status !== 'waiting' || current.reason !== text) {
    await replaceByMetadata('targetId', targetId, {
      type: TYPE,
      title: 'A PortOS Browser tab needs you',
      description: text,
      priority: 'high',
      link: liveTabPath(targetId, { site: site ?? originOf(tab.url), control: true }),
      metadata: { targetId },
    });
  }
  return { targetId, status: 'waiting' };
}

export const completeTabHelp = (targetId) => completeNotificationActions((notification) => (
  notification.type === TYPE && notification.metadata?.targetId === targetId
));
