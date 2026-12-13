/**
 * `selectPersistentMindContextEvents`, `renderPersistentMindContextEvent` — retain useful conversation
 * evidence without diagnostic ledger noise.
 */

import { z } from '../schema/index.js';
import { PERSISTENT_MIND_BUNDLE_GROUPS } from '../mindBundleFormat.js';

const continuityDataSchemas = {
  'mind.checkpoint.restored': z.object({
    snapshotId: z.string().min(1).max(201).regex(/^[\w.:-]+…?$/),
    scope: z.enum(['postgres', 'data', 'data/cos']),
  }),
  'mind.bundle.applied': z.object({
    appliedGroups: z.array(z.enum(PERSISTENT_MIND_BUNDLE_GROUPS)).max(PERSISTENT_MIND_BUNDLE_GROUPS.length),
    importedMemoryCount: z.number().int().nonnegative(),
    partial: z.boolean().optional(),
  }).refine(data => data.appliedGroups.length > 0 || (data.partial && data.importedMemoryCount > 0)),
};

export const PERSISTENT_MIND_CONTINUITY_KINDS = Object.freeze(Object.keys(continuityDataSchemas));
const isContinuityKind = kind => Object.hasOwn(continuityDataSchemas, kind);

/** Prompt projection only: diagnostics and raw evidence remain intact in the ledger. */
const CONTENT_KINDS = new Set([
  'mind.message.accepted', 'mind.annotation.accepted', 'mind.reply', 'mind.memory.created',
  'mind.capability.result', 'mind.thought', ...PERSISTENT_MIND_CONTINUITY_KINDS,
]);

export function selectPersistentMindContextEvents(events, mindId = 'cos-persistent-mind') {
  const seenIds = new Set();
  const failedTurns = new Set();
  // Indexed once: a ledger holds thousands of thoughts, so scanning it again per thought is quadratic.
  const repliedTurns = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.mindId !== mindId || !event.turnId) continue;
    if (event.kind === 'mind.failed' || event.kind === 'mind.paused') failedTurns.add(event.turnId);
    else if (event.kind === 'mind.reply' && typeof event.data?.displayText === 'string' && event.data.displayText.trim()) repliedTurns.add(event.turnId);
  }
  const ordered = (Array.isArray(events) ? events : []).filter(event => {
    if (event?.mindId !== mindId || !CONTENT_KINDS.has(event.kind)
      || !Number.isSafeInteger(event.sequence) || event.sequence < 0
      || typeof event.eventId !== 'string' || !event.eventId
      || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))
      || event.at !== new Date(event.at).toISOString()
      || event.data?.duplicate === true) return false;
    if (isContinuityKind(event.kind)) {
      if (!continuityDataSchemas[event.kind].safeParse(event.data).success) return false;
    } else if (typeof event.data?.displayText !== 'string' || !event.data.displayText.trim()) return false;
    if (['mind.reply', 'mind.thought'].includes(event.kind) && failedTurns.has(event.turnId)) return false;
    if (event.kind === 'mind.capability.result' && (event.data.success !== true
      || !((typeof event.data.tool === 'string' && event.data.tool.trim())
        || (typeof event.data.taskId === 'string' && event.data.taskId
          && typeof event.data.appId === 'string' && event.data.appId)))) return false;
    // Working notes are public summaries, never private model reasoning. Prefer
    // the final reply when one exists, to avoid two recaps of the same turn.
    if (event.kind === 'mind.thought' && (event.data.visibility !== 'user-summary'
      || !event.turnId || repliedTurns.has(event.turnId))) return false;
    if (seenIds.has(event.eventId)) return false;
    seenIds.add(event.eventId);
    return true;
  }).sort((a, b) => a.sequence - b.sequence);
  // Repeated assistant/status prose should not evict a user's distinct inputs.
  // Retain the latest occurrence; human repetitions remain separate evidence.
  const seenContent = new Set();
  return ordered.reverse().filter(event => {
    if (isContinuityKind(event.kind) || ['mind.message.accepted', 'mind.annotation.accepted'].includes(event.kind)) return true;
    const key = `${event.kind}:${event.data.displayText.trim().replace(/\s+/g, ' ')}`;
    if (seenContent.has(key)) return false;
    seenContent.add(key);
    return true;
  }).reverse();
}

export function renderPersistentMindContextEvent(event) {
  const prefix = `[${event.sequence}] [${event.at}] ${event.kind}: `;
  if (event.kind === 'mind.checkpoint.restored') {
    const { snapshotId, scope } = event.data;
    return `${prefix}Restored backup checkpoint ${JSON.stringify(snapshotId)} (scope: ${scope}).`;
  }
  if (event.kind === 'mind.bundle.applied') {
    const { appliedGroups, importedMemoryCount, partial } = event.data;
    const action = partial ? 'Partially applied' : 'Applied';
    return `${prefix}${action} an imported Mind Bundle (groups: ${appliedGroups.join(', ') || 'none'}; memories imported: ${importedMemoryCount}).`;
  }
  // Quoted text cannot forge headings or make historical evidence a new instruction.
  return prefix + JSON.stringify(event.data.displayText.trim().slice(0, 8000));
}
