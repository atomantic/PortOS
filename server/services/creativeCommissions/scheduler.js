/**
 * Creative Commission scheduler (#2657, Phase 1 — Autonomous Creation Engine).
 *
 * Each enabled commission registers its own cron or recurrence and re-reads
 * the commission and its autonomy configuration at execution time.
 *
 * Cold-bootstrap compliance (AGENTS.md AI Provider Usage Policy): a commission is
 * a user-configured scheduled automation — the sanctioned exception. `start…()`
 * only ARMS crons; nothing fires until the cadence elapses. The fire handler
 * additionally gates on creative autonomy mode === 'execute' AND the daily cos
 * budget, so an `off`/`dry-run` install (or an over-budget one) generates nothing
 * and simply records a skipped run.
 *
 * Machine-local commission writes and the global timezone both affect registration.
 *
 * A slot that passed while PortOS was down runs once, five minutes after start,
 * through the same gates. A run that a restart interrupted is recorded, not repeated.
 */

import { loadLateBoundService } from '../../lib/lateBoundServices.js';
import { createSettingsGatedScheduler } from '../createSettingsGatedScheduler.js';
import { getUserTimezone } from '../userTimezone.js';
import { getSettings } from '../settings.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { COMMISSION_SEED_REFS_USED } from '../../lib/creative/creativeBriefLimits.js';
import { commissionSkipReason } from '../../lib/creative/commissionSkipReasons.js';
import { pluralize, trimToClause } from '../../lib/textUtils.js';
import { videoFormatIssue } from '../../lib/video/videoFormats.js';
import { renderTargetDefaults } from '../imageGen/cloudProviderConfig.js';
import { resolveVideoMode, VIDEO_GEN_MODE } from '../videoGen/modes.js';
import { listCommissions, getCommission, recordCommissionRun, updateCommissionSlot, commissionEvents, ERR_NOT_FOUND } from './store.js';
import { schedule, cancel, parseCronToNextRun, parseRecurrenceToNextRun } from '../eventScheduler.js';
import { commissionRunnable } from './commissionSchedule.js';
import { buildCommissionDirective, getAbilityAdapter } from './abilityAdapters.js';
import { deterministicFeedbackId } from './feedbackLogic.js';
import { buildMusicTasteRecipe, MUSIC_TASTE_RECIPE_MAX_CONTEXT } from './musicTasteRecipe.js';
import { surfaceCommissionBlocked, surfaceCommissionHistoryLoss } from './surface.js';
import { registerCommissionProjectReconciler } from './projectControl.js';

/**
 * Enabled commissions whose schedule composes into a cron the scheduler honors.
 * Pure over the passed-in list.
 */
export function activeCommissions(commissions) {
  const out = [];
  for (const c of commissions || []) {
    if (!c || c.enabled === false || !c.id) continue;
    const runnable = commissionRunnable(c.schedule);
    if (!runnable) continue;
    out.push({ id: c.id, ...runnable, timezone: c.schedule?.timezone || null });
  }
  return out;
}

const scheduler = createSettingsGatedScheduler({
  label: 'Creative commission scheduler',
  resyncLabel: 'Creative commission schedule',
  source: 'creativeCommissionScheduler',
  inventorySource: {
    read: listCommissions,
    // Preserve the bounded inventory backoff separately from settings-read failures.
    retryDelays: [5_000, 15_000, 60_000, 300_000],
    onError: (err, count) =>
      console.error(`❌ Creative commission inventory read failed — preserving ${count} armed cron(s): ${err.message}`),
  },
  toRegistration: async (_, commissions) => {
    const timezone = await getUserTimezone().catch(() => 'UTC');
    return activeCommissions(commissions).map(entry => ({
      ...entry,
      id: `creative-commission-${entry.id}`,
      key: entry.id,
      timezone: entry.timezone || timezone,
      metadata: { commissionId: entry.id },
    }));
  },
  run: (commissionId) => runScheduledCommission(commissionId),
  onRegistrationError: ({ key }, err) =>
    console.error(`❌ Creative commission ${key} cron registration failed: ${err?.message ?? 'no next run time'}`),
});

