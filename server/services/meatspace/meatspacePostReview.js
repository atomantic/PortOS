/**
 * MeatSpace POST — Skill re-verification scheduler (issue #2096)
 *
 * POST can detect when you've MASTERED a skill (a multiplication rung below your
 * current level, a cognitive rung you've passed, a mastered memory chunk) but
 * never checked whether you STILL know it. This service adds a lightweight,
 * SM-2-style review scheduler for those mastered-but-inactive skills:
 *
 *   - When a skill first becomes mastered it's tracked with `masteredAt` and a
 *     first review due 7 days out.
 *   - Left un-practiced, it goes "due for review" on an expanding interval
 *     (7 → 30 → 90 days). Three consecutive passes make mastery permanent and
 *     end the schedule. A failure resets that verification count, flips to
 *     "needs refresh", and schedules a sooner re-review — but NEVER demotes the
 *     underlying `floorLevel` (the anti-frustration guard lives elsewhere).
 *   - Actively practicing a mastered skill before its review is due updates
 *     `lastPracticedAt` without postponing `nextReviewAt`. Once the review is
 *     due (or `needs-refresh` is due), a gated normal drill settles the review
 *     through the same pass/fail state machine without serving a duplicate rep.
 *
 * Storage: `data/meatspace/post-review-schedule.json` — a small sibling of the
 * other `data/meatspace/post-*.json` files. Meatspace is `file-primary` per
 * docs/STORAGE.md (an iCloud/file-sync store family), so a JSON sibling is the
 * classification-correct home; the schedule is created lazily on first mastery,
 * so a fresh install (or legacy data with no schedule) simply has nothing due.
 *
 * This module is a pure store + scheduler: it does NOT read session history or
 * compute mastery itself (that lives in meatspacePost.js / meatspacePostMemory.js
 * which already import both). Callers hand it skill descriptors; it owns the
 * review-schedule state machine and one load-modify-save per session.
 */

import { join } from 'node:path';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { atomicWrite, PATHS, ensureDir, readJSONFile } from '../../lib/fileUtils.js';
import { unreadableStoreError } from '../../lib/jsonIo.js';
import { isPlainObject } from '../../lib/objects.js';
import { isSkillReviewEnabled } from '../../lib/post/postTopics.js';

const MEATSPACE_DIR = PATHS.meatspace;
const REVIEW_SCHEDULE_FILE = join(MEATSPACE_DIR, 'post-review-schedule.json');

// Expanding review intervals (days) after mastery — SM-2-flavored per skill.
export const REVIEW_INTERVALS_DAYS = [7, 30, 90];
export const PERMANENT_MASTERY_PASSES = 3;
// A failed review schedules a much sooner re-review (and flips to needs-refresh).
export const REFRESH_INTERVAL_DAYS = 3;
// Retention % window (reviews passed / taken) reported in the progress dashboard.
export const RETENTION_WINDOW_DAYS = 90;
// Cap the per-skill review history so the file can't grow without bound.
export const MAX_REVIEW_HISTORY = 25;
const DAY_MS = 24 * 60 * 60 * 1000;

function addDays(nowMs, days) {
  return new Date(nowMs + days * DAY_MS).toISOString();
}

// The timing a review schedule runs on. Mastered skills use this one; Learn cards
// pass their own, because new material needs its first reviews days apart.
const SKILL_REVIEW_PLAN = Object.freeze({
  intervalsDays: REVIEW_INTERVALS_DAYS,
  refreshDays: REFRESH_INTERVAL_DAYS,
  permanentPasses: PERMANENT_MASTERY_PASSES,
});

function clampStage(stage, intervalsDays = REVIEW_INTERVALS_DAYS) {
  return Math.max(0, Math.min(intervalsDays.length - 1, stage));
}

function intervalForStage(stage, intervalsDays = REVIEW_INTERVALS_DAYS) {
  return intervalsDays[clampStage(stage, intervalsDays)];
}

