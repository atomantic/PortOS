/** Fold per-family transcript reads into one measured result and roll back unbillable reads. */

import { homedir } from 'node:os';
import { totalTranscriptTokens } from '../../lib/provider/transcriptUsage/core.js';
import { createReadClaims, WINDOW_SLACK_MS } from './usageClaims.js';
import { addBuckets } from './usageBuckets.js';
import { readClaudeSessions } from './readers/claude.js';
import { readCodexSessions } from './readers/codex.js';
import { readGrokSessions } from './readers/grok.js';
import { readAgySessions } from './readers/agy.js';
import { readKimiSessions } from './readers/kimi.js';

// A null prototype keeps every unknown family (including Object property names)
// on the historical Codex fallback.
const FAMILY_READERS = Object.assign(Object.create(null), {
  claude: readClaudeSessions,
  grok: readGrokSessions,
  agy: readAgySessions,
  kimi: readKimiSessions,
  codex: readCodexSessions
});

/**
 * Sum every transcript that overlaps a run's window in its working directory.
 * Returns null when no transcript could be attributed (so the caller keeps its
 * estimate rather than recording a measured zero).
 *
 * @param {object} run
 * @param {string} run.workspacePath cwd the run executed in
 * @param {string|null} run.startTime ISO
 * @param {string|null} run.endTime ISO
 * @param {'claude'|'codex'|'grok'|'agy'|'kimi'} run.family
 * @param {string} [run.home] override for tests
 * @param {string|null} [run.seenUntil] ISO; caps the window end at the moment a
 *   transcript could last have been read, for replaying a read made back then
 * @returns {Promise<null|{ source: 'measured'|'estimate'|'mixed', family: string,
 *   sessions: number, model: string|null, messages: number, tokensIn: number,
 *   tokensOut: number, cacheReadTokens: number, cacheWriteTokens: number,
 *   byModel: object, estimated?: object }>} The source reflects all folded
 *   sessions, including estimates when the transcript lacks measured counts.
 *   `estimated` (also per model) is the part those estimates make up.
 */
export async function readMeasuredUsage({ workspacePath, startTime, endTime, family, home = homedir(), seenUntil = null, onCodexClaims = null } = {}) {
  if (!workspacePath || !family) return null;

  const startMs = Date.parse(startTime || '');
  const endMs = Date.parse(endTime || '');
  const seenMs = Date.parse(seenUntil || '');
  const from = Number.isNaN(startMs) ? null : startMs - WINDOW_SLACK_MS;
  const slackTo = Number.isNaN(endMs) ? null : endMs + WINDOW_SLACK_MS;
  const to = slackTo != null && Number.isFinite(seenMs) ? Math.min(slackTo, seenMs) : slackTo;

  const totals = {
    source: 'measured',
    family,
    sessions: 0,
    model: null,
    ...addBuckets({}, {})
  };
  const modelCounts = new Map();
  // Per-model token buckets across every folded session, so a run that switched
  // models is priced at each model's own rate rather than billing the whole
  // aggregate at the majority model.
  const byModel = new Map();

  // One window can include both completed measured turns and estimated turns.
  const sourcesSeen = new Set();

  const fold = (parsed, source = 'measured') => {
    if (!parsed || totalTranscriptTokens(parsed) === 0) return;
    sourcesSeen.add(source);
    totals.sessions += 1;
    addBuckets(totals, parsed);
    // Kept beside the totals so a `mixed` result still says which part is estimated.
    if (source === 'estimate') addBuckets(totals.estimated ??= {}, parsed);
    if (parsed.longTurns?.length) {
      totals.longTurns ??= [];
      totals.longTurns.push(...parsed.longTurns);
    }
    if (parsed.fastTurns?.length) {
      totals.fastTurns ??= [];
      totals.fastTurns.push(...parsed.fastTurns);
    }
    if (parsed.codexSpeedRepairIds?.length) {
      totals.speedRepairIds ??= [];
      totals.speedRepairIds.push(...parsed.codexSpeedRepairIds);
    }
    for (const model of parsed.models?.length ? parsed.models : [parsed.model]) {
      if (model) modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    }
    for (const [model, bucket] of Object.entries(parsed.byModel || {})) {
      if (!byModel.has(model)) {
        byModel.set(model, {});
      }
      addBuckets(byModel.get(model), bucket);
      if (source === 'estimate') addBuckets(byModel.get(model).estimated ??= {}, bucket);
    }
  };

  const claims = createReadClaims(to);
  const scan = { home, workspacePath, from, to, fold, ...claims.readerClaims };
  try {
    await (FAMILY_READERS[family] ?? FAMILY_READERS.codex)(scan);
  } catch (error) {
    claims.releaseReserved();
    throw error;
  }

  if (totals.sessions === 0) {
    claims.releaseReserved();
    return null;
  }
  claims.commit(onCodexClaims);

  totals.model = [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  totals.byModel = Object.fromEntries(byModel);
  totals.source = sourcesSeen.size === 1 ? [...sourcesSeen][0] : 'mixed';
  return totals;
}