export function syncCommissionSchedules(commissions) {
  return scheduler.reconcile(undefined, { inventory: commissions });
}

const CATCH_UP_DELAY_MS = 5 * 60_000;
// A timer can fire a moment before its minute; that slot must not read as missed.
const SLOT_MARGIN_MS = 1_000;
const catchUpEvents = new Set();

export async function startCommissionScheduler() {
  const bootAt = new Date().toISOString();
  const armed = await scheduler.reconcile();
  await recoverCommissionSlots(bootAt);
  return armed;
}

export function stopCommissionScheduler() {
  for (const eventId of catchUpEvents) cancel(eventId);
  catchUpEvents.clear();
  scheduler.stop();
}

/** The one boot check for runs a stopped PortOS lost. Itself makes no model call. */
async function recoverCommissionSlots(bootAt) {
  const logFailure = (subject) => (err) =>
    console.error(`❌ Creative commission ${subject} missed-run check failed: ${err?.message || err}`);
  const [commissions, userTimezone] = await Promise.all([
    listCommissions().catch(logFailure('inventory')),
    getUserTimezone().catch(() => 'UTC'),
  ]);
  for (const commission of commissions ?? []) {
    await recoverCommissionSlot(commission, bootAt, userTimezone).catch(logFailure(commission.id));
  }
}

async function recoverCommissionSlot(commission, bootAt, userTimezone) {
  const { id, lastSlotAt, openSlotAt, schedule: when } = commission;
  // A slot opened after boot is running now.
  if (openSlotAt && openSlotAt < bootAt) return settleInterruptedSlot(commission);
  // An install that just updated has no record of earlier slots, so it owes none.
  if (!lastSlotAt) return updateCommissionSlot(id, (current) => (current.lastSlotAt ? null : { lastSlotAt: bootAt }));
  const runnable = commission.enabled !== false && commissionRunnable(when);
  if (!runnable) return;
  const parseNext = runnable.recurrence ? parseRecurrenceToNextRun : parseCronToNextRun;
  const missed = parseNext(runnable.recurrence ?? runnable.cron, new Date(Date.parse(lastSlotAt) + SLOT_MARGIN_MS), when.timezone || userTimezone);
  if (!missed || missed >= new Date(bootAt)) return;

  const eventId = `creative-commission-catchup-${id}`;
  console.log(`⏰ Creative commission ${id} missed its run at ${missed.toISOString()} — running once in ${CATCH_UP_DELAY_MS / 60_000}m`);
  catchUpEvents.add(eventId);
  schedule({
    id: eventId,
    type: 'once',
    delayMs: CATCH_UP_DELAY_MS,
    handler: () => runScheduledCommission(id, { onlyIfLastSlotAt: lastSlotAt }),
    metadata: { source: 'creativeCommissionScheduler', commissionId: id },
  });
}

/** A restart ended this slot's run. Record what it left behind; never repeat the model call. */
async function settleInterruptedSlot(commission) {
  const { id, openSlotAt, runs = [] } = commission;
  // The run wrote its row and stopped only before closing the slot.
  if (!runs.some((run) => run.trigger !== 'manual' && run.ranAt >= openSlotAt)) {
    const { listProjectsByCommissionId } = await import('../creativeDirector/local.js');
    const recorded = new Set(runs.map((run) => run.projectId));
    const project = (await listProjectsByCommissionId(id))
      .find((candidate) => candidate.createdAt >= openSlotAt && !recorded.has(candidate.id));
    const { run, historyWarning } = await persistRun(id, project
      ? { status: 'started', trigger: 'schedule', projectId: project.id, promptUsed: project.directive?.goal }
      : { status: 'failed', trigger: 'schedule', error: 'PortOS restarted while this run was starting. Press Run now to try again.' });
    // The slot stays open, so the next start tries to record it again.
    if (historyWarning) return surfaceCommissionHistoryLoss(commission, historyWarning);
    if (!project) await surfaceCommissionBlocked(commission, run);
  }
  await closeSlot(id, openSlotAt);
}