function stageForIntervalDays(intervalDays, intervalsDays = REVIEW_INTERVALS_DAYS) {
  if (typeof intervalDays !== 'number' || !Number.isFinite(intervalDays)) return null;
  if (intervalDays < intervalsDays[0] - 0.5) return null;
  for (let i = intervalsDays.length - 1; i >= 0; i -= 1) {
    if (intervalDays >= intervalsDays[i] - 0.5) return i;
  }
  return null;
}

// =============================================================================
// STORE
// =============================================================================

const queueReviewScheduleWrite = createFileWriteQueue();

async function loadReviewSchedule() {
  const data = await readJSONFile(REVIEW_SCHEDULE_FILE, { skills: {} }, { allowArray: false, strict: true });
  if (!isPlainObject(data) || !isPlainObject(data.skills)) {
    throw unreadableStoreError(REVIEW_SCHEDULE_FILE);
  }
  return { skills: data.skills };
}

async function saveReviewSchedule(schedule) {
  await ensureDir(MEATSPACE_DIR, { mode: 0o700 });
  await atomicWrite(REVIEW_SCHEDULE_FILE, { skills: schedule.skills || {} }, { mode: 0o600, dirMode: 0o700 });
}

// =============================================================================
// PURE STATE-MACHINE HELPERS (exported for unit tests)
// =============================================================================

/** Fresh entry for a newly-mastered skill — first review one interval out. */
export function defaultReviewEntry(skill, now = new Date()) {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  return {
    skillId: skill.skillId,
    kind: skill.kind,               // 'multiplication' | 'powers' | 'cognitive' | 'memory'
    label: skill.label,
    drillType: skill.drillType,     // drill type to regenerate a review rep
    level: skill.level ?? null,     // rung index (multiplication/powers/cognitive)
    factors: skill.factors ?? null, // multiplication factor plan
    config: skill.config ?? null,   // cognitive rung knobs for regeneration
    memoryItemId: skill.memoryItemId ?? null,
    chunkId: skill.chunkId ?? null,
    masteredAt: nowIso,
    lastPracticedAt: nowIso,
    lastReviewedAt: null,
    reviewStage: 0,
    nextReviewAt: addDays(nowMs, REVIEW_INTERVALS_DAYS[0]),
    status: 'fresh',                // 'fresh' | 'needs-refresh' | 'permanent'
    reviewsPassed: 0,
    reviewsTaken: 0,
    verificationPasses: 0,
    reviewHistory: [],              // [{ date, passed }]
  };
}

/** True when a tracked skill's review is due (`nextReviewAt <= now`). */
export function isReviewDue(entry, now = new Date()) {
  if (entry?.status === 'permanent') return false;
  const t = Date.parse(entry?.nextReviewAt ?? '');
  if (Number.isNaN(t)) return true;
  return t <= now.getTime();
}

/**
 * Retention state for reporting: `fresh` (mastered, not yet due), `due` (review
 * overdue), `needs-refresh` (last review failed), or `permanent` (three passes).
 */
export function reviewState(entry, now = new Date()) {
  if (entry?.status === 'permanent') return 'permanent';
  if (entry?.status === 'needs-refresh') return 'needs-refresh';
  return isReviewDue(entry, now) ? 'due' : 'fresh';
}

/**
 * Classify a skill's reviewHistory into in-window scheduled stage buckets
 * (7/30/90d), 3-day refresh retries, and ambiguous unattributed legacy entries.
 */
