/**
 * Human action plans — scheduled steps only the person can take.
 *
 * Each step is written as a Brain thread tagged `human-action` (and
 * `plan:<planKey>`), so it lands in Review Hub › Actions on its day and in the
 * Open Threads widget with no new UI. The step's instructions and its
 * ready-to-paste content live in the thread's next action + notes; the
 * reminder clock (`humanActionReminders.js`) notifies when it comes due.
 *
 * Planning the same `planKey` again replaces that plan's steps that are still
 * open, and leaves the ones the person already finished alone.
 */

import * as brainStorage from './brain/brainStorage.js';
import {
  HUMAN_ACTION_SOURCE,
  humanActionPlanTag,
  humanActionThreadFields,
  isHumanActionThread,
} from '../lib/humanActions.js';
import { isTerminalThreadStatus } from '../lib/brainThreads.js';

// One write at a time per plan: two overlapping requests for the same plan (an
// agent retry) would otherwise both archive the same open steps and both
// create a full set, doubling every step and reminder.
const planTails = new Map();

function enqueuePlanWrite(planKey, work) {
  const previous = planTails.get(planKey) || Promise.resolve();
  const run = previous.catch(() => {}).then(work);
  const tail = run.catch(() => {});
  planTails.set(planKey, tail);
  tail.then(() => { if (planTails.get(planKey) === tail) planTails.delete(planKey); });
  return run;
}

/**
 * Write a validated plan (see `humanActionPlanSchema`) as Brain threads.
 * Returns `{ planKey, created: [thread], replaced: number }`.
 */
export function scheduleHumanActionPlan(plan) {
  return enqueuePlanWrite(plan.planKey, () => writePlan(plan));
}

/**
 * Archive open human action threads for `planKey` without deleting history.
 * Returns `{ planKey, cancelled: number }`.
 */
export function cancelHumanActionPlan(planKey) {
  return enqueuePlanWrite(planKey, () => cancelPlan(planKey));
}

function isOpenPlanThread(thread, tag) {
  return isHumanActionThread(thread) && thread.tags.includes(tag) && !isTerminalThreadStatus(thread.status);
}

async function archiveOpenPlanThreads(planKey) {
  const tag = humanActionPlanTag(planKey);
  const existing = await brainStorage.getThreadListRows();
  const open = existing.filter((thread) => isOpenPlanThread(thread, tag));
  // Archive rather than delete: a replaced or cancelled step stays in History,
  // so nothing the person was looking at vanishes without a trace.
  const closedAt = new Date().toISOString();
  let archived = 0;
  for (const thread of open) {
    let didArchive = false;
    const updated = await brainStorage.updateWith('threads', thread.id, (fresh) => {
      if (!isOpenPlanThread(fresh, tag)) return null;
      didArchive = true;
      return { status: 'archived', closedAt };
    });
    if (didArchive && updated) archived += 1;
  }
  return archived;
}

async function writePlan(plan) {
  const replaced = await archiveOpenPlanThreads(plan.planKey);
  const steps = [...plan.steps].sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  const created = [];
  for (const step of steps) {
    created.push(await brainStorage.createThread({
      ...humanActionThreadFields(step, plan),
      source: HUMAN_ACTION_SOURCE,
      externalState: 'unknown',
      closedAt: null,
    }));
  }
  console.log(`🗓️ Human action plan: ${created.length} step(s) scheduled, ${replaced} replaced`);
  return { planKey: plan.planKey, created, replaced };
}

async function cancelPlan(planKey) {
  const cancelled = await archiveOpenPlanThreads(planKey);
  console.log(`🗓️ Human action plan cancelled: ${cancelled} step(s) archived`);
  return { planKey, cancelled };
}

/** Human action threads, soonest due first. `includeDone` adds finished ones. */
export async function listHumanActions({ planKey = null, includeDone = false } = {}) {
  const rows = await brainStorage.getThreadListRows();
  const tag = planKey ? humanActionPlanTag(planKey) : null;
  const matching = rows.filter((thread) => isHumanActionThread(thread)
    && (!tag || thread.tags.includes(tag))
    && (includeDone || !isTerminalThreadStatus(thread.status)));
  // The response carries each step's `notes` (its ready-to-paste instructions),
  // which the cached list rows omit, so hydrate just the matches.
  const full = (await Promise.all(matching.map((row) => brainStorage.getThreadById(row.id)))).filter(Boolean);
  return full.sort((a, b) => (Date.parse(a.dueAt) || Infinity) - (Date.parse(b.dueAt) || Infinity));
}
