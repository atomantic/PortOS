/**
 * Calendar daily reviews — per-day event confirmations that feed goal progress.
 *
 * Storage: `file-primary` (`data/calendar/daily-reviews/<date>.json`) — machine-local,
 * no peer sync category. Per-event `pendingOperations` record each confirmation
 * intent before goal effects run, so a read or retry replays it locally (no AI or
 * calendar call); fields are additive, so no backfill, seed or migration.
 */
import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { ServerError } from '../lib/errorHandler.js';
import { atomicWrite, ensureDir, PATHS, readJSONFile } from '../lib/fileUtils.js';
import * as calendarSync from './calendarSync.js';
import * as calendarAccounts from './calendarAccounts.js';
import { getGoals, reconcileCalendarProgress } from './identity.js';
import { createKeyCachedQueue } from '../lib/createKeyCachedQueue.js';

const REVIEW_DIR = join(PATHS.calendar, 'daily-reviews');
const reviewQueue = createKeyCachedQueue();

async function loadReview(date) {
  await ensureDir(REVIEW_DIR, { mode: 0o700 });
  const review = await readJSONFile(join(REVIEW_DIR, `${date}.json`), null, { strict: true });
  if (!review) return null;
  // Provider event IDs are arbitrary strings, including object prototype names.
  review.confirmations = Object.assign(Object.create(null), review.confirmations);
  if (review.pendingOperations) {
    review.pendingOperations = Object.assign(Object.create(null), review.pendingOperations);
  }
  return review;
}

async function saveReview(date, data) {
  await atomicWrite(join(REVIEW_DIR, `${date}.json`), data, { mode: 0o600, dirMode: 0o700 });
}

export const DAILY_REVIEW_PAGE_SIZE = 200;

const eventKey = event => event.id || event.externalId;

// Walk the source collection by its own total so the summary describes the whole
// day, whatever page the caller asked to display. The walk stops on an empty
// page, so a source that under-reports its total cannot spin forever.
async function collectDayEvents(date) {
  const startDate = `${date}T00:00:00`;
  const endDate = `${date}T23:59:59`;
  const events = [];
  let total = 0;
  do {
    const page = await calendarSync.getEvents({
      startDate, endDate, limit: DAILY_REVIEW_PAGE_SIZE, offset: events.length
    });
    total = Number.isSafeInteger(page.total) ? page.total : page.events.length;
    if (!page.events.length) break;
    events.push(...page.events);
  } while (events.length < total);
  return events;
}

export async function getDailyReview(date, { limit = DAILY_REVIEW_PAGE_SIZE, offset = 0 } = {}) {
  // Recover a durable intent before projecting confirmations or goal progress.
  const existing = await reviewQueue(date, async () => {
    const review = await loadReview(date) || { confirmations: Object.create(null), updatedAt: null };
    for (const eventId of Object.keys(review.pendingOperations || {})) {
      await finishPendingReview(date, review, eventId).catch(error => {
        // A deleted goal needs an operator correction, not a day-wide outage.
        // Keep its intent durable and visible; every other failure still rejects.
        if (error.code !== 'GOAL_NOT_FOUND') throw error;
      });
    }
    return review;
  });
  const [dayEvents, accounts, goalsData] = await Promise.all([
    collectDayEvents(date),
    calendarAccounts.listAccounts(),
    getGoals()
  ]);
  const subcalendarMap = {};
  for (const account of accounts) {
    for (const sc of (account.subcalendars || [])) {
      subcalendarMap[sc.calendarId] = { ...sc, accountName: account.name };
    }
  }

  const goalMap = {};
  for (const goal of goalsData.goals) {
    goalMap[goal.id] = goal;
    if (goal.status === 'completed' || goal.status === 'abandoned') continue;
    // Build reverse map: subcalendarId -> goalIds
    for (const lc of (goal.linkedCalendars || [])) {
      if (!subcalendarMap[lc.subcalendarId]) continue;
      if (!subcalendarMap[lc.subcalendarId].linkedGoals) subcalendarMap[lc.subcalendarId].linkedGoals = [];
      subcalendarMap[lc.subcalendarId].linkedGoals.push({ goalId: goal.id, goalTitle: goal.title, matchPattern: lc.matchPattern });
    }
  }

  const pageEvents = dayEvents.slice(offset, offset + limit);
  const enrichedEvents = pageEvents.map(event => {
    const confirmation = existing.confirmations[eventKey(event)];
    const subcalInfo = subcalendarMap[event.subcalendarId];
    const matchingGoals = (subcalInfo?.linkedGoals || []).filter(lg => {
      if (!lg.matchPattern) return true;
      return event.title?.toLowerCase().includes(lg.matchPattern.toLowerCase());
    });
    // The goal of a saved answer stays on offer, so the answer can be changed without losing it.
    const saved = goalMap[confirmation?.goalId];
    if (saved && !matchingGoals.some(({ goalId }) => goalId === saved.id)) matchingGoals.push({ goalId: saved.id, goalTitle: saved.title });

    return {
      ...event,
      subcalendarColor: subcalInfo?.color,
      subcalendarName: event.subcalendarName || subcalInfo?.name,
      confirmation: confirmation || null,
      matchingGoals
    };
  });

  const progressEntries = [];
  for (const goal of goalsData.goals) {
    for (const entry of (goal.progressLog || [])) {
      if (entry.date === date) {
        progressEntries.push({ ...entry, goalId: goal.id, goalTitle: goal.title });
      }
    }
  }

  // Find last sync time
  let lastSyncAt = null;
  for (const account of accounts) {
    if (account.lastSyncAt && (!lastSyncAt || account.lastSyncAt > lastSyncAt)) {
      lastSyncAt = account.lastSyncAt;
    }
  }

  const nextOffset = offset + pageEvents.length < dayEvents.length ? offset + pageEvents.length : null;

  return {
    date,
    events: enrichedEvents,
    total: dayEvents.length,
    limit,
    offset,
    nextOffset,
    hasMore: nextOffset !== null,
    confirmations: existing.confirmations,
    pendingConfirmations: Object.fromEntries(Object.keys(existing.pendingOperations || {})
      .map(eventId => [eventId, { code: 'GOAL_NOT_FOUND' }])),
    progressEntries,
    lastSyncAt,
    summary: {
      totalEvents: dayEvents.length,
      confirmed: Object.values(existing.confirmations).filter(c => c.happened).length,
      skipped: Object.values(existing.confirmations).filter(c => c.happened === false).length,
      unreviewed: dayEvents.filter(e => !existing.confirmations[eventKey(e)]).length
    },
    updatedAt: existing.updatedAt
  };
}