function classifyReviewHistory(entry, now = new Date(), windowDays = RETENTION_WINDOW_DAYS) {
  const nowMs = now.getTime();
  const cutoff = nowMs - windowDays * DAY_MS;
  const stages = REVIEW_INTERVALS_DAYS.map(() => ({ reviewsTaken: 0, reviewsPassed: 0 }));
  const refresh = { reviewsTaken: 0, reviewsPassed: 0 };
  const unattributed = { reviewsTaken: 0, reviewsPassed: 0 };
  const history = Array.isArray(entry?.reviewHistory) ? entry.reviewHistory : [];
  const truncatedHistory = Number.isInteger(entry?.reviewsTaken) && entry.reviewsTaken > history.length;
  let simStage = truncatedHistory ? null : 0;
  let simNeedsRefresh = truncatedHistory ? null : false;
  let simPostRefresh = false;
  let prevReviewMs = null;

  for (const h of history) {
    const t = Date.parse(h?.date ?? '');
    if (!Number.isNaN(t) && t > nowMs) continue;
    const hasInterval = typeof h?.intervalDays === 'number' && Number.isFinite(h.intervalDays);
    const isExplicitRefresh = h?.refresh === true || (hasInterval && h.intervalDays < REVIEW_INTERVALS_DAYS[0] - 0.5);
    let reviewStageIdx = null;
    let isRefreshAttempt = false;
    if (isExplicitRefresh) {
      isRefreshAttempt = true;
      simStage = h?.passed ? null : 0;
      simNeedsRefresh = !h?.passed;
      simPostRefresh = Boolean(h?.passed);
    } else if (Number.isInteger(h?.stage) && h.stage >= 0) {
      reviewStageIdx = clampStage(h.stage);
      simStage = h?.passed ? clampStage(reviewStageIdx + 1) : 0;
      simNeedsRefresh = !h?.passed;
      simPostRefresh = false;
    } else if (hasInterval) {
      reviewStageIdx = stageForIntervalDays(h.intervalDays);
      simStage = reviewStageIdx !== null
        ? (h?.passed ? clampStage(reviewStageIdx + 1) : 0)
        : (h?.passed ? null : 0);
      simNeedsRefresh = !h?.passed;
      simPostRefresh = false;
    } else if (simNeedsRefresh === true) {
      // Legacy recovery attempt following a prior failure — classify as refresh retry.
      isRefreshAttempt = true;
      simStage = h?.passed ? null : 0;
      simNeedsRefresh = !h?.passed;
      simPostRefresh = Boolean(h?.passed);
    } else if (simPostRefresh) {
      // Metadata-less entry after a passed refresh retry: pre-upgrade histories
      // scheduled stage 1 (30d) while post-upgrade histories schedule stage 0 (7d).
      // Use elapsed-day evidence when unambiguous; classify genuinely ambiguous entries as unattributed.
      const elapsedDays = prevReviewMs !== null && !Number.isNaN(t) ? (t - prevReviewMs) / DAY_MS : null;
      if (elapsedDays !== null && elapsedDays >= REVIEW_INTERVALS_DAYS[1] - 0.5) {
        reviewStageIdx = clampStage(1);
      } else if (elapsedDays !== null && elapsedDays >= REVIEW_INTERVALS_DAYS[0] - 0.5) {
        reviewStageIdx = 0;
      } else {
        reviewStageIdx = null;
      }
      simStage = reviewStageIdx !== null
        ? (h?.passed ? clampStage(reviewStageIdx + 1) : 0)
        : (h?.passed ? null : 0);
      simNeedsRefresh = !h?.passed;
      simPostRefresh = false;
    } else if (simNeedsRefresh === false && simStage !== null) {
      reviewStageIdx = simStage;
      simStage = h?.passed ? clampStage(reviewStageIdx + 1) : 0;
      simNeedsRefresh = !h?.passed;
      simPostRefresh = false;
    } else {
      // Ambiguous legacy record (e.g. truncated history before any failure or explicit metadata).
      reviewStageIdx = null;
      simPostRefresh = false;
      if (!h?.passed) {
        simStage = 0;
        simNeedsRefresh = true;
      }
    }
    prevReviewMs = Number.isNaN(t) ? null : t;
    if (Number.isNaN(t) || t < cutoff) continue;
    if (reviewStageIdx !== null) {
      stages[reviewStageIdx].reviewsTaken += 1;
      if (h.passed) stages[reviewStageIdx].reviewsPassed += 1;
    } else if (isRefreshAttempt) {
      refresh.reviewsTaken += 1;
      if (h.passed) refresh.reviewsPassed += 1;
    } else {
      unattributed.reviewsTaken += 1;
      if (h.passed) unattributed.reviewsPassed += 1;
    }
  }

  let scheduledTaken = 0;
  let scheduledPassed = 0;
  for (const s of stages) {
    scheduledTaken += s.reviewsTaken;
    scheduledPassed += s.reviewsPassed;
  }
  return {
    stages,
    scheduled: {
      reviewsTaken: scheduledTaken,
      reviewsPassed: scheduledPassed,
      retentionPct: scheduledTaken ? Math.round((scheduledPassed / scheduledTaken) * 100) : null,
    },
    refresh: {
      reviewsTaken: refresh.reviewsTaken,
      reviewsPassed: refresh.reviewsPassed,
      retentionPct: refresh.reviewsTaken ? Math.round((refresh.reviewsPassed / refresh.reviewsTaken) * 100) : null,
    },
    unattributed,
  };
}

