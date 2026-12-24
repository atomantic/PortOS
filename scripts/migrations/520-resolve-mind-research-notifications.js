/**
 * Resolve the notifications that asked the user to rate one Mind draft (#25735).
 *
 * A finished Mind draft now appears in the Ideas feed, and nothing creates, shows or completes this kind of
 * notification any more. The open ones are marked read and done, as rating the draft did. The drafts stay in
 * the Research collection.
 *
 * Idempotent: a second run finds nothing open and writes nothing.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const NOTIFICATIONS_PATH = 'notifications.json';
export const OWNED_OUTPUT_PATHS = [NOTIFICATIONS_PATH];

const isOpen = (record) => record?.type === 'mind_research_ready' && record.actionCompleted !== true;

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', NOTIFICATIONS_PATH);
    const history = await readJsonOrNull(path);
    const open = Array.isArray(history?.notifications) ? history.notifications.filter(isOpen) : [];
    if (!open.length) return;
    for (const record of open) Object.assign(record, { read: true, actionCompleted: true });
    await writeJsonAtomic(path, history);
    console.log(`🔔 Migration 520: resolved ${open.length} Mind draft notification(s); new drafts appear in the Ideas feed`);
  },
};
