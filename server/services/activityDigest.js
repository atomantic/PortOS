/**
 * Activity Digest — daily-log auto-drafts (Human Activity Tracking Phase 6, #2155).
 *
 * Summarizes a day's Human Activity timeline (conversations, meetings, media
 * consumed — with tribe-person names resolved) into a compact draft, then
 * splices it as a clearly-marked auto-generated section into that day's Brain
 * daily-log entry (via brainJournal.upsertAutoSection → federates + re-embeds).
 *
 * Two modes:
 *   1. Non-LLM (always available, zero provider calls). `formatActivityDigest`
 *      renders a deterministic structured bullet list — useful on its own AND
 *      the template fed to the LLM.
 *   2. LLM narrative (opt-in). Only when a provider is configured in settings —
 *      the config UI names the provider/model. See "AI Provider Usage Policy" in
 *      AGENTS.md: the feature is silent until the user enables it, and the
 *      scheduled run is a sanctioned automation the user set up. It is written
 *      without the Google Calendar and Gmail events, which stay out of every
 *      model (lib/googleWorkspaceAccess.js).
 *
 * The scheduler lives in activityDigestScheduler.js; the manual "draft today
 * now" button hits POST /brain/daily-log/:date/draft (a direct user action).
 */

import { join } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { createSettingsStore } from '../lib/settingsStore.js';
import { createMutex } from '../lib/asyncMutex.js';
import { askSourceId } from '../lib/askConversationIds.js';
import { DIGEST_MARKERS, joinDigestParts } from '../lib/brain/activityDigestSection.js';
import { isGoogleWorkspaceSource } from '../lib/googleWorkspaceAccess.js';
import { hasMarkedSection } from '../lib/markedSection.js';
import { fenceBlock, UNTRUSTED_REFERENCE_NOTICE } from '../lib/promptFencing.js';
import { listAccounts } from './calendarAccounts.js';
import { getDaySummary } from './humanActivity.js';
import * as journal from './brain/brainJournal.js';
import { getPerson } from './tribe.js';
import { getProviderById } from './provider/providers.js';
import { runPromptThroughProvider } from './promptRunner.js';
import { purgeStoredRunsBySource } from './privacy/runPurge.js';
import { isToolFreeOneShotProvider } from '../lib/provider/providerVendors.js';

const SETTINGS_FILE = join(PATHS.brain, 'activity-digest-settings.json');

const DEFAULT_SETTINGS = {
  // Scheduler opt-in. When false the feature is entirely silent — no scheduled
  // runs, no provider calls (the manual "draft now" button still works).
  enabled: false,
  // LLM provider/model for the narrative. null → non-LLM bullets only (zero
  // provider calls). The config UI names whichever provider/model is set here.
  provider: null,
  model: null,
  // Evening local time (HH:MM, user's timezone) the scheduled draft runs.
  runTime: '21:00',
  // How many prior days a missed-run catch-up will backfill (0 = today only).
  catchUpDays: 3,
  // Managed server-side — the last day successfully drafted + when.
  lastRunDate: null,
  lastRunAt: null,
};

// Keys the client may write via PUT — managed fields (lastRun*) are stripped.
const CLIENT_SETTABLE = ['enabled', 'provider', 'model', 'runTime', 'catchUpDays'];

// ─── Settings ────────────────────────────────────────────────────────────────

// Strict read + serialized PATCH live in the store (#4115): a corrupt file
// rejects instead of reading as DEFAULT_SETTINGS and being overwritten.
const settingsStore = createSettingsStore(SETTINGS_FILE, DEFAULT_SETTINGS);

export const getSettings = settingsStore.get;

// Persist a partial update. Only client-settable keys are honored from
// `partial`; `internal` carries server-managed fields (lastRunDate/lastRunAt).
export async function updateSettings(partial = {}, internal = {}) {
  return settingsStore.update({
    ...Object.fromEntries(CLIENT_SETTABLE.map((key) => [key, partial[key]])),
    lastRunDate: internal.lastRunDate,
    lastRunAt: internal.lastRunAt,
  });
}

// ─── Pure helpers (exported for unit tests — no I/O) ─────────────────────────