/**
 * 90-day retention: reviews passed / reviews taken within the window. Returns
 * `null` when no reviews have been taken in the window (nothing to report yet).
 * Pass `{ scheduledOnly: true }` to restrict to scheduled 7/30/90d stage checks.
 */
export function retentionForEntry(entry, now = new Date(), windowDays = RETENTION_WINDOW_DAYS, { scheduledOnly = false } = {}) {
  if (scheduledOnly) {
    return classifyReviewHistory(entry, now, windowDays).scheduled;
  }
  const nowMs = now.getTime();
  const cutoff = nowMs - windowDays * DAY_MS;
  const history = Array.isArray(entry?.reviewHistory) ? entry.reviewHistory : [];
  let taken = 0;
  let passed = 0;
  for (const h of history) {
    const t = Date.parse(h?.date ?? '');
    if (Number.isNaN(t) || t < cutoff || t > nowMs) continue;
    taken += 1;
    if (h.passed) passed += 1;
  }
  return { reviewsTaken: taken, reviewsPassed: passed, retentionPct: taken ? Math.round((passed / taken) * 100) : null };
}

/**
 * Apply a passed/failed review to an entry (pure — returns a new entry).
 * `reviewStage: -1` marks an entry with no pass yet, so its first pass earns the
 * plan's first interval instead of skipping it.
 */
export function applyReviewResult(entry, passed, now = new Date(), plan = SKILL_REVIEW_PLAN) {
  if (entry?.status === 'permanent') return entry;
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const priorStage = Number.isInteger(entry.reviewStage) ? entry.reviewStage : 0;
  const isRefresh = entry.status === 'needs-refresh';
  // A Learn retry already covers its full first interval and earns verification credit.
  const shortRefresh = isRefresh && plan.refreshDays < plan.intervalsDays[0];
  const historyEntry = {
    date: nowIso,
    passed: !!passed,
    ...(isRefresh
      ? {
        refresh: true,
        intervalDays: plan.refreshDays,
      }
      : priorStage >= 0
        ? {
          stage: clampStage(priorStage, plan.intervalsDays),
          intervalDays: intervalForStage(priorStage, plan.intervalsDays),
        }
        : {}),
  };
  const history = [...(Array.isArray(entry.reviewHistory) ? entry.reviewHistory : []), historyEntry]
    .slice(-MAX_REVIEW_HISTORY);
  const next = {
    ...entry,
    lastReviewedAt: nowIso,
    lastPracticedAt: nowIso,
    reviewsTaken: (entry.reviewsTaken || 0) + 1,
    reviewsPassed: (entry.reviewsPassed || 0) + (passed ? 1 : 0),
    verificationPasses: passed && !shortRefresh ? (entry.verificationPasses || 0) + 1 : 0,
    reviewHistory: history,
  };
  if (passed) {
    if (shortRefresh) {
      // Passing a short refresh retry restores fresh status and returns the
      // skill to stage 0 (7-day verification) without counting as a full-horizon pass.
      next.reviewStage = 0;
      next.status = 'fresh';
      next.nextReviewAt = addDays(nowMs, intervalForStage(0, plan.intervalsDays));
      return next;
    }
    // Three passed maintenance reps are enough evidence: mastery becomes
    // permanent and the skill leaves the review queue entirely.
    if (next.verificationPasses >= plan.permanentPasses) {
      next.reviewStage = plan.intervalsDays.length - 1;
      next.status = 'permanent';
      next.nextReviewAt = null;
      next.permanentAt = nowIso;
      return next;
    }
    // Until then, push the next verification further out.
    next.reviewStage = Math.min(plan.intervalsDays.length - 1, (entry.reviewStage || 0) + 1);
    next.status = 'fresh';
    next.nextReviewAt = addDays(nowMs, intervalForStage(next.reviewStage, plan.intervalsDays));
  } else {
    // Failed — flip to needs-refresh and re-review much sooner. NEVER touches
    // floorLevel: the anti-frustration ladder guard is intentionally untouched.
    next.reviewStage = 0;
    next.status = 'needs-refresh';
    next.nextReviewAt = addDays(nowMs, plan.refreshDays);
  }
  return next;
}

