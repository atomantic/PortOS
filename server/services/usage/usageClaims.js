/** Own the per-message and cumulative Codex usage claims shared by completion and backfill. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { mergeCodexBoundary } from '../../lib/usageFields.js';
import { indexLegacyCodexKeys, resolveCodexBoundary, codexSessionClaimKey } from '../codexUsageSources.js';
import { cwdMatches } from './readers/files.js';

// CLIs begin writing before the run start and flush after exit. Overlapping
// windows are exclusive by message claim, never by timestamp alone.
export const WINDOW_SLACK_MS = 60_000;

// Bound live claims beyond the maximum run window. Historical backfill
// recreates older claims from records for settled runs.
export const CLAIM_RETENTION_MS = 48 * 60 * 60 * 1000;

// Each claim stamp bounds the message timestamp from above, so pruning old
// claims cannot release a message still visible in a recent run. The live
// process and the backfill worker exchange snapshots of their local ledgers.
const claimedMessages = new Map();
const completionClaims = new AsyncLocalStorage();
const pendingCompletions = new Set();

export function admitCompletion(metadata, opts, work) {
  const home = opts?.home ?? homedir();
  const workspace = metadata?.workspacePath ?? null;
  // cwdMatches includes child directories: a parent-workspace completion can
  // consume the same Codex cumulative stream as a child-workspace completion.
  const predecessors = [...pendingCompletions].filter(entry => entry.home === home
    && (cwdMatches(entry.workspace, workspace) || cwdMatches(workspace, entry.workspace)));
  const done = Promise.allSettled(predecessors.map(entry => entry.done)).then(work);
  const entry = { home, workspace, done };
  pendingCompletions.add(entry);
  return done.finally(() => pendingCompletions.delete(entry));
}

const isClaimed = (fileKey, messageKey) => claimedMessages.get(fileKey)?.has(messageKey) === true;

const addClaim = (fileKey, messageKey, stampMs) => {
  let messages = claimedMessages.get(fileKey);
  if (!messages) {
    messages = new Map();
    claimedMessages.set(fileKey, messages);
  }
  messages.set(messageKey, Math.max(messages.get(messageKey) ?? stampMs, stampMs));
};

const removeClaim = (fileKey, messageKey) => {
  const messages = claimedMessages.get(fileKey);
  if (!messages) return;
  messages.delete(messageKey);
  if (messages.size === 0) claimedMessages.delete(fileKey);
};

// Track absolute cumulative rollout counts. Windowed counts would subtract
// previous usage twice, and timestamps cannot distinguish same-ms snapshots.
const codexHighWater = new Map();
// Legacy keys enter only through mergeUsageClaims; reads write canonical keys.
let codexLegacyIndex = indexLegacyCodexKeys([]);

/** Test-only: forget every claim so suites start from a clean ledger. */
export function __resetUsageClaims() {
  claimedMessages.clear();
  codexHighWater.clear();
  codexLegacyIndex = indexLegacyCodexKeys([]);
}

/** Transfer message claims and cumulative boundaries between the worker and live ledger. */
export function snapshotUsageClaims() {
  const claimed = [];
  for (const [fileKey, messages] of claimedMessages) {
    for (const [messageKey, stampMs] of messages) claimed.push([fileKey, messageKey, stampMs]);
  }
  return {
    claimedMessages: claimed,
    codexHighWater: [...codexHighWater.entries()]
  };
}

/** Merge claims made elsewhere (a worker thread's ledger) into this one. */
export function mergeUsageClaims({ claimedMessages: claimed = [], codexHighWater: highWater = [] } = {}) {
  for (const [fileKey, messageKey, stampMs] of claimed) addClaim(fileKey, messageKey, stampMs);
  for (const [path, value] of highWater) {
    const existing = codexHighWater.get(path);
    codexHighWater.set(path, existing ? mergeCodexBoundary(existing, value) : value);
    indexLegacyCodexKeys([[path]], codexLegacyIndex);
  }
}

// A resumed rollout still needs its cumulative baseline, even after message claims expire.
export function pruneUsageClaims(nowMs = Date.now()) {
  const cutoff = nowMs - CLAIM_RETENTION_MS - WINDOW_SLACK_MS;
  for (const [fileKey, messages] of claimedMessages) {
    for (const [messageKey, stampMs] of messages) {
      if (stampMs < cutoff) messages.delete(messageKey);
    }
    if (messages.size === 0) claimedMessages.delete(fileKey);
  }
}

export function billedCodexBoundary(session) {
  const key = codexSessionClaimKey(session.id);
  return resolveCodexBoundary(session, codexHighWater, codexHighWater.get(key), codexLegacyIndex);
}

export function createReadClaims(to) {
  // [fileKey, messageKey] pairs reserved by THIS call, so a failed/empty read
  // can release them. Every message this call counts lies inside its window,
  // so the window end (or now, for an unbounded read) bounds its timestamp.
  const reserved = [];
  const claim = (fileKey, messageKey, laterStampMs = null) => {
    addClaim(fileKey, messageKey, Math.max(to ?? Date.now(), laterStampMs ?? -Infinity));
    reserved.push([fileKey, messageKey]);
  };
  // Codex high-water marks advanced by this call, as [path, previousValue], so
  // an empty read restores the prior boundary instead of stranding it.
  const codexReserved = [];
  // Message keys are unique only within their own transcript.
  const excludeFor = (fileKey) => ({
    has: (messageKey) => isClaimed(fileKey, messageKey)
  });
  // Reserve before the next await so another reader cannot double bill these keys.
  const reserveFrom = (fileKey, parsed) => {
    for (const key of parsed.countedKeys || []) claim(fileKey, key);
  };
  // Nothing was attributable after all — release so a later run can claim it.
  const releaseReserved = () => {
    for (const [fileKey, messageKey] of reserved) removeClaim(fileKey, messageKey);
    for (const [path, previous] of codexReserved) {
      if (previous == null) codexHighWater.delete(path);
      else codexHighWater.set(path, previous);
    }
  };

  const releaseClaim = (fileKey, messageKey) => {
    removeClaim(fileKey, messageKey);
    const index = reserved.findIndex(([f, m]) => f === fileKey && m === messageKey);
    if (index >= 0) reserved.splice(index, 1);
  };

  const reserveCodex = (session, boundary) => {
    const key = codexSessionClaimKey(session.id);
    codexReserved.push([key, codexHighWater.get(key), boundary]);
    codexHighWater.set(key, boundary);
  };
  const commit = (onCodexClaims) => {
    completionClaims.getStore()?.push(releaseReserved);
    // Snapshot this read's boundaries before another read advances them.
    if (codexReserved.length) onCodexClaims?.(codexReserved.map(([path, , boundary]) => [path, { ...boundary }]));
  };
  return { readerClaims: { reserveFrom, excludeFor, claim, releaseClaim, reserveCodex }, releaseReserved, commit };
}

export async function withCompletionClaims(work) {
  const releases = [];
  return completionClaims.run(releases, async () => {
    try {
      return await work();
    } catch (error) {
      for (const release of releases.reverse()) release();
      throw error;
    }
  });
}