// A failed slot write must not cost the run itself.
const writeSlot = (commissionId, change) => updateCommissionSlot(commissionId, change)
  .catch((err) => console.error(`❌ Creative commission ${commissionId} slot write failed (${classifyBoundedError(err, 'write-failed')})`));

const closeSlot = (commissionId, openedAt) =>
  writeSlot(commissionId, (current) => (current.openSlotAt === openedAt ? { openSlotAt: null } : null));

// Listen to every writer. projectControl also reconciles projects already spawned.
commissionEvents.on('commission:changed', () => {
  syncCommissionSchedules().catch(err => console.error(`❌ Creative commission schedule re-sync failed: ${err.message}`));
});
registerCommissionProjectReconciler();

// Sentinel + validate (AGENTS.md): a storage failure must never persist with the
// same shape as a legitimately-empty result. Never store the raw error message —
// it can originate from a DB driver and, per #7529's acceptance criteria, run
// history and any client-visible warning must exclude record contents, prompts
// and private feedback. A short, bounded classification (an error `code` when the
// failure supplies one, else its constructor name) is enough to distinguish
// outage types without repeating this file's log.
function classifyBoundedError(err, prefix) {
  if (typeof err?.code === 'string' && err.code) return `${prefix}:${err.code}`;
  if (typeof err?.name === 'string' && err.name) return `${prefix}:${err.name}`;
  return prefix;
}

// The machine-readable code every degraded-history outcome carries. A caller
// branches on this, never on prose.
export const HISTORY_UNAVAILABLE = 'run-history-unavailable';

/**
 * Persist one run entry, separating three outcomes that a bare
 * `.catch(() => null)` used to collapse into one (#7529, AGENTS.md's
 * sentinel + validate rule):
 *
 *   - written          → { run }                                (no warning key)
 *   - commission gone  → { run: null, historyWarning: null }  (honest absence)
 *   - write FAILED     → { run: null, historyWarning: {...} }  (degradation)
 *
 * The third case is the one that used to disappear: generation had already
 * started, the project existed, and the caller still got `run: null` — which
 * reads exactly like "the commission was deleted mid-fire". The commission's
 * gallery is derived from persisted run ids, so a lost write leaves a project
 * running with no history row and no rating control, with nothing anywhere
 * saying so.
 *
 * Never throws: every caller is outside the Express request lifecycle. The
 * console.error IS the scheduled path's diagnostic — it does not depend on the
 * ledger that just failed. It carries only local ids and a bounded class, never
 * names, prompts or feedback.
 */
async function persistRun(commissionId, entry) {
  try {
    return { run: await recordCommissionRun(commissionId, entry) };
  } catch (err) {
    const detail = classifyBoundedError(err, 'write-failed');
    const projectNote = entry.projectId ? ` — project ${entry.projectId} is running unrecorded` : '';
    console.error(`❌ Creative commission ${commissionId} ${entry.trigger} ${entry.status} run history write failed (${detail})${projectNote}`);
    return {
      run: null,
      historyWarning: {
        code: HISTORY_UNAVAILABLE,
        outcome: entry.status,
        trigger: entry.trigger,
        commissionId,
        projectId: entry.projectId || null,
        detail,
      },
    };
  }
}

/**
 * A scheduled cron tick. Runs outside the Express request lifecycle. A
 * confirmed deletion (ERR_NOT_FOUND), a paused commission, or a schedule that
 * became invalid since registration are honest no-ops and skip silently.
 *
 * Any OTHER pre-fire read failure — a storage timeout on the commission row
 * itself, or on its federated feedback (store.js's getCommission deliberately
 * lets that propagate rather than substitute "no feedback", so generation
 * never ignores ratings) — must not read as a quiet success. It is recorded
 * as a failed run against the commission (id + a safe classification only),
 * then RE-THROWN: eventScheduler's own contained boundary (`runEvent`) is
 * where this fire is caught, marked failed on the schedule's own history, and
 * the recurring event is rearmed for the next tick either way.
 *
 * `onlyIfLastSlotAt` is a boot catch-up's claim: a slot that ran, a schedule edit
 * or a resume since then moves `lastSlotAt`, and the catch-up does nothing.
 */