/**
 * Apply a normal (non-review) practice drill to a tracked skill entry:
 *   - Permanent skills remain immutable.
 *   - Before `nextReviewAt`, updates `lastPracticedAt` without changing
 *     `nextReviewAt`, `reviewStage`, `verificationPasses`, or `status`.
 *   - On or after `nextReviewAt` (including due `needs-refresh` retries), when
 *     a gated boolean `passed` outcome is supplied, settles the due review
 *     through `applyReviewResult` (advancing toward permanent mastery on pass,
 *     or flagging `needs-refresh` with a 3-day retry on fail).
 */
export function applyPractice(entry, now = new Date(), { passed = null } = {}) {
  if (entry?.status === 'permanent') return entry;
  if (isReviewDue(entry, now) && typeof passed === 'boolean') {
    return applyReviewResult(entry, passed, now);
  }
  return {
    ...entry,
    lastPracticedAt: now.toISOString(),
  };
}

// =============================================================================
// SESSION SYNC — one load-modify-save
// =============================================================================

/**
 * Reconcile the review schedule against a just-completed session:
 *   1. Upsert every currently-mastered skill (new ones get `masteredAt=now` +
 *      a first review 7d out). Existing entries refresh their label/drill
 *      metadata but keep their review schedule.
 *   2. Record formal review results for review reps in this session
 *      (`reviewResults`) — pass pushes the interval out, fail → needs-refresh.
 *   3. Apply gated normal practice (`practiceResults`, plus fallback
 *      `practicedSkillIds`) for tracked skills not already formally reviewed:
 *      updates `lastPracticedAt` before due, and settles overdue reviews via
 *      `applyReviewResult` once due.
 *
 * @param {object} args
 * @param {Array} args.masteredSkills - current mastered-skill descriptors
 * @param {string[]} [args.practicedSkillIds] - skill ids exercised this session
 * @param {Array<{skillId:string,passed:boolean}>} [args.practiceResults] - gated non-review drill outcomes
 * @param {Array<{skillId:string,passed:boolean}>} [args.reviewResults] - formal review-rep outcomes
 * @param {Date} [args.now]
 * @returns {Promise<{added:number, reviewed:number, refreshed:number}>}
 */
export async function applySessionToReviewSchedule({
  masteredSkills = [],
  practicedSkillIds = [],
  practiceResults = [],
  reviewResults = [],
  now = new Date(),
} = {}) {
  return queueReviewScheduleWrite(() => updateReviewSchedule(masteredSkills, practicedSkillIds, practiceResults, reviewResults, now));
}

