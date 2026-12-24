import { join } from 'node:path';
import { z } from '../lib/schema/index.js';
import { ServerError } from '../lib/errorHandler.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { atomicWrite, ensureDir, PATHS, readJSONFileStrict } from '../lib/fileUtils.js';

const RULES_FILE = join(PATHS.messages, 'triage-rules.json');
/** Account types whose corrections are recorded as triage rules. */
export const TRIAGE_RULE_SOURCES = ['outlook', 'teams'];
const MISSING_STORE = Symbol('missing triage rules');
const rulesStoreSchema = z.object({
  rules: z.array(z.object({
    senderPattern: z.string(),
    source: z.enum(['outlook', 'teams']).optional(),
    accountId: z.string().optional(),
    correctedAction: z.string(),
    count: z.number().int().positive().optional()
  }).passthrough())
}).passthrough();

// One tail for the shared rules file: each load→mutate→save cycle must see the
// previous cycle's result or overlapping corrections/deletions drop writes.
const queueWrite = createFileWriteQueue();

async function loadRules() {
  await ensureDir(PATHS.messages, { mode: 0o700 });
  const { ok, value } = await readJSONFileStrict(RULES_FILE, MISSING_STORE, { logError: false });
  if (ok && value === MISSING_STORE) return { rules: [] };
  if (!ok || !rulesStoreSchema.safeParse(value).success) {
    throw new ServerError('Message triage rules storage is unavailable or invalid; original data preserved', {
      status: 503, code: 'MESSAGE_TRIAGE_RULES_UNAVAILABLE'
    });
  }
  return value;
}

async function saveRules(data) {
  await atomicWrite(RULES_FILE, data, { mode: 0o600, dirMode: 0o700 });
}

/**
 * Get all triage rules for injection into the LLM prompt.
 */
export async function getTriageRules() {
  const { rules } = await loadRules();
  return rules;
}

/**
 * Record a user correction: when they take a different action than the AI recommended.
 * Deduplicates by pattern and account. The message subject is not stored: it is private mail content.
 */
export function recordCorrection({ from, triaged, corrected, source, accountId }) {
  return queueWrite(() => applyCorrection({ from, triaged, corrected, source, accountId }));
}

async function applyCorrection({ from, triaged, corrected, source, accountId }) {
  const data = await loadRules();
  // Build a pattern from the sender — strip email-specific parts for generalization
  const senderPattern = from || 'Unknown';
  // Check if we already have a rule for this sender+action+account combo
  const existing = data.rules.find(r =>
    r.senderPattern === senderPattern && r.correctedAction === corrected && r.source === source && r.accountId === accountId
  );
  if (existing) {
    existing.count = (existing.count || 1) + 1;
    existing.lastSeen = new Date().toISOString();
  } else {
    data.rules.push({
      senderPattern,
      ...(source ? { source } : {}),
      ...(accountId ? { accountId } : {}),
      originalAction: triaged,
      correctedAction: corrected,
      count: 1,
      createdAt: new Date().toISOString(),
      lastSeen: new Date().toISOString()
    });
  }
  await saveRules(data);
  console.log(`📧 Triage rule recorded: ${triaged} -> ${corrected}`);
}

/**
 * Remove the rules a deleted mail account recorded. A rule with no `accountId` predates per-account rules; it goes
 * once no account of its source is among `remainingTypes`, the types of the accounts that stay.
 */
export function purgeTriageRules(accountId, { remainingTypes } = {}) {
  if (typeof accountId !== 'string' || !accountId) return Promise.resolve({ deleted: 0 });
  // A rule older than `source` could be from either kind of mailbox.
  const isOrphan = (rule) => Array.isArray(remainingTypes) && !rule.accountId
    && !(rule.source ? [rule.source] : TRIAGE_RULE_SOURCES).some(source => remainingTypes.includes(source));
  return queueWrite(async () => {
    const data = await loadRules();
    const kept = data.rules.filter(rule => rule.accountId !== accountId && !isOrphan(rule));
    const deleted = data.rules.length - kept.length;
    if (deleted) {
      data.rules = kept;
      await saveRules(data);
    }
    return { deleted };
  });
}
