/**
 * Erasure for removed GitHub accounts: thread titles, repo and user names in
 * the notification tables must not outlive the account that fetched them.
 */
import { withTransaction } from '../../lib/db.js';
import { NOTIFICATION_TYPES, removeByMetadata } from '../notifications.js';

// Every table keyed by account_id in lib/db/schema/githubNotifications.js.
export const ACCOUNT_KEYED_TABLES = Object.freeze([
  'github_notifications',
  'github_notification_sync',
  'github_notification_events',
  'github_notification_rules',
  'github_notification_mutes',
  'github_notification_audit_changes',
  'github_notification_audit_reports',
]);

/**
 * Delete the rows of every account not in `keepIds`, all tables or none. Keyed
 * on what remains, so rows left by an earlier removal or a failed purge go too.
 */
export const purgeNotificationRowsExcept = (keepIds) => withTransaction(async (client) => {
  for (const table of ACCOUNT_KEYED_TABLES) {
    await client.query(`DELETE FROM ${table} WHERE NOT (account_id = ANY($1::text[]))`, [keepIds]);
  }
});

/** The monthly audit's PortOS notice names the account and links to its page. */
export const removeAccountAuditNotice = (accountId) => removeByMetadata(
  'accountId', accountId, (notification) => notification.type === NOTIFICATION_TYPES.GITHUB_AUDIT,
);