export async function runScheduledCommission(commissionId, { onlyIfLastSlotAt } = {}) {
  let commission;
  try {
    commission = await getCommission(commissionId);
  } catch (err) {
    if (err?.code === ERR_NOT_FOUND) return; // confirmed deletion — quiet no-op
    console.error(`❌ Creative commission ${commissionId} pre-fire read failed: ${err?.message || err}`);
    const { historyWarning } = await persistRun(commissionId, {
      status: 'failed',
      trigger: 'schedule',
      error: classifyBoundedError(err, 'read-failed'),
    });
    if (historyWarning) {
      // The failed-run write above ITSELF failed — nothing landed on the
      // commission's history, so these two lines are the only surviving record
      // of the outage. The joint one names the compound failure that neither
      // half states on its own; the notification is what actually reaches a
      // user who was not watching the logs at 02:00.
      console.error(`❌ Creative commission ${commissionId} pre-fire read failed AND its failure could not be recorded: ${historyWarning.detail}`);
      await surfaceCommissionHistoryLoss({ id: commissionId }, historyWarning).catch(() => {});
    }
    throw err; // propagate to eventScheduler's runEvent, which contains it
  }
  if (commission.enabled === false) return; // paused — quiet no-op

  if (!commissionRunnable(commission.schedule)) return; // schedule became invalid since registration
  if (onlyIfLastSlotAt && commission.lastSlotAt !== onlyIfLastSlotAt) return;

  // On disk before any model call, so a restart during the run leaves a trace.
  const openedAt = new Date().toISOString();
  await writeSlot(commissionId, () => ({ lastSlotAt: openedAt, openSlotAt: openedAt }));
  try {
    await fireCommission(commission, 'schedule');
  } finally {
    await closeSlot(commissionId, openedAt);
  }
}

/**
 * A user-initiated "Run Now" fire (the route's test button). Runs the SAME
 * gated fire path as a cron tick — so it's an end-to-end test of exactly what
 * the schedule will do — but deliberately skips the `enabled` and cron-validity
 * guards: a paused or half-configured commission is still testable. The
 * autonomy/budget gates stay: the downstream plan steps are gated on them in
 * `dispatchCreativeTool` anyway, so bypassing them here would only strand a
 * dead project — a skipped outcome with the reason is the honest test result.
 *
 * Throws ERR_NOT_FOUND (→404 via the route's error mapper) for an unknown id;
 * every other failure is recorded on the run history and returned as an outcome.
 */
export async function runCommissionNow(commissionId) {
  const commission = await getCommission(commissionId);
  return fireCommission(commission, 'manual');
}

// `brief.seedRefs` are catalog ingredient ids; the planner gets names and summaries. `note` says how many are gone.
async function resolveCommissionSeeds(commission) {
  const ids = commission.brief?.seedRefs || [];
  if (!ids.length) return { seeds: [], note: null };
  const [{ resolveIngredientsByIds }, { buildCastFromIngredients }] = await Promise.all([
    import('../catalog/catalogDB.js'),
    import('../creativeDirector/catalogSeed.js'),
  ]);
  const found = await resolveIngredientsByIds(ids);
  const missing = new Set(ids).size - found.length;
  return {
    seeds: buildCastFromIngredients(found.slice(0, COMMISSION_SEED_REFS_USED)),
    note: missing > 0 ? `${pluralize(missing, 'catalog entry', 'catalog entries')} of this commission no longer ${missing === 1 ? 'exists, so this run was made without it' : 'exist, so this run was made without them'}.` : null,
  };
}

const RATED_RESULT_MAX = 160;