async function updateReviewSchedule(masteredSkills, practicedSkillIds, practiceResults, reviewResults, now) {
  const schedule = await loadReviewSchedule();
  const skills = schedule.skills;
  let added = 0;
  let reviewed = 0;
  let refreshed = 0;

  // 1. Upsert mastered skills.
  for (const skill of masteredSkills) {
    if (!skill?.skillId) continue;
    const existing = skills[skill.skillId];
    if (!existing) {
      skills[skill.skillId] = defaultReviewEntry(skill, now);
      added += 1;
    } else {
      // Refresh mutable descriptor metadata (label/drill config can evolve) but
      // preserve the earned review schedule.
      existing.label = skill.label ?? existing.label;
      existing.drillType = skill.drillType ?? existing.drillType;
      existing.level = skill.level ?? existing.level;
      existing.factors = skill.factors ?? existing.factors;
      existing.config = skill.config ?? existing.config;
      existing.memoryItemId = skill.memoryItemId ?? existing.memoryItemId;
      existing.chunkId = skill.chunkId ?? existing.chunkId;
    }
  }

  // 2. Record formal review results.
  const reviewedIds = new Set();
  for (const r of reviewResults) {
    if (!r?.skillId || !skills[r.skillId]) continue;
    skills[r.skillId] = applyReviewResult(skills[r.skillId], !!r.passed, now);
    reviewedIds.add(r.skillId);
    reviewed += 1;
  }

  // 3. Apply gated normal practice to tracked skills not already formally reviewed.
  const practiceOutcomes = new Map();
  for (const p of practiceResults) {
    if (!p?.skillId || practiceOutcomes.has(p.skillId)) continue;
    practiceOutcomes.set(p.skillId, Boolean(p.passed));
  }
  for (const id of practicedSkillIds) {
    if (!id || practiceOutcomes.has(id)) continue;
    practiceOutcomes.set(id, null);
  }

  for (const [id, passed] of practiceOutcomes) {
    if (reviewedIds.has(id)) continue; // a formal review rep already updated it
    const entry = skills[id];
    if (!entry || entry.status === 'permanent') continue;
    const due = isReviewDue(entry, now);
    skills[id] = applyPractice(entry, now, { passed });
    if (due && typeof passed === 'boolean') {
      reviewed += 1;
    } else {
      refreshed += 1;
    }
  }

  await saveReviewSchedule(schedule);
  if (added || reviewed) {
    console.log(`🔁 POST review schedule: +${added} mastered, ${reviewed} reviewed, ${refreshed} refreshed`);
  }
  return { added, reviewed, refreshed };
}

/**
 * Remove legacy `kind === 'memory'` review-schedule entries for a deleted
 * custom memory item so its title/label does not persist in post-review-schedule.json.
 */
export async function removeMemoryReviewEntries(memoryItemId) {
  if (!memoryItemId) return { removed: 0 };
  return queueReviewScheduleWrite(async () => {
    const schedule = await loadReviewSchedule();
    const skills = schedule.skills;
    let removed = 0;
    for (const [skillId, entry] of Object.entries(skills)) {
      if (entry?.kind === 'memory' && entry?.memoryItemId === memoryItemId) {
        delete skills[skillId];
        removed += 1;
      }
    }
    if (removed > 0) {
      await saveReviewSchedule(schedule);
      console.log(`🔁 POST review schedule: removed ${removed} legacy memory ${removed === 1 ? 'entry' : 'entries'} for ${memoryItemId}`);
    }
    return { removed };
  });
}

// =============================================================================
// READ API
// =============================================================================

/** All tracked review entries (array). */
export async function getReviewSchedule() {
  const { skills } = await loadReviewSchedule();
  return Object.values(skills);
}

/**
 * Mastered skills whose maintenance review is currently due (or needs-refresh),
 * most-overdue first, capped at `limit`. These become the labeled "maintenance
 * reps" the launcher mixes into a Quick session.
 */