// The intent is saved before goal effects; only completed effects publish a
// confirmation. Replaying after either write failed uses the same source key.
async function finishPendingReview(date, review, eventId) {
  const pending = review.pendingOperations?.[eventId];
  if (!pending) return null;
  const { confirmation, sourceKey } = pending;
  const progressEntry = await reconcileCalendarProgress(sourceKey, {
    goalId: confirmation.happened ? confirmation.goalId : null,
    date,
    note: confirmation.note || 'Calendar event confirmed',
    durationMinutes: confirmation.durationMinutes
  });
  review.confirmations[eventId] = confirmation;
  review.updatedAt = confirmation.confirmedAt;
  delete review.pendingOperations[eventId];
  if (!Object.keys(review.pendingOperations).length) delete review.pendingOperations;
  await saveReview(date, review);
  return progressEntry;
}

const hasGoalEntry = async (sourceKeys) => sourceKeys.size > 0
  && (await getGoals()).goals.some(goal => goal.progressLog?.some(entry => sourceKeys.has(entry.sourceKey)));

export async function eraseAccountReviews(accountId, cachedEvents) {
  const cachedIds = new Set(cachedEvents.map(eventKey).filter(Boolean));
  const files = await readdir(REVIEW_DIR).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const belongsToAccount = (eventId, confirmation) =>
    confirmation?.accountId ? confirmation.accountId === accountId : cachedIds.has(eventId);
  let checkInRunsPurged = false;

  for (const file of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) continue;
    const date = file.slice(0, -5);
    await reviewQueue(date, async () => {
      const review = await loadReview(date);
      if (!review) return;
      const progressKeys = new Set();
      let changed = false;
      for (const [eventId, confirmation] of Object.entries(review.confirmations)) {
        if (!belongsToAccount(eventId, confirmation)) continue;
        if (confirmation?.sourceKey) progressKeys.add(confirmation.sourceKey);
        delete review.confirmations[eventId];
        changed = true;
      }
      if (review.pendingOperations) {
        for (const [eventId, pending] of Object.entries(review.pendingOperations)) {
          if (!belongsToAccount(eventId, pending?.confirmation)) continue;
          if (pending?.sourceKey) progressKeys.add(pending.sourceKey);
          delete review.pendingOperations[eventId];
          changed = true;
        }
        if (!Object.keys(review.pendingOperations).length) delete review.pendingOperations;
      }
      if (!changed) return;
      // Older check-ins hold these notes in their saved prompts. Purge them first: a retry finds no entry to go by.
      if (!checkInRunsPurged && await hasGoalEntry(progressKeys)) {
        const { purgeStoredRunsBySource } = await import('./privacy/runPurge.js');
        await purgeStoredRunsBySource('goal-check-in');
        checkInRunsPurged = true;
      }
      // Clear the owned copies of the notes before the review loses their keys.
      for (const sourceKey of progressKeys) {
        await reconcileCalendarProgress(sourceKey, { goalId: null });
      }
      review.updatedAt = new Date().toISOString();
      await saveReview(date, review);
    });
  }
}

export async function confirmEvent(date, { eventId, happened, goalId, durationMinutes, note }) {
  const event = (await collectDayEvents(date)).find(candidate => eventKey(candidate) === eventId);
  if (!event?.accountId) throw new ServerError('Calendar event not found', { status: 404, code: 'NOT_FOUND' });
  // Use the cache deletion queue to recheck the account and drain any
  // admitted confirmation, including one creating the day's first review.
  return calendarSync.withCalendarAccountWrite(event.accountId, () => reviewQueue(date, async () => {
    const review = await loadReview(date) || { confirmations: Object.create(null), updatedAt: null };
    // A new desired state supersedes this event's interrupted intent, including
    // a deleted goal. Independent events retain their own recoverable intents.
    review.pendingOperations ||= Object.create(null);
    const sourceKey = `calendar-review:${date}:${eventId}`;
    review.pendingOperations[eventId] = {
      eventId,
      sourceKey,
      priorGoalId: review.pendingOperations[eventId]?.priorGoalId ?? review.confirmations[eventId]?.goalId ?? null,
      confirmation: {
        accountId: event.accountId,
        happened,
        goalId: goalId || null,
        durationMinutes: durationMinutes || null,
        note: note || '',
        sourceKey,
        confirmedAt: new Date().toISOString()
      }
    };
    await saveReview(date, review);
    const progressEntry = await finishPendingReview(date, review, eventId);
    console.log(`📅 Event ${eventId} ${happened ? 'confirmed' : 'skipped'} for ${date}`);
    return { confirmation: review.confirmations[eventId], progressEntry };
  }));
}