// Each reaction with what it was about, from the ideas this machine kept of earlier runs, plus
// the notes left there without a like or dislike, which are never stored as commission feedback.
async function nameRatedResults(commission) {
  if (!commission.feedbackWindow) return commission;
  const { listEarlierSketches } = await import('../creativeSketches/store.js');
  const sketches = await listEarlierSketches(commission.id, commission.feedbackWindow);
  const about = new Map(sketches.flatMap(({ id, run_id: runId, premise }) => {
    const words = trimToClause(premise, RATED_RESULT_MAX);
    return words ? [[deterministicFeedbackId(runId), words], [deterministicFeedbackId(id), words]] : [];
  }));
  // A run that made one thing has one verdict: a reaction from while it was made and one to the finished work are one, the last.
  const alone = new Set(sketches.filter(({ run_size: size }) => size === 1).map(({ run_id: runId }) => runId));
  const feedback = (commission.feedback ?? [])
    .filter(({ runId }, index, all) => !alone.has(runId) || index === all.findLastIndex((other) => other.runId === runId))
    .map((entry) => ({ ...entry, about: about.get(entry.id) }));
  const stored = new Set(feedback.map(({ id }) => id));
  const remarks = sketches
    .map(({ id, rating, note, rated_at: at }) => ({ id: deterministicFeedbackId(id), rating, note, at }))
    .filter(({ id, rating, note }) => !rating && note && !stored.has(id))
    // A note with no date counts as the oldest.
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  // Insert by date without re-sorting the stored reactions, whose order the window already follows.
  for (const remark of remarks) {
    const later = feedback.findIndex((entry) => Date.parse(entry.at) > (remark.at ?? 0));
    feedback.splice(later < 0 ? feedback.length : later, 0, { ...remark, about: about.get(remark.id) });
  }
  return { ...commission, feedback };
}

// What the user likes and avoids in music, strongest first in whole entries, or null when the taste memory says nothing about it.
async function readMusicLikes() {
  const [{ readTasteMemory }, { renderTasteMemory }] = await Promise.all([
    import('../taste-questionnaire.js'),
    import('../../lib/digitalTwin/tasteMemory.js'),
  ]);
  const entries = (await readTasteMemory()).entries.filter(({ domain }) => domain === 'music' || domain === 'any');
  const summary = renderTasteMemory({ entries }, { maxChars: MUSIC_TASTE_RECIPE_MAX_CONTEXT, headings: { like: 'Likes:', dislike: 'Avoid:' } });
  return summary ? { summary, updatedAt: entries.map(({ updatedAt }) => updatedAt).sort().at(-1) } : null;
}

// Source reads are intentionally lazy and machine-local. The recipe receives only
// the bounded likes and dislikes (or the stated summary) and the observed rollup;
// raw Digital Twin answers, Spotify caches, and activity events never enter a
// commission record or CD project. A source read failure is treated exactly like
// absent taste data so an opted-in commission records an explicit skip instead of
// generating generically.
async function resolveMusicTasteRecipe(commission) {
  const config = commission?.targetAbility === 'music' ? commission?.brief?.musicTaste : null;
  if (!config) return null;
  const [likes, profile, observed] = await Promise.all([
    readMusicLikes().catch(() => null),
    import('../taste-questionnaire.js')
      .then(({ getTasteProfile }) => getTasteProfile())
      .catch(() => null),
    import('../twinEnrichment.js')
      .then(({ getTasteEvidence }) => getTasteEvidence())
      .catch(() => null),
  ]);
  const musicSection = profile?.sections?.find((section) => section?.id === 'music');
  return buildMusicTasteRecipe({
    commissionId: commission.id,
    config,
    stated: likes ?? {
      summary: musicSection?.summary || null,
      lastSessionAt: profile?.lastSessionAt || null,
    },
    observed,
    feedback: commission.feedback,
    feedbackWindow: commission.feedbackWindow,
    recentRuns: commission.runs,
  });
}

/**
 * The shared fire core. Never throws (callers may be outside the Express
 * request lifecycle — a throw would crash Node). Re-reads the creative autonomy
 * config every fire; gates on execute-mode + budget; then mints a
 * directive-driven CD project and nudges the advance loop (which runs each plan
 * step through the gated `dispatchCreativeTool`). Every path except a scheduled
 * tick whose sketch set is still being written records a run (tagged with its
 * trigger). Every path returns an outcome:
 *   { status: 'started', projectId, run }
 *   { status: 'completed', reason, rendering, sketchIds, run } for a sketch set, `rendering` while something is still being made
 *   { status: 'skipped', reason, run }
 *   { status: 'failed',  error, run }
 */