export async function getDueReviews(now = new Date(), limit = 2) {
  const entries = await getReviewSchedule();
  // Gate on `nextReviewAt`, NOT on `reviewState !== 'fresh'`: a failed review is
  // rescheduled a few days out (needs-refresh), and serving it again immediately
  // would ignore that refresh delay and re-surface the same rep every session.
  // isReviewDue covers both a fresh skill past its interval and a needs-refresh
  // skill past its (shorter) refresh interval.
  return entries
    .filter(e => e.kind !== 'memory' && isReviewDue(e, now))
    .sort((a, b) => Date.parse(a.nextReviewAt || 0) - Date.parse(b.nextReviewAt || 0))
    .slice(0, Math.max(0, limit));
}

function isAfterMs(value, nowMs) {
  const ms = Date.parse(value ?? '');
  return !Number.isNaN(ms) && ms > nowMs;
}

function hasFutureReviewActivity(entry, history, nowMs) {
  if (isAfterMs(entry?.lastReviewedAt, nowMs) || isAfterMs(entry?.permanentAt, nowMs)) {
    return true;
  }
  return history.some((h) => isAfterMs(h?.date, nowMs));
}

function isHistoryTruncated(entry, history) {
  if (Number.isInteger(entry?.reviewsTaken)) {
    return entry.reviewsTaken > history.length;
  }
  return history.length >= MAX_REVIEW_HISTORY;
}

/**
 * Reconstruct a skill entry's review state as of `nowMs` when later reviews
 * exist. Entries with no future activity are returned as-is so live snapshots
 * remain exact even after reviewHistory reaches MAX_REVIEW_HISTORY. When future
 * activity exists and reviewHistory is truncated or incomplete, returns
 * `reconstructable: false` instead of inventing a day-zero baseline.
 */
function entryAsOf(entry, nowMs) {
  const history = Array.isArray(entry?.reviewHistory) ? entry.reviewHistory : [];
  if (!hasFutureReviewActivity(entry, history, nowMs)) {
    return { entry, reconstructable: true };
  }
  if (isHistoryTruncated(entry, history)) {
    return { entry: null, reconstructable: false, reason: 'truncated-review-history' };
  }
  if (history.length === 0 || history.some((h) => Number.isNaN(Date.parse(h?.date ?? '')))) {
    return { entry: null, reconstructable: false, reason: 'incomplete-review-history' };
  }

  const masteredMs = Date.parse(entry?.masteredAt ?? '');
  const causalHistory = history.filter((h) => Date.parse(h.date) <= nowMs);
  if (causalHistory.length === 0 && Number.isNaN(masteredMs)) {
    return { entry: null, reconstructable: false, reason: 'incomplete-review-history' };
  }

  let replayed = {
    ...entry,
    lastReviewedAt: null,
    reviewStage: 0,
    nextReviewAt: Number.isNaN(masteredMs) ? entry.nextReviewAt : addDays(masteredMs, REVIEW_INTERVALS_DAYS[0]),
    status: 'fresh',
    reviewsPassed: 0,
    reviewsTaken: 0,
    verificationPasses: 0,
    permanentAt: undefined,
    reviewHistory: [],
  };
  for (const h of causalHistory) {
    replayed = applyReviewResult(replayed, !!h.passed, new Date(Date.parse(h.date)), SKILL_REVIEW_PLAN);
  }
  return { entry: replayed, reconstructable: true };
}

/**
 * Per-skill retention states + an overall 90-day retention % for the progress
 * dashboard mastery block (issue #2091 + #2096).
 */
