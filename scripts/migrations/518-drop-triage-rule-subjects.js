/**
 * Drop the message subject that triage rules stored (`exampleSubject`), and drop the rules of removed mailboxes.
 *
 * Rules are the user's own corrections, so a rule stays while its mailbox may still be connected. The subject was
 * private mail content that the AI prompt no longer read (#14966), and it is no longer written. Rules recorded before
 * per-account rules have no `accountId`, and removing their account never erased them: one goes when no account of its
 * `source` is left. A missing or unparseable accounts file proves nothing, so it drops no rule.
 *
 * Idempotent: a missing rules file, or one with nothing to drop, is left byte-for-byte unchanged.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RULE_SOURCES = ['outlook', 'teams'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export default {
  async up({ rootDir }) {
    const messagesDir = join(rootDir, 'data', 'messages');
    const path = join(messagesDir, 'triage-rules.json');
    const store = await readJsonOrNull(path);
    if (!isPlainObject(store) || !Array.isArray(store.rules)) return { rules: 0, removed: 0 };
    const accounts = await readJsonOrNull(join(messagesDir, 'accounts.json'));
    const connected = isPlainObject(accounts) ? Object.values(accounts).map((account) => account?.type) : null;
    // A rule older than `source` could be from either kind of mailbox.
    const isOrphan = (rule) => connected !== null && isPlainObject(rule) && !rule.accountId
      && !(rule.source ? [rule.source] : RULE_SOURCES).some((source) => connected.includes(source));

    const kept = store.rules.filter((rule) => !isOrphan(rule));
    const removed = store.rules.length - kept.length;
    let stripped = 0;
    for (const rule of kept) {
      if (!isPlainObject(rule) || !Object.hasOwn(rule, 'exampleSubject')) continue;
      delete rule.exampleSubject;
      stripped += 1;
    }
    if (stripped || removed) {
      await writeJsonAtomic(path, { ...store, rules: kept });
      console.log(`🧹 Removed stored mail subjects from ${stripped} triage rule(s) and ${removed} rule(s) of removed mailboxes`);
    }
    return { rules: stripped, removed };
  },
};
