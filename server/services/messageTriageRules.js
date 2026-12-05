import { join } from 'path';
import { z } from '../lib/schema/index.js';
import { ServerError } from '../lib/errorHandler.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { atomicWrite, ensureDir, PATHS, readJSONFileStrict } from '../lib/fileUtils.js';

const RULES_FILE = join(PATHS.messages, 'triage-rules.json');
const MISSING_STORE = Symbol('missing triage rules');
const rulesStoreSchema = z.object({
  rules: z.array(z.object({
    senderPattern: z.string(),
    source: z.enum(['outlook', 'teams']).optional(),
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
 * Deduplicates by pattern — if the same sender/pattern already has a rule, update it.
 */
export function recordCorrection({ from, subject, triaged, corrected, source }) {
  return queueWrite(() => applyCorrection({ from, subject, triaged, corrected, source }));
}

async function applyCorrection({ from, subject, triaged, corrected, source }) {
  const data = await loadRules();
  // Build a pattern from the sender — strip email-specific parts for generalization
  const senderPattern = from || 'Unknown';
  // Check if we already have a rule for this sender+action combo
  const existing = data.rules.find(r =>
    r.senderPattern === senderPattern && r.correctedAction === corrected && r.source === source
  );
  if (existing) {
    existing.count = (existing.count || 1) + 1;
    existing.lastSeen = new Date().toISOString();
    existing.exampleSubject = subject;
  } else {
    data.rules.push({
      senderPattern,
      ...(source ? { source } : {}),
      exampleSubject: subject || '',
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