export async function getRetentionReport(now = new Date(), { postConfig } = {}) {
  const nowMs = now.getTime();
  // Memory retention moved to each memory item's mastery record; ignore legacy
  // per-chunk entries so one fact never receives two competing schedules.
  // Exclude skills mastered after `now` so backdated snapshots stay causal.
  const storedEntries = (await getReviewSchedule()).filter((e) => {
    if (e.kind === 'memory') return false;
    const masteredMs = Date.parse(e?.masteredAt ?? '');
    return Number.isNaN(masteredMs) || masteredMs <= nowMs;
  });
  const hasReadablePostConfig = isPlainObject(postConfig) && postConfig.status !== 'unavailable';
  const entries = hasReadablePostConfig
    ? storedEntries.filter((e) => isSkillReviewEnabled(postConfig, e))
    : storedEntries;
  let totalTaken = 0;
  let totalPassed = 0;
  let refreshTaken = 0;
  let refreshPassed = 0;
  let unattributedTaken = 0;
  let unattributedPassed = 0;
  let dueCount = 0;
  let unreconstructableCount = 0;
  let unreconstructableReason = null;
  const states = { fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 };
  const stageBuckets = REVIEW_INTERVALS_DAYS.map((intervalDays, stage) => ({
    stage,
    intervalDays,
    tracked: 0,
    due: 0,
    reviewsTaken: 0,
    reviewsPassed: 0,
  }));
  const skills = entries.map(e => {
    const reconstructed = entryAsOf(e, nowMs);
    const classified = classifyReviewHistory(e, now, RETENTION_WINDOW_DAYS);
    totalTaken += classified.scheduled.reviewsTaken;
    totalPassed += classified.scheduled.reviewsPassed;
    refreshTaken += classified.refresh.reviewsTaken;
    refreshPassed += classified.refresh.reviewsPassed;
    unattributedTaken += classified.unattributed.reviewsTaken;
    unattributedPassed += classified.unattributed.reviewsPassed;
    for (let i = 0; i < stageBuckets.length; i += 1) {
      stageBuckets[i].reviewsTaken += classified.stages[i].reviewsTaken;
      stageBuckets[i].reviewsPassed += classified.stages[i].reviewsPassed;
    }
    if (!reconstructed.reconstructable) {
      unreconstructableCount += 1;
      unreconstructableReason ??= reconstructed.reason;
      return {
        skillId: e.skillId,
        kind: e.kind,
        label: e.label,
        state: 'unavailable',
        reviewStage: null,
        masteredAt: e.masteredAt,
        nextReviewAt: null,
        retentionPct: classified.scheduled.retentionPct,
        historicalReason: reconstructed.reason,
      };
    }
    const asOf = reconstructed.entry;
    const state = reviewState(asOf, now);
    const due = isReviewDue(asOf, now);
    if (Object.hasOwn(states, state)) states[state] += 1;
    const rawStage = Number.isInteger(asOf.reviewStage) ? asOf.reviewStage : 0;
    const stageIdx = clampStage(rawStage);
    const currentBucket = stageBuckets[stageIdx];
    currentBucket.tracked += 1;
    if (due) {
      currentBucket.due += 1;
      dueCount += 1;
    }
    return {
      skillId: e.skillId,
      kind: e.kind,
      label: e.label,
      state,
      reviewStage: stageIdx,
      masteredAt: e.masteredAt,
      nextReviewAt: asOf.nextReviewAt,
      retentionPct: classified.scheduled.retentionPct,
    };
  });
  const stages = stageBuckets.map(({ reviewsTaken, reviewsPassed, ...rest }) => ({
    ...rest,
    reviewsTaken,
    reviewsPassed,
    retentionPct: reviewsTaken ? Math.round((reviewsPassed / reviewsTaken) * 100) : null,
  }));
  const historicalStatus = unreconstructableCount > 0
    ? {
      status: unreconstructableCount === entries.length ? 'unavailable' : 'partial',
      reason: unreconstructableReason,
      unreconstructableCount,
    }
    : {};
  return {
    ...historicalStatus,
    skills,
    dueCount,
    trackedCount: skills.length,
    storedCount: storedEntries.length,
    reviewsTaken: totalTaken,
    reviewsPassed: totalPassed,
    retentionPct: totalTaken ? Math.round((totalPassed / totalTaken) * 100) : null,
    windowDays: RETENTION_WINDOW_DAYS,
    states,
    stages,
    refresh: {
      reviewsTaken: refreshTaken,
      reviewsPassed: refreshPassed,
      retentionPct: refreshTaken ? Math.round((refreshPassed / refreshTaken) * 100) : null,
    },
    unattributed: {
      reviewsTaken: unattributedTaken,
      reviewsPassed: unattributedPassed,
    },
  };
}
