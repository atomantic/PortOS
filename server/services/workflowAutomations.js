/**
 * System automations for the Schedule Timeline: every clock-driven automation that is neither a
 * scheduled task type nor a System task (`buildAutomationNodes`, `collectSystemAutomations`).
 *
 * The timeline used to draw only task types and autonomous jobs, so backups, automatic updates,
 * sync schedulers, reminders, Quota Burn and AI loops ran on a clock nobody could see. This module
 * reads them from their own registries (the event scheduler, Quota Burn's config and run log, the
 * loop store) and shapes them as read-only `automation` nodes the projection already understands.
 */

import { getScheduledEvents } from './eventScheduler.js';

const HOUR = 3_600_000;

// Event ids owned by machinery the timeline already draws: each System task arms a `job:<id>`
// one-shot (its own `job` node projects the cadence) and the improvement check is the task
// schedule's dispatcher (its `task` nodes project the cadence). Each running loop registers a
// `loop:<id>` interval, but the loop store draws its own richer node below.
const REPRESENTED_EVENT_PREFIXES = ['job:', 'loop:'];
const REPRESENTED_EVENT_IDS = new Set(['cos-improvement-check']);

/** `brain-source-watch-check` → `Brain source watch check`. */
export function humanizeAutomationId(id) {
  const words = String(id || '').replace(/[:_]+/g, ' ').replace(/-+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Automation';
}

function eventLabel(event) {
  const description = typeof event.metadata?.description === 'string' ? event.metadata.description.trim() : '';
  // A description is a sentence; the id names the automation. Short descriptions read as names.
  if (description && description.length <= 48) return description;
  return humanizeAutomationId(event.id);
}

const toIso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

/**
 * Shape one automation as a timeline node. `background` marks sub-hourly checks that spawn no
 * agent: a 60-second ticker drawn on a 7-day track is a solid bar of markers that hides the
 * launches the timeline exists to show, so the client lists those instead of projecting them.
 */
function automationNode({ id, label, source, description, cron = null, recurrence = null, intervalMs = null, once = false, nextRunAt = null, lastRun = null, runCount = 0, spawnsAgents = false, link = null }) {
  const background = !spawnsAgents && !cron && !recurrence && !once && Number.isFinite(intervalMs) && intervalMs < HOUR;
  return {
    id: `automation:${id}`,
    kind: 'automation',
    stage: 'ambient',
    label,
    enabled: true,
    source: source || null,
    description: description || null,
    background,
    spawnsAgents,
    link,
    schedule: {
      type: cron ? 'cron' : recurrence ? 'recurrence' : once ? 'once' : 'interval',
      intervalMs: Number.isFinite(intervalMs) ? intervalMs : null,
      cronExpression: cron,
      cronSchedule: recurrence,
      weekdaysOnly: false,
    },
    nextRunAt,
    lastRun,
    runCount,
    runAfter: [],
    gate: null,
    blocked: null,
    shouldRun: false,
  };
}

/**
 * Build automation nodes from already-read sources (pure; the test seam).
 *
 * @param {{ events?: object[], quotaBurn?: { enabled: boolean, intervalMs: number, lastRunAt: number|null }|null, loops?: object[] }} sources
 */
export function buildAutomationNodes({ events = [], quotaBurn = null, loops = [] } = {}) {
  const nodes = [];
  for (const event of events) {
    if (!event?.id || event.active === false) continue;
    if (REPRESENTED_EVENT_IDS.has(event.id) || REPRESENTED_EVENT_PREFIXES.some(prefix => event.id.startsWith(prefix))) continue;
    const once = event.type === 'once';
    // A fired one-shot has no next run; there is nothing left on the clock to show.
    if (once && !event.nextRunAt) continue;
    nodes.push(automationNode({
      id: event.id,
      label: eventLabel(event),
      source: event.metadata?.source || null,
      description: typeof event.metadata?.description === 'string' ? event.metadata.description : null,
      cron: event.type === 'cron' ? event.cron || null : null,
      recurrence: event.type === 'recurrence' ? event.recurrence || null : null,
      intervalMs: event.type === 'interval' ? event.intervalMs ?? null : null,
      once,
      nextRunAt: toIso(event.nextRunAt),
      lastRun: toIso(event.lastRunAt),
      runCount: event.runCount || 0,
    }));
  }

  if (quotaBurn?.enabled && Number.isFinite(quotaBurn.intervalMs) && quotaBurn.intervalMs > 0) {
    const nextMs = quotaBurn.lastRunAt ? quotaBurn.lastRunAt + quotaBurn.intervalMs : Date.now();
    nodes.push(automationNode({
      id: 'quota-burn',
      label: 'Quota Burn check',
      source: 'quotaBurnRunner',
      description: 'Checks provider quota and queues burn work when spare quota would otherwise expire.',
      intervalMs: quotaBurn.intervalMs,
      nextRunAt: toIso(nextMs),
      lastRun: toIso(quotaBurn.lastRunAt),
      spawnsAgents: true,
      link: '/devtools/quota-burn',
    }));
  }

  for (const loop of loops) {
    if (!loop?.id || loop.status !== 'running' || !Number.isFinite(loop.intervalMs)) continue;
    const lastRunMs = Number.isFinite(loop.lastRun) ? loop.lastRun : Date.parse(loop.lastRun);
    nodes.push(automationNode({
      id: `loop:${loop.id}`,
      label: `Loop · ${loop.name || loop.id}`,
      source: 'loops',
      description: 'A recurring AI loop.',
      intervalMs: loop.intervalMs,
      nextRunAt: toIso(Number.isFinite(lastRunMs) ? lastRunMs + loop.intervalMs : Date.now()),
      lastRun: toIso(lastRunMs),
      runCount: loop.iterationCount || 0,
      // A loop runs a headless provider call, not a CoS agent, but it still spends the same
      // provider quota and machine, so it belongs on the track rather than in the background list.
      spawnsAgents: true,
      link: '/loops',
    }));
  }

  return nodes.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Read every source and build the automation nodes. Each source degrades independently: an
 * unreadable loop store still leaves backups and updates on the timeline.
 */
export async function collectSystemAutomations() {
  const [quotaBurn, loops] = await Promise.all([
    import('./quotaBurnStore.js')
      .then(async ({ getQuotaBurnConfig, getQuotaBurnRuns }) => {
        const [config, runs] = await Promise.all([getQuotaBurnConfig(), getQuotaBurnRuns().catch(() => [])]);
        const previous = Array.isArray(runs) ? runs.find(entry => entry?.trigger === 'scheduled' && entry.at) : null;
        const lastRunAt = previous ? Date.parse(previous.lastAt || previous.at) : NaN;
        return { enabled: config?.enabled === true, intervalMs: (config?.checkIntervalMinutes || 0) * 60_000, lastRunAt: Number.isFinite(lastRunAt) ? lastRunAt : null };
      })
      .catch(err => { console.log(`⏭️ Timeline: Quota Burn schedule unreadable (${err.message})`); return null; }),
    import('./loops.js')
      .then(({ getLoops }) => getLoops())
      .catch(err => { console.log(`⏭️ Timeline: loops unreadable (${err.message})`); return []; }),
  ]);
  return buildAutomationNodes({ events: getScheduledEvents(), quotaBurn, loops });
}