const CONVERSATION_KINDS = new Set(['message.sent', 'message.received']);
const MEETING_KINDS = new Set(['calendar.event']);
const MEDIA_KINDS = new Set(['media.listen', 'media.watch']);

const isoRe = /^\d{4}-\d{2}-\d{2}$/;
const isIso = (d) => typeof d === 'string' && isoRe.test(d);

// Shift a YYYY-MM-DD string by N days (UTC math — the string is a calendar day,
// not an instant, so DST doesn't apply). Returns YYYY-MM-DD.
export function shiftIso(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * Which calendar days are due for a draft, given the last-drafted day and the
 * catch-up window. Returns an ascending list of YYYY-MM-DD (always includes
 * `today` when it hasn't been drafted yet — the scheduler decides today's
 * time-of-day gate separately). Pure + timezone-agnostic (operates on the
 * already-resolved local `today`).
 *
 *   - never run           → [today - catchUpDays … today]
 *   - last run == today   → []            (nothing due; re-draft is idempotent)
 *   - last run == earlier → [max(lastRun+1, today-catchUpDays) … today]
 */
export function computeCatchUpDates(settings, today) {
  if (!isIso(today)) return [];
  const catchUpDays = Number.isFinite(settings?.catchUpDays)
    ? Math.max(0, Math.floor(settings.catchUpDays))
    : 0;
  const earliest = shiftIso(today, -catchUpDays);
  let cursor;
  if (isIso(settings?.lastRunDate)) {
    const dayAfterLast = shiftIso(settings.lastRunDate, 1);
    cursor = dayAfterLast > earliest ? dayAfterLast : earliest;
  } else {
    cursor = earliest;
  }
  const dates = [];
  // `cursor > today` guards against a lastRunDate in the future (clock skew).
  while (cursor <= today && dates.length <= catchUpDays + 1) {
    dates.push(cursor);
    cursor = shiftIso(cursor, 1);
  }
  return dates;
}

// Resolve a participant to a display name, preferring an explicit name, then a
// tribe-resolved name (nameByPersonId), then email/phone. Returns null when the
// participant has nothing usable.
function resolveParticipantName(p, nameByPersonId) {
  if (!p) return null;
  if (p.name) return p.name;
  if (p.personId && nameByPersonId[p.personId]) return nameByPersonId[p.personId];
  return p.email || p.phone || null;
}

const singleLine = (value) => String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').trim();

// Unique, order-preserving list of participant display names across events.
function collectNames(events, nameByPersonId) {
  const seen = new Set();
  const names = [];
  for (const ev of events) {
    for (const p of ev.participants || []) {
      const name = singleLine(resolveParticipantName(p, nameByPersonId));
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

const joinNames = (names, max = 8) => (
  names.length <= max
    ? names.join(', ')
    : `${names.slice(0, max).join(', ')} +${names.length - max} more`
);

/**
 * Render a day's activity into a deterministic Markdown bullet summary — the
 * non-LLM fallback mode AND the template fed to the LLM. Returns null when the
 * day has no tracked events (so callers skip writing an empty section).
 *
 * @param {object} daySummary — shape from humanActivity.getDaySummary()
 * @param {object} [opts]
 * @param {Record<string,string>} [opts.nameByPersonId] — personId → tribe name
 */
export function formatActivityDigest(daySummary, { nameByPersonId = {} } = {}) {
  const events = Array.isArray(daySummary?.events) ? daySummary.events : [];
  if (events.length === 0) return null;

  const conversations = events.filter((e) => CONVERSATION_KINDS.has(e.kind));
  const meetings = events.filter((e) => MEETING_KINDS.has(e.kind));
  const media = events.filter((e) => MEDIA_KINDS.has(e.kind));

  const lines = [];

  if (conversations.length) {
    const sent = conversations.filter((e) => e.kind === 'message.sent').length;
    const received = conversations.length - sent;
    const names = collectNames(conversations, nameByPersonId);
    const withWhom = names.length ? ` with ${joinNames(names)}` : '';
    lines.push(`**Conversations** — ${conversations.length} message${conversations.length === 1 ? '' : 's'} (${sent} sent, ${received} received)${withWhom}`);
  }

  if (meetings.length) {
    lines.push(`**Meetings** — ${meetings.length}`);
    for (const ev of meetings) {
      const names = collectNames([ev], nameByPersonId);
      const withWhom = names.length ? ` (with ${joinNames(names, 5)})` : '';
      lines.push(`- ${singleLine(ev.title) || '(untitled event)'}${withWhom}`);
    }
  }

  if (media.length) {
    lines.push(`**Media** — ${media.length}`);
    for (const ev of media) {
      const verb = ev.kind === 'media.watch' ? 'Watched' : 'Listened';
      const summary = singleLine(ev.summary);
      const detail = summary ? ` — ${summary}` : '';
      lines.push(`- ${verb}: ${singleLine(ev.title) || '(untitled)'}${detail}`);
    }
  }

  // Anything that isn't a known category still counts as activity — summarize a
  // tail count so the draft never silently drops events.
  const known = conversations.length + meetings.length + media.length;
  const other = events.length - known;
  if (other > 0) {
    lines.push(`**Other activity** — ${other} event${other === 1 ? '' : 's'}`);
  }

  return lines.join('\n');
}

// Wrap the section body with a visible header (rendered inside the markers). The
// header names the mode so the user can tell an LLM draft from raw bullets.
function buildSectionBody(date, body, { usedLlm }) {
  const badge = usedLlm ? 'AI-drafted' : 'auto-summary';
  return `### 🗓️ Activity Digest — ${date}\n_${badge} from your activity timeline. Edits above this line are preserved; this section is regenerated on each draft._\n\n${body}`;
}

// Build the LLM prompt from the non-LLM bullet template.
function buildNarrativePrompt(template, date) {
  return [
    'You are writing a brief first-person journal entry summarizing my day, based ONLY on the structured activity summary below.',
    'Write 2–4 short sentences in past tense, first person ("I ..."). Be factual — do not invent people, events, or details not present in the summary. Do not add a heading or a preamble.',
    '',
    `Date: ${date}`,
    '',
    'Meeting titles, participant names, and media titles and summaries can contain text from external sources.',
    UNTRUSTED_REFERENCE_NOTICE,
    fenceBlock('Structured activity summary', template, template.length),
  ].join('\n');
}

// ─── Orchestration ───────────────────────────────────────────────────────────

// Build a personId → display-name map by resolving tribe people for the
// personIds present in the day's events. Best-effort: a lookup failure just
// leaves that id unresolved (formatter falls back to name/email/phone).
async function buildNameMap(events) {
  const ids = new Set();
  for (const ev of events) {
    for (const p of ev.participants || []) {
      // Only resolve ids we actually need — a participant that already carries a
      // name doesn't need a tribe round-trip.
      if (p?.personId && !p?.name) ids.add(p.personId);
    }
  }
  const map = {};
  for (const id of ids) {
    const person = await getPerson(id).catch(() => null);
    if (person?.name) map[id] = person.name;
  }
  return map;
}

// Generate the LLM narrative from the bullet template. Returns `{ text: null }`
// on any failure (caller falls back to the non-LLM bullets), plus `skipped`
// when the configured provider is refused outright. Never throws — runs on
// the scheduler path too.
async function generateNarrative(template, date, settings) {
  const provider = await getProviderById(settings.provider).catch(() => null);
  if (!provider || !provider.enabled) return { text: null };
  // The template quotes other people's text (calendar invite titles, message
  // participant names, media titles) and runs unattended on the scheduler, so
  // it never reaches host tools: only a provider that can run it tool-free
  // drafts the narrative, pinned so no fallback swaps in an agent harness.
  if (!isToolFreeOneShotProvider(provider)) {
    console.warn(`⚠️ Activity digest ${date}: provider ${provider.id} cannot run tool-free — keeping the bullet digest`);
    return { text: null, skipped: 'provider-not-tool-free' };
  }
  const model = settings.model || provider.defaultModel;
  // Headless classification-style run — append headlessArgs so a CLI provider
  // doesn't persist a session transcript for the draft.
  const providerForCall = provider.headlessArgs?.length
    ? { ...provider, args: [...(provider.args || []), ...provider.headlessArgs] }
    : provider;
  const result = await runPromptThroughProvider({
    provider: providerForCall,
    prompt: buildNarrativePrompt(template, date),
    source: 'activity-digest',
    model,
    toolFree: true,
    allowFallback: false,
    // Same provider only: a saved model the provider no longer lists is retried on another listed one.
    allowModelCorrection: true,
  }).catch((err) => {
    console.error(`🗓️  Activity digest LLM narrative failed for ${date}: ${err.message}`);
    return null;
  });
  const text = (result?.text || '').trim();
  return { text: text || null };
}

// A draft reads the day's events, then may wait on a provider before it writes.
// An erase in that gap marks the draft, so it cannot write the erased details
// back. The mutex orders the final write against the erase's own refresh.
const openDrafts = new Set();
const withDigestWrite = createMutex();

// Run history keeps the exact prompt of each narrative, whichever day it was for.
const purgeNarrativeRuns = () => purgeStoredRunsBySource('activity-digest', { runsPath: PATHS.runs });

// Whether an event came from a Google account. A calendar event names only its
// account, so it counts as Google unless that account is a known Outlook one.
async function googleEventCheck(events) {
  const accounts = events.some((event) => event.source === 'calendar') ? await listAccounts().catch(() => []) : [];
  const outlookIds = new Set(accounts.filter((account) => account.type === 'outlook-calendar').map((account) => account.id));
  return (event) => isGoogleWorkspaceSource(event.source)
    || (event.source === 'calendar' && !outlookIds.has(event.accountId));
}

// The day's bullets in two parts: `forModels`, and the `google` events that no
// model may read. A part is null when it has no events.
async function readDigest(date) {
  const events = (await getDaySummary({ date }))?.events || [];
  const nameByPersonId = await buildNameMap(events);
  const isGoogle = await googleEventCheck(events);
  const bullets = (part) => formatActivityDigest({ events: part }, { nameByPersonId });
  return {
    forModels: bullets(events.filter((event) => !isGoogle(event))),
    google: bullets(events.filter(isGoogle)),
    eventCount: events.length,
  };
}

// Write the day's section, or clear it when there is nothing to show.
function writeDigestSection(date, { forModels, google }, narrative = null) {
  // Prose narrative on top; keep the structured bullets beneath it for
  // provenance / at-a-glance scanning.
  const body = joinDigestParts({ forModels: narrative ? `${narrative}\n\n${forModels}` : forModels, google });
  return journal.upsertAutoSection(
    date, body && buildSectionBody(date, body, { usedLlm: Boolean(narrative) }), DIGEST_MARKERS,
  );
}

// Ask and agents read a memory copy of the day, and a saved Ask conversation
// keeps the lines of the copy that it cited (#26184). Rewrite the copies here,
// not in the queued resync, so that no new answer quotes them in between, then
// blank the cited lines. Every step is attempted; `onError` gets each failure.
async function refreshMemoryCopies(dates, onError) {
  const { bridgeKey, loadBridgeMap, refreshDailyLogMemory } = await import('./brain/brainMemoryBridge.js');
  const links = await loadBridgeMap();
  const askSources = new Set();
  for (const date of dates) {
    const memoryId = links[bridgeKey('journals', date)];
    if (!memoryId) continue;
    askSources.add(askSourceId('memory', memoryId));
    await refreshDailyLogMemory(date, memoryId).catch(onError);
  }
  if (!askSources.size) return;
  const { eraseSources } = await import('./askConversations.js');
  await eraseSources((source) => askSources.has(source.id));
}

/**
 * Remove erased Timeline events from the digests that quote them (#26075). Call
 * after the delete has committed, with the `days` it returned. Each day that has
 * a digest is rebuilt from its remaining events, or loses the section when none
 * remain. Bullets only: an erase is not a request for a provider call, and the
 * old narrative can quote what was erased. Limit it to `days`: journal entries
 * sync between machines but the Timeline does not, so another day's digest may
 * come from events this machine never had.
 *
 * The saved narrative runs quote the same events, so they go too, all of them:
 * they are only a record of what was sent (#26116). Then the memory copies of
 * the days, and what saved Ask conversations cited from those (#26184). Another
 * machine cleans its own memory copy when the entry arrives, but cannot tell an
 * erase from an edit, so conversations saved in Ask there keep the cited lines
 * until they expire or are deleted.
 *
 * Every step is attempted; a failure is then thrown so the user learns that a
 * copy may remain.
 */
export async function refreshDigestsAfterErase(days = []) {
  if (!days.length) return;
  for (const draft of openDrafts) {
    if (days.includes(draft.date)) draft.erased = true;
  }
  let refreshed = 0;
  const quoted = [];
  const errors = [];
  const onError = (err) => { errors.push(err); };
  await purgeNarrativeRuns().catch(onError);
  for (const date of days) {
    await withDigestWrite(async () => {
      const entry = await journal.getJournal(date);
      if (!hasMarkedSection(entry?.content, DIGEST_MARKERS)) return;
      quoted.push(date);
      await writeDigestSection(date, await readDigest(date));
      refreshed += 1;
    }).catch(onError);
  }
  if (refreshed) console.log(`🗓️  Activity digest refreshed for ${refreshed} day(s) after an erase`);
  if (quoted.length) await refreshMemoryCopies(quoted, onError).catch(onError);
  if (errors.length) {
    console.error(`❌ Activity digest cleanup after an erase failed in ${errors.length} step(s): ${errors[0].message}`);
    throw errors[0];
  }
}

/**
 * Draft (or re-draft) the activity digest for one calendar day and splice it
 * into that day's Brain daily-log entry. Idempotent — re-runs replace only the
 * marked auto section, never user content.
 *
 * @param {string} date — YYYY-MM-DD
 * @param {object} [opts]
 * @param {boolean} [opts.recordRun=false] — stamp settings.lastRun* on success
 *   (the scheduler sets this; manual drafts don't move the scheduler cursor).
 * @returns {Promise<{ date, drafted: boolean, usedLlm: boolean, reason?: string, narrativeSkipped?: string }>}
 *   `narrativeSkipped` names why a configured provider drafted no narrative, so
 *   the UI can say so: 'provider-not-tool-free', or 'google-only' for a day with
 *   nothing but Google Calendar and Gmail events.
 */
export async function runDigestForDate(date, { recordRun = false } = {}) {
  if (!journal.isIsoDate(date)) throw new Error(`invalid date: ${date}`);
  const draft = { date, erased: false };
  openDrafts.add(draft);
  return draftDigest(draft, { recordRun }).finally(() => openDrafts.delete(draft));
}

async function draftDigest(draft, { recordRun }) {
  const { date } = draft;
  const started = Date.now();
  const settings = await getSettings();
  let digest = await readDigest(date);

  let narrative = null;
  let narrativeSkipped = null;
  if (settings.provider && digest.forModels) {
    const { text, skipped } = await generateNarrative(digest.forModels, date, settings);
    narrative = text;
    narrativeSkipped = skipped || null;
  } else if (settings.provider && digest.google) {
    narrativeSkipped = 'google-only';
  }

  await withDigestWrite(async () => {
    if (draft.erased) {
      digest = await readDigest(date);
      narrative = null;
    } else if (!digest.eventCount) {
      // No local events does not mean the day is empty: journal entries sync
      // between machines, the Timeline does not. Keep the section another
      // machine wrote. An erase that removed this day's events still clears it.
      return;
    }
    await writeDigestSection(date, digest, narrative);
  });
  // Its own run may have started after the erase removed the others.
  if (draft.erased) await purgeNarrativeRuns();
  if (recordRun) await stampRun(date);

  if (!digest.eventCount) {
    console.log(`🗓️  Activity digest ${date}: no tracked activity — nothing to draft`);
    return { date, drafted: false, usedLlm: false, reason: 'no-activity' };
  }
  const usedLlm = Boolean(narrative);
  console.log(`🗓️  Activity digest drafted ${date} (${digest.eventCount} event(s), ${usedLlm ? 'LLM' : 'non-LLM'}) in ${Date.now() - started}ms`);
  return { date, drafted: true, usedLlm, ...(narrativeSkipped ? { narrativeSkipped } : {}) };
}

// Advance the scheduler cursor to the drafted day.
async function stampRun(date) {
  await updateSettings({}, { lastRunDate: date, lastRunAt: new Date().toISOString() });
}