async function fireCommission(commission, trigger) {
  const commissionId = commission.id;
  // Hoisted so a throw AFTER createProject succeeded (e.g. the advance kick)
  // still reports the minted project on the failed run/outcome — otherwise a
  // manual caller sees a bare failure, can't find the orphaned CD project, and
  // a retry mints a duplicate.
  let startedProjectId = null;
  let startedTasteRecipe = null;
  let startedMusicGeneration = null;
  // Every degraded ledger write raises the SAME persisted notification, whatever
  // the trigger. A cron tick has no HTTP response to carry `historyWarning` home
  // in, so without this the unattended case — the one this fix is actually about
  // — would be a console line nobody reads. Manual callers get both.
  const outcome = async (base, persisted) => {
    // .catch: fireCommission promises its callers an outcome and never a throw,
    // and one of them is a cron tick outside the request lifecycle where an
    // escaping rejection kills the process.
    if (persisted.historyWarning) await surfaceCommissionHistoryLoss(commission, persisted.historyWarning).catch(() => {});
    return { ...base, ...persisted };
  };
  const skipBecause = async (reason) => {
    const persisted = await persistRun(commissionId, { status: 'skipped', reason, trigger });
    // The store counts a repeat on the previous row, so a streak announces once.
    // A manual skip is already answered on screen.
    if (trigger === 'schedule' && persisted.run && !(persisted.run.skippedCount > 1)) {
      await surfaceCommissionBlocked(commission, persisted.run).catch(() => {});
    }
    return outcome({ status: 'skipped', reason }, persisted);
  };
  const skip = (code) => skipBecause(commissionSkipReason(code));
  // A run that failed before it made a project has nothing else to announce it, so the
  // first one of a streak does.
  const fail = async (error, entry = {}) => {
    const persisted = await persistRun(commissionId, { status: 'failed', error, trigger, ...entry });
    if (trigger === 'schedule' && persisted.run && !entry.projectId && commission.runs?.at(-1)?.status !== 'failed') {
      await surfaceCommissionBlocked(commission, persisted.run).catch(() => {});
    }
    const { projectId, sketchIds } = entry;
    return outcome({ status: 'failed', error, ...(sketchIds ? { sketchIds } : { projectId }) }, persisted);
  };
  try {
    // Gate on creative autonomy mode + daily cos budget BEFORE spawning anything
    // (the planner is itself an LLM call) — honors "off ⇒ no generation" and the
    // no-cold-LLM policy. Both reads FAIL CLOSED: if governance state can't be
    // verified we skip rather than launch a paid planner on a permissive default.
    const [{ loadState }, { getCreativeAutonomyMode }, { getDomainBudgetStatus, recordDomainUsage }] = await Promise.all([
      import('../cos/cosState.js'),
      import('../../lib/domainAutonomy.js'),
      import('../domainUsage.js'),
    ]);
    const state = await loadState().catch(() => null);
    if (!state) return skip('governance-unavailable');
    const mode = getCreativeAutonomyMode(state.config);
    if (mode !== 'execute') return skip(`autonomy-${mode}`);
    const budget = await getDomainBudgetStatus('cos').catch(() => null);
    if (!budget) return skip('budget-unavailable');
    if (!budget.withinBudget) return skip('budget');

    if (commission.sketchSet) {
      const { runSketchSet } = await import('../creativeSketches/sketchSet.js');
      const { runId, sketchIds, status, reason, rendering, note, busy } = await runSketchSet({ commission, charge: () => recordDomainUsage('cos', { actions: 1 }) });
      // The set being written answers this tick, so nothing is blocked.
      if (busy && trigger === 'schedule') return { status, reason, run: null };
      if (status === 'skipped') return skipBecause(reason);
      if (status === 'failed') return fail(reason, { id: runId, sketchIds });
      return outcome({ status, reason, rendering, sketchIds }, await persistRun(commissionId, { id: runId, status, reason, note, trigger, sketchIds }));
    }

    // Resolve the output-type adapter (#2769). Every supported type (video,
    // image, music, music-video, series) has one; an unknown ability (a
    // hand-edited or forward-version record the store sanitizer couldn't clamp)
    // is skipped rather than mis-generated as a video.
    const abilityAdapter = getAbilityAdapter(commission.targetAbility);
    if (!abilityAdapter) return skip('unknown-ability');

    const { stageProviderProblem } = await import('../creativeDirector/agentBridge.js');
    const providerProblem = await stageProviderProblem('plan', { commissionId, directive: { constraints: { targetAbility: commission.targetAbility } } });
    if (providerProblem) return skipBecause(providerProblem);

    const tasteResult = await resolveMusicTasteRecipe(commission);
    if (tasteResult?.status === 'unavailable') return skip(tasteResult.reason);
    startedTasteRecipe = tasteResult?.recipe || null;
    if (commission.targetAbility === 'music' || commission.targetAbility === 'music-video') {
      const { resolveMusicEngineSelection } = await import('../musicEngineCatalog.js');
      const engineResult = await resolveMusicEngineSelection({
        engineId: startedTasteRecipe && commission.brief.musicTaste.musicEngineId,
        modelId: startedTasteRecipe && commission.brief.musicTaste.musicModelId,
        seconds: commission.generation.lengthSeconds,
      }).catch(() => ({ status: 'unavailable', reason: 'music-engine-unavailable' }));
      if (engineResult.status !== 'ready') return skip(engineResult.reason);
      // Without a taste recipe the length can still be the planner's, so the audio step chooses the engine (creative/tools/media.js).
      if (startedTasteRecipe) startedMusicGeneration = engineResult.selection;
    }

    // Structured visual planners charge their model call directly; other planners
    // are accounted by completeAgent. Never pre-charge either one here.
    const [
      { createProject }, { advanceAfterPlanStepSettled }, { defaultVideoModelId },
      { composeCommissionStyleSpec, missingLookNote, resolveCommissionStyleSource },
    ] = await Promise.all([
      import('../creativeDirector/local.js'),
      import('../creativeDirector/planAdvance.js'),
      import('../videoGen/local.js'),
      import('./styleSource.js'),
    ]);

    const settings = (commission.targetAbility === 'video' || commission.targetAbility === 'music-video')
      ? await getSettings().catch(() => ({}))
      : {};
    const requestedVideoMode = commission.generation?.videoMode === 'auto'
      ? null : commission.generation?.videoMode;
    const effectiveVideoMode = (commission.targetAbility === 'video' || commission.targetAbility === 'music-video')
      ? resolveVideoMode(requestedVideoMode, settings, { target: RENDER_TARGET.CREATIVE_AGENT })
      : VIDEO_GEN_MODE.LOCAL;
    // A generated opening frame selects the image-to-video route.
    const formatIssue = videoFormatIssue(effectiveVideoMode, commission.generation?.aspectRatio || '16:9', {
      textOnly: !commission.brief?.production?.openingFrame, modelId: effectiveVideoMode === requestedVideoMode ? commission.generation.videoModelId : null,
    });
    if (formatIssue) return skipBecause(formatIssue);
    const effectiveVideoModelId = effectiveVideoMode === VIDEO_GEN_MODE.LOCAL
      ? renderTargetDefaults(settings, RENDER_TARGET.CREATIVE_AGENT).videoModel
      : null;
    // The configured universe / mood board is the art-direction base for both
    // the planner (via the goal) and the treatment/evaluation stages (via the
    // project styleSpec). Resolved per fire so edits to the universe or board
    // reach the next run.
    const styleSource = await resolveCommissionStyleSource(commission);
    const commissionProduction = commission.brief?.production
      ? await (await loadLateBoundService('commissionProduction')).resolveCommissionProduction(commission, styleSource) : null;
    const { seeds, note: missingSeeds } = await resolveCommissionSeeds(commission);
    // `renderPrompt` belongs to the run, not to the project's directive.
    const { renderPrompt, ...directive } = buildCommissionDirective(await nameRatedResults(commission), {
      styleSource,
      seeds,
      tasteRecipe: startedTasteRecipe,
      defaultVideoModelId,
      effectiveVideoMode,
      effectiveVideoModelId,
    });
    // createProject prefixes "Creative Director: " (19 chars) before a
    // mediaCollections name capped at 80, so cap our derived name at 61 — a long
    // commission name would otherwise fail the collection create on every run.
    const dateSuffix = ` — ${new Date().toISOString().slice(0, 10)}`; // 13 chars
    const maxBase = 61 - dateSuffix.length;
    const baseName = commission.name.length > maxBase
      ? `${commission.name.slice(0, maxBase - 1)}…`
      : commission.name;
    // Per-ability project params (#2769): each output type maps its generation
    // knobs onto createProject's render settings. Non-video types pass harmless
    // geometry defaults (the planner only forces that geometry onto video render
    // steps) and let their directive drive the non-video tools.
    const projectParams = abilityAdapter.buildProjectParams(commission, { defaultVideoModelId });
    // Every run of this job files into one collection named for the job, not
    // a new dated collection per fire.
    const { findOrCreateCommissionCollection } = await import('../mediaCollections.js');
    const collection = await findOrCreateCommissionCollection({ commissionId, commissionName: commission.name });
    const project = await createProject({
      name: `${baseName}${dateSuffix}`,
      collectionId: collection.id,
      ...projectParams,
      ...(commissionProduction ? { commissionProduction } : {}),
      styleSpec: composeCommissionStyleSpec(commission.brief?.styleSpec, styleSource),
      // The style source's reference images as data, not just served paths in
      // the styleSpec text: scene evaluation attaches them to its vision call
      // and local image renders condition on them (#8724).
      styleReferenceImages: styleSource?.images,
      directive,
      // The back-pointer, NOT a copy of the commission's provider pin. agentBridge
      // resolves that pin live from this id at every dispatch, so an edit to the
      // commission reaches a project already in flight; a snapshot written here
      // would freeze the provider for the life of the project. It is also how
      // pause/delete finds this project in order to stop it.
      commissionId,
    });

    startedProjectId = project.id;
    const persisted = await persistRun(commissionId, {
      status: 'started',
      trigger,
      projectId: project.id,
      promptUsed: directive.goal,
      note: [missingLookNote(styleSource), missingSeeds].filter(Boolean).join(' ') || null,
      ...(renderPrompt ? { renderPrompt } : {}),
      ...(startedTasteRecipe ? { tasteRecipe: startedTasteRecipe } : {}),
      ...(startedMusicGeneration ? { musicGeneration: startedMusicGeneration } : {}),
    });
    const { run } = persisted;
    // A taste-aware audio enqueue resolves its authoritative prompt/renderer
    // from this local run. If the write failed, advancing would make that lookup
    // look legitimately absent and silently release planner defaults instead.
    if (startedTasteRecipe && !run) throw new Error('This run could not be saved, so its track was not made. Run the commission again.');

    // Kick the planner → plan → execute loop. Fire-and-forget within this
    // try/catch (already outside the request lifecycle).
    await advanceAfterPlanStepSettled(project.id);
    // The project IS running and its id is authoritative — the warning says only
    // that this fire's bookkeeping was lost, so a caller reports degraded history
    // instead of promising the render will appear in the commission's gallery.
    return outcome({ status: 'started', projectId: project.id }, persisted);
  } catch (err) {
    const error = err?.message || String(err);
    if (err?.status >= 400 && err.status < 500) console.log(`⏭️ Creative commission ${commissionId} ${trigger} fire refused: ${error}`);
    else console.error(`❌ Creative commission ${commissionId} ${trigger} fire failed: ${error}`);
    return fail(error, {
      projectId: startedProjectId,
      ...(startedTasteRecipe ? { tasteRecipe: startedTasteRecipe } : {}),
      ...(startedMusicGeneration ? { musicGeneration: startedMusicGeneration } : {}),
    });
  }
}
