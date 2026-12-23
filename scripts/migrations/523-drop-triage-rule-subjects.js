/**
 * Drop the message subject that triage rules stored (`exampleSubject`) and keep every other field.
 *
 * Rules are the user's own corrections, so the rule records themselves stay. The subject was private mail content
 * that the AI prompt no longer read (#14966), and it is no longer written. Rules recorded before per-account
 * rules keep their lack of `accountId`; the account purge handles them.
 *
 * Idempotent: a missing file, or one with no `exampleSubject`, is left byte-for-byte unchanged.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RULES_PATH = 'messages/triage-rules.json';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', RULES_PATH);
    const store = await readJsonOrNull(path);
    if (!isPlainObject(store) || !Array.isArray(store.rules)) return { rules: 0 };
    let stripped = 0;
    for (const rule of store.rules) {
      if (!isPlainObject(rule) || !Object.hasOwn(rule, 'exampleSubject')) continue;
      delete rule.exampleSubject;
      stripped += 1;
    }
    if (stripped) {
      await writeJsonAtomic(path, store);
      console.log(`🧹 Removed stored mail subjects from ${stripped} triage rule(s)`);
    }
    return { rules: stripped };
  },
};
