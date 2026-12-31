/** Opt-in scheduled and manual Stitch browser Starts, with exact identity/mode checks and a durable single-attempt fence. */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createMutex } from '../../lib/asyncMutex.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { isMaintenanceHold } from '../../lib/maintenanceAdmission.js';
import { admittedRenderMap } from '../renderActivity.js';
import { ServerError } from '../../lib/http/serverError.js';
import { getOriginInfo } from '../../lib/gitRemote.js';
import { githubApiHost } from '../../lib/workTracker.js';
import { resolveInstanceFeature } from '../../lib/instanceFeatureRegistry.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { dispatchWithSettingsSnapshot, settingsEvents } from '../settings.js';
import { getAppById, getActiveApps } from '../apps.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { resolveStitchAuth, STITCH_FEATURE_ID } from '../portosMetrics/stitchReporting.js';
import { getHealthStatus } from '../browserService.js';
import { createStitchBrowserStore } from './store.js';
import { discoverStitchLoops, discoverStitchRoster, isStitchRuntimeReady, readStitchAttempt, readStitchMetadata, switchStitchNativeToSuggestions } from './cli.js';
import { withStitchBrowser, createStitchBrowserSession, findStitchWorkspaceUrl, parseStitchOverviewUrl } from './browser.js';
import { DEFAULT_STITCH_EVALUATION_POLICY, STITCH_EVALUATION_MAX_INSIGHTS, STITCH_EVALUATION_MAX_COHORT_BYTES, stitchEvaluationFingerprint, validateStitchEvaluationOutput, stitchRiskAllowed } from '../../lib/stitchEvaluationPolicy.js';
import { scrubSecretTokens } from '../../lib/secretText.js';
import { applyVisibleEvaluationRanks } from './evaluationMetadata.js';
import { screenSelectedStitchPlans } from './selectedPlanScreening.js';
import { cosEvents } from '../cos/cosEvents.js';
import { isUserOriginRequest } from '../taskScheduleConstants.js';
import { STITCH_EVALUATION_TASK_TYPE } from '../../lib/stitchEvaluationTypes.js';

const CHECK_MS = 60_000;
const BROWSER_VISIT_GAP_MS = 60_000;
const SAME_LOOP_VISIT_GAP_MS = 5_000;
// Task creation may be asynchronous after Start. Two read-only checks,
// spaced 15s then another 45s, never reload or repeat the Start.
const CONFIRMATION_RECHECK_GAPS_MS = [15_000, 45_000];
const EVALUATION_COOLDOWN_MS = 120 * CHECK_MS;
const RANK_PREPARATION_TTL_MS = 30 * CHECK_MS;
const MAX_READY_PREPARATIONS = 32;
const waitForBrowserGap = (ms, signal) => delay(ms, undefined, { signal });
const HISTORY_LIMIT = 24;
const matches = (entry, { appId, loopId }) => entry.appId === appId && entry.loopId === loopId;
const sameRepo = (a, b) => a.repository.toLowerCase() === b.repository.toLowerCase();
const problem = (message, code = 'STITCH_BROWSER_BLOCKED', status = 409) => new ServerError(message, { code, status });
const checkoutUnavailable = 'Could not read this managed app’s Git checkout. Check its repository path in Edit app and try again.';
const reasons = {
  'cli-unavailable': 'Stitch CLI could not read the workspace. Check the CLI sign-in and try again.',
  'cli-runtime-required': 'Prepare the existing Stitch CLI from the Stitch setup card first.',
  'cli-login-required': 'Configure a Stitch CLI sign-in or credential using the Stitch setup card first.',
  'cli-network-error': 'Stitch CLI could not reach the official service. Check network connectivity and Stitch service status before retrying.',
  'cli-rate-limited': 'Stitch rate-limited this check.',
  'browser-rate-limited': 'Stitch web navigation was rate-limited.',
  'cli-unverified': 'Stitch CLI returned unrecognized metadata. No Start was attempted.',
  'native-mode-changed': 'Stitch native mode changed since discovery. Refresh before trying again.',
  'native-mode-unconfirmed': 'Stitch did not confirm Suggestions mode. Refresh discovery before trying again.',
  'native-mode-unverified': 'Stitch did not return a recognized native autonomy mode.',
  'workspace-unverified': 'Stitch workspace does not prove a single connected repository matching this managed app.',
  'loop-unverified': 'Stitch loop identity or name does not match the saved configuration.',
  'recommendations-unverified': 'Stitch recommendations were incomplete, mismatched, or ambiguous; no Start was attempted.',
  'browser-layout-unverified': 'Stitch web layout not recognized. Inspect the official UI before retrying.',
  'browser-login-or-redirect': 'Sign in to the official Stitch site in PortOS Browser; unexpected navigation was refused.',
  'browser-workspace-unverified': 'Visible Stitch workspace/repository identity could not be verified.',
  'browser-loop-unverified': 'Visible Stitch loop identity could not be verified.',
  'browser-insight-unverified': 'Visible Stitch insight identity could not be verified.',
  'browser-recommended-unverified': 'There was not exactly one visible rank-A recommended solution matching Stitch metadata.',
  'browser-start-unavailable': 'The exact recommended solution Start control is unavailable.',
  'browser-confirmation-unverified': 'An unexpected dialog was visible. Inspect Stitch manually; no additional control was clicked.',
};
const sameCandidate = (a, b) => a && b && ['itemId', 'insightId', 'insightTitle', 'solutionTitle'].every(k => a[k] === b[k]);
const nowIso = now => new Date(now()).toISOString();
// The final recorded outcome may be much later than the start of a cohort.
// A newer attempt or reserved Start protects the cadence after a crash before
// its outcome was recorded; no receipt is required for a never-run loop.
const lastCheckAt = entry => Math.max(0, ...[entry.lastAttemptAt, entry.lastResult?.at, entry.lastStart?.at]
  .filter(Boolean).map(at => Date.parse(at)));
const automaticHoldUntil = entries => Math.max(0, ...entries.map(entry => entry.rateLimitUntil ? Date.parse(entry.rateLimitUntil) : 0));
// The final report (including a held/invalid/uncertain completion) is
// the batch's cadence anchor, not the queued provider task's start time.
const lastEvaluationAt = app => Math.max(0, ...[app.lastResult, ...(app.reports || [])].filter(Boolean).map(report => Date.parse(report.at)));
const evaluationDeferred = (reason, until) => ({ skip: { reason, recordExecution: false, ...(until ? { until: new Date(until).toISOString() } : {}) } });
const safeFailure = (error, phase, evaluation = false) => {
  const reason = error?.stitchReason;
  if (evaluation && reason === 'browser-recommended-unverified') return 'The exact selected assessment rank and title could not be verified in Stitch. Inspect the insight’s Solutions view.';
  if (Object.hasOwn(reasons, reason)) return reasons[reason];
  // Only messages from this module's deliberate, bounded admission problems
  // are meaningful. Never expose raw Playwright, CLI, URL or subprocess logs.
  if (error instanceof ServerError && ['STITCH_BROWSER_BLOCKED', 'STITCH_BROWSER_NOT_FOUND'].includes(error.code)) return error.message;
  if (phase === 'metadata') return 'The current Stitch metadata could not be read or verified. Check the CLI sign-in and the insight’s current assessments.';
  if (phase === 'browser') return error?.name === 'TimeoutError'
    ? 'The browser timed out while verifying the selected Stitch navigation or control. Check PortOS Browser and the insight’s Solutions view.'
    : 'PortOS Browser could not complete the selected Stitch navigation or control check. Check its connection and the insight’s Solutions view.';
  if (phase === 'confirmation') return 'Stitch task creation could not be verified. Inspect the existing attempt before retrying.';
  if (phase === 'cohort') return 'The complete app cohort or current authority could not be verified. Refresh discovery and retry.';
  return 'The local Stitch configuration or receipt could not be verified. Refresh the app before retrying.';
};
const boundedDeliveryReason = message => scrubSecretTokens(message).slice(0, 300);
const NOT_CHECKED_AFTER_HOLD = 'Not checked because a preceding selected assessment was held or uncertain. No Start was attempted for this assessment.';
const getFeature = () => isInstanceFeatureEnabled(STITCH_FEATURE_ID);
const defaultNotify = () => import('../socketIo.js').then(({ emitToOperators }) => emitToOperators('stitch-browser:changed', {}));

const ROSTER_REPO_CONCURRENCY = 4;

// Stitch work persists beyond the evaluator's model process, including quiet
// gaps between verified Starts and detached visible-rank preparation. Use the
// same maintenance journal admission and activity inspector as detached renders.
const stitchActivity = admittedRenderMap('stitch-browser', { noun: 'Stitch operation', link: () => '/apps/stitch' });
export function reserveStitchActivity(activity = stitchActivity) {
  const key = randomUUID();
  activity.set(key, true);
  const release = () => activity.release(key);
  release.run = fn => activity.run(key, fn);
  return release;
}
const noopRelease = async () => {};
const maintenanceDetail = 'PortOS is draining for maintenance. Wait for the update to finish before running Stitch again.';


async function resolveRepository(appId, preloadedApp, { getApp = getAppById, readOrigin = getOriginInfo } = {}) {
  const app = preloadedApp && typeof preloadedApp === 'object'
    && Object.hasOwn(preloadedApp, 'repoPath') && Object.hasOwn(preloadedApp, 'archived')
    ? preloadedApp
    : await getApp(appId);
  if (!app || app.archived || !app.repoPath) return null;
  const origin = await readOrigin(app.repoPath).catch(() => { throw problem(checkoutUnavailable); });
  if (githubApiHost(origin?.host) !== 'github.com' || !origin.fullName || !origin.repo) return null;
  return { repository: origin.fullName, repoSlug: origin.repo.toLowerCase() };
}

// Dependency injection keeps tests at the real admission boundary without
// using the operator's browser, CLI sign-in, or managed checkout.
export function createStitchBrowserAutomation({ store = createStitchBrowserStore(), feature = getFeature, getApp = getAppById, readOrigin = getOriginInfo, repo = (appId, preloadedApp) => resolveRepository(appId, preloadedApp, { getApp, readOrigin }),
  readMetadata = readStitchMetadata, readAttempt = readStitchAttempt, browser = withStitchBrowser, health = getHealthStatus, cliAuth = async () => (await resolveStitchAuth()).source,
  notify = defaultNotify, now = Date.now, sleep = waitForBrowserGap, createBrowserSession = createStitchBrowserSession, runtimeReady = isStitchRuntimeReady, discover = discoverStitchLoops, discoverRoster = discoverStitchRoster, resolveWorkspaceUrl = findStitchWorkspaceUrl, switchNative = switchStitchNativeToSuggestions, nativeDispatch = dispatchWithSettingsSnapshot, activeApps = getActiveApps, instanceId = getInstanceId, screenSelectedPlans = screenSelectedStitchPlans, wakeEvaluation = () => cosEvents.emit('stitch:evaluation-prepared'), modelBusy = async () => false, manualPending = async () => true, repoConcurrency = ROSTER_REPO_CONCURRENCY, beginOperation = reserveStitchActivity } = {}) {
  let running = null;
  let evaluationActive = null;
  // The scheduler must not await the minute-spaced browser visits. Ready
  // snapshots are one-use, local, bounded and never a grant to start work.
  let rankPreparation = null;
  const readyPreparations = new Map();
  const manualHandoffs = new Map();
  let switchingNative = null;
  let timer = null;
  let checking = false;
  let rosterRead = null;
  let nextBrowserVisitAt = 0;
  let nextSameLoopVisitAt = 0;
  let pacing = null;
  // Ephemeral one-time discovery evidence, bounded and scoped to the exact
  // current workspace, repository, path and verified loop roster. No disk state
  // or new authority is created until an operator explicitly saves settings.
  const verifiedUrls = new Map();
  const URL_PROOF_MS = 15 * CHECK_MS;
  const urlProofKey = (appId, workspaceId, repository, workspaceSlug, browserRepoSlug) =>
    JSON.stringify([appId, workspaceId, repository.toLowerCase(), workspaceSlug, browserRepoSlug]);
  const pruneUrls = () => {
    for (const [key, proof] of verifiedUrls) if (now() - proof.at > URL_PROOF_MS) verifiedUrls.delete(key);
    while (verifiedUrls.size > 128) verifiedUrls.delete(verifiedUrls.keys().next().value);
  };
  const hasVerifiedUrl = (target, config, identity) => {
    pruneUrls();
    const proof = verifiedUrls.get(urlProofKey(target.appId, config.workspaceId, identity.repository, config.workspaceSlug, config.browserRepoSlug));
    return proof?.loops.some(loop => loop.loopId === target.loopId && loop.loopName === config.loopName) === true;
  };
  const savedBinding = (entry, config, identity) => entry.workspaceId === config.workspaceId && sameRepo(entry, identity)
    && entry.workspaceSlug === config.workspaceSlug && entry.repoSlug === config.browserRepoSlug;
  const withGrant = createMutex();
  const changed = () => Promise.resolve().then(notify).catch(() => {});
  const getEntry = async target => (await store.read()).entries.find(entry => matches(entry, target));
  const allRecords = state => [...state.entries, ...(state.receipts || [])];
  const evaluationFor = (state, appId) => (state.evaluationApps || []).find(app => app.appId === appId);
  const evaluationMode = (state, appId, identity) => (state.evaluationApps || []).some(app => app.mode === 'evaluate' && (app.appId === appId || identity && sameRepo(app, identity)));
  const allHolds = state => automaticHoldUntil([...allRecords(state), ...(state.evaluationApps || [])]);
  const replace = (target, fn) => store.update(state => ({ ...state, entries: state.entries.map(entry => matches(entry, target) ? fn(entry) : entry) }));
  const reportAfterInterruption = report => report?.outcome === 'running' ? { ...report, outcome: 'held',
    message: 'Evaluation delivery was interrupted. Review exact loop attempt history before running again.',
    ...(report.decisions ? { decisions: report.decisions.map(decision => decision.outcome === 'selected' ? { ...decision, outcome: 'held', deliveryReason: 'Evaluation delivery was interrupted before a final outcome was recorded. Inspect any existing attempt receipt.' } : decision) } : {}) } : report;
  const visibleEvaluationApp = app => evaluationActive?.appId === app.appId || app.lastResult?.outcome !== 'running' ? app : { ...app,
    lastResult: reportAfterInterruption(app.lastResult), lastDecisions: app.lastDecisions.map(decision => decision.outcome === 'selected' ? { ...decision, outcome: 'held', deliveryReason: 'Evaluation delivery was interrupted before a final outcome was recorded. Inspect any existing attempt receipt.' } : decision),
    reports: (app.reports || []).map(reportAfterInterruption) };
  async function status() {
    const [state, featureEnabled, browserHealth, source, installed] = await Promise.all([
      store.read(), feature(), health().catch(() => ({ connected: false })), cliAuth(), runtimeReady(),
    ]);
    const blockedUntil = allHolds(state);
    return { featureEnabled, browser: { connected: browserHealth?.connected === true }, cli: { signedIn: source !== 'none', authSource: source, runtimeReady: installed }, entries: state.entries, evaluationApps: (state.evaluationApps || []).map(visibleEvaluationApp), running: running ? [running] : evaluationActive ? [{ appId: evaluationActive.appId, loopId: 'evaluation' }] : [],
      automaticRateLimitUntil: blockedUntil > now() ? new Date(blockedUntil).toISOString() : null };

  }
  async function saveEvaluation({ appId }, config) {
    const identity = await repo(appId);
    const ownerInstanceId = await instanceId();
    if (!identity || !ownerInstanceId || ownerInstanceId === UNKNOWN_INSTANCE_ID) throw problem('Managed app identity is unavailable.');
    const prior = evaluationFor(await store.read(), appId);
    const bindings = config.bindings.map(binding => ({ workspaceId: binding.workspaceId, workspaceSlug: binding.workspaceSlug, repoSlug: binding.browserRepoSlug }))
      .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
    if (new Set(bindings.map(binding => binding.workspaceId)).size !== bindings.length) throw problem('Workspace bindings must be unique.');
    const bindingMatches = (a, b) => a.workspaceId === b.workspaceId && a.workspaceSlug === b.workspaceSlug && a.repoSlug === b.repoSlug;
    const sameBindings = prior && bindings.length === prior.bindings.length && bindings.every(binding => prior.bindings.some(saved => bindingMatches(saved, binding)));
    const policy = config.mode === 'direct' ? prior?.policy || DEFAULT_STITCH_EVALUATION_POLICY : config.policy || prior?.policy || DEFAULT_STITCH_EVALUATION_POLICY;
    const revocationOnly = config.mode === 'direct' || (prior?.mode === 'evaluate' && config.dryRun && sameBindings && prior.policy === policy);
    if (!revocationOnly) {
      if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
      const { workspaces } = await discover(identity);
      if (!workspaces.length || workspaces.length !== bindings.length || workspaces.some(workspace => !Array.isArray(workspace.loops)
        || !sameRepo(workspace, identity) || !bindings.some(binding => binding.workspaceId === workspace.workspaceId))) throw problem('Find and verify every current Stitch workspace before saving app evaluation.');
      pruneUrls();
      for (const binding of bindings) {
        const verified = verifiedUrls.get(urlProofKey(appId, binding.workspaceId, identity.repository, binding.workspaceSlug, binding.repoSlug));
        if (!verified && !prior?.bindings.some(saved => bindingMatches(saved, binding))) throw problem('Find and verify each workspace browser URL before saving app evaluation.');
      }
    }
    await withGrant(() => store.update(state => {
      const current = evaluationFor(state, appId);
      if ((current?.revision ?? 0) !== (prior?.revision ?? 0)) throw problem('App mode changed; reload before saving.');
      if (current && (!sameRepo(current, identity) || (current.ownerInstanceId !== ownerInstanceId && config.mode === 'evaluate'))) throw problem('The saved evaluator belongs to another repository or installation.');
      if (config.mode === 'evaluate' && ((state.evaluationApps || []).some(app => app.appId !== appId && sameRepo(app, identity) && app.mode === 'evaluate') || allRecords(state).some(entry => sameRepo(entry, identity) && (entry.appId !== appId || entry.ownerInstanceId !== ownerInstanceId)))) throw problem('Existing loop authority belongs to another PortOS installation.');
      const next = { lastResult: null, lastDecisions: [], reports: [], ...current, appId, ...identity, repository: identity.repository,
        mode: config.mode, policy, dryRun: config.mode === 'direct' || config.dryRun, bindings: config.mode === 'direct' ? current?.bindings || [] : bindings,
        ownerInstanceId, revision: (current?.revision || 0) + 1 };
      delete next.repoSlug;
      return { ...state, evaluationApps: [...(state.evaluationApps || []).filter(app => app.appId !== appId), next] };
    }));
    if (pacing?.target?.appId === appId) pacing.controller.abort();
    await changed();
    await reconcile();
    return status();
  }
  async function save(target, config) {
    const identity = await repo(target.appId);
    const ownerInstanceId = await instanceId();
    if (!ownerInstanceId || ownerInstanceId === UNKNOWN_INSTANCE_ID) throw problem('This PortOS installation identity is not ready.');
    if (!identity) throw problem('A non-archived managed GitHub.com repository is required.');
    const { browserRepoSlug, ...savedConfig } = config;
    const aliased = browserRepoSlug !== undefined && browserRepoSlug !== identity.repoSlug;
    let verifiedSavedAliasLoop = false;
    if (aliased && !hasVerifiedUrl(target, config, identity)) {
      const current = await store.read();
      const existing = allRecords(current).find(entry => matches(entry, target));
      if (!existing && allRecords(current).some(entry => savedBinding(entry, config, identity))) {
        // Existing exact verified path can be reused across sibling loops,
        // but verify the selected current CLI loop before the first local save.
        if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
        try {
          const { workspaces } = await discover(identity);
          verifiedSavedAliasLoop = workspaces.some(workspace => workspace.workspaceId === config.workspaceId && sameRepo(workspace, identity)
            && workspace.loops.some(loop => loop.loopId === target.loopId && loop.loopName === config.loopName));
        } catch (error) {
          throw problem(reasons[error?.stitchReason] || 'Could not verify this loop on the saved browser workspace. Refresh discovery and try again.');
        }
      }
    }
    await withGrant(() => store.update(state => {
      const prior = state.entries.find(entry => matches(entry, target));
      const tombstone = (state.receipts || []).find(receipt => matches(receipt, target));
      const existing = prior || tombstone;
      if (evaluationMode(state, target.appId, identity) && config.enabled && !config.dryRun) throw problem('This repository uses app-level CoS evaluation. Direct live automation cannot be enabled.');
      if (switchingNative && switchingNative.workspaceId === config.workspaceId && switchingNative.loopId === target.loopId
        && config.enabled && !config.dryRun) throw problem('Wait for the native mode change to finish before enabling live automation.');
      if (existing && (existing.workspaceId !== config.workspaceId || existing.workspaceSlug !== config.workspaceSlug
        || browserRepoSlug !== undefined && existing.repoSlug !== browserRepoSlug || !sameRepo(existing, identity))) {
        throw problem('The existing loop identity is retained for Start deduplication. Configure another loop for a different workspace or repository.');
      }
      if (!existing && aliased && !hasVerifiedUrl(target, config, identity)
        && !(verifiedSavedAliasLoop && allRecords(state).some(entry => savedBinding(entry, config, identity)))) {
        throw problem('Find and verify the browser workspace URL before using a repository alias.');
      }
      if (allRecords(state).some(entry => !matches(entry, target) && entry.workspaceId === config.workspaceId && entry.loopId === target.loopId)) {
        throw problem('This Stitch workspace and loop are already configured on another app.');
      }
      if (existing && existing.ownerInstanceId !== ownerInstanceId && config.enabled) throw problem('This loop was configured on a different PortOS installation. Disable it there and save it disabled here before re-enabling.');
      const { removedAt: _removedAt, ...restored } = existing || {};
      const next = { nativeMode: null, lastResult: null, lastAttemptAt: null, lastStart: null, startedIds: [], history: [], ...restored,
        ...target, ...identity, ...savedConfig, repoSlug: existing?.repoSlug ?? browserRepoSlug ?? identity.repoSlug, ownerInstanceId, revision: (existing?.revision ?? 0) + 1 };
      return { ...state, entries: [...state.entries.filter(entry => !matches(entry, target)), next],
        receipts: (state.receipts || []).filter(receipt => !matches(receipt, target)) };
    }));
    if (pacing && matches(pacing.target, target)) pacing.controller.abort();
    await changed();
    await reconcile();
    return status();
  }
  async function remove(target) {
    const ownerInstanceId = await instanceId();
    if (!ownerInstanceId || ownerInstanceId === UNKNOWN_INSTANCE_ID) throw problem('This PortOS installation identity is not ready.');
    if (running && matches(running, target)) throw problem('This Stitch loop is currently running. Wait for it to finish before removing it.');
    if (evaluationActive?.appId === target.appId) throw problem('An app evaluation is currently running for this app. Wait for it to finish before removing a saved loop.');
    await withGrant(() => store.update(state => {
      if (running && matches(running, target)) throw problem('This Stitch loop is currently running. Wait for it to finish before removing it.');
      if (evaluationActive?.appId === target.appId) throw problem('An app evaluation is currently running for this app. Wait for it to finish before removing a saved loop.');
      const prior = state.entries.find(entry => matches(entry, target));
      if (!prior) throw problem('Saved Stitch loop was not found.', 'STITCH_BROWSER_NOT_FOUND', 404);
      if (prior.ownerInstanceId !== ownerInstanceId) throw problem('This loop was configured on a different PortOS installation. Disable it there and save it disabled here before removing it.');
      if (prior.lastStart?.state === 'pending') throw problem('This loop has a pending Start awaiting Stitch confirmation and cannot be removed yet.');
      if (prior.rateLimitUntil && Date.parse(prior.rateLimitUntil) > now()) throw problem('This loop holds an active rate-limit cooldown and cannot be removed until the cooldown expires.');
      // Revoke visible registration while retaining durable Start receipts,
      // audit history, rate-limit holds, and verified identity fencing.
      const { enabled: _enabled, dryRun: _dryRun, intervalMinutes: _intervalMinutes, ...receiptFields } = prior;
      const receipt = { ...receiptFields, removedAt: nowIso(now) };
      return {
        ...state,
        entries: state.entries.filter(entry => !matches(entry, target)),
        receipts: [...(state.receipts || []).filter(item => !matches(item, target)), receipt],
      };
    }));
    if (pacing && matches(pacing.target, target)) pacing.controller.abort();
    await changed();
    await reconcile();
    return status();
  }
  async function note(target, outcome, message, itemId, nativeMode, rateLimitUntil) {
    const event = { at: nowIso(now), outcome, message, ...(itemId ? { itemId } : {}) };
    await replace(target, entry => ({ ...entry, lastResult: event, ...(nativeMode ? { nativeMode } : {}),
      ...(rateLimitUntil && (!entry.rateLimitUntil || Date.parse(rateLimitUntil) > Date.parse(entry.rateLimitUntil)) ? { rateLimitUntil } : {}),
      history: [event, ...entry.history].slice(0, HISTORY_LIMIT) }));
    await changed();
  }
  async function checkAuthority(initial, dryRun, evaluation = null) {
    const state = await store.read();
    const current = state.entries.find(entry => matches(entry, initial));
    const identity = await repo(initial.appId);
    const owner = await instanceId();
    if (owner !== initial.ownerInstanceId || owner === UNKNOWN_INSTANCE_ID) throw problem('This loop belongs to another PortOS installation; Start was refused.');
    const appGrant = evaluationFor(state, initial.appId);
    const authorized = evaluation ? appGrant?.mode === 'evaluate' && appGrant.revision === evaluation.revision && appGrant.policy === evaluation.policy
      && appGrant.ownerInstanceId === owner && sameRepo(appGrant, initial) && (dryRun || !appGrant.dryRun)
      : !evaluationMode(state, initial.appId, initial) && (dryRun || current?.enabled && !current.dryRun);
    if (!await feature() || !current || current.revision !== initial.revision || !identity || !sameRepo(identity, initial) || !authorized) throw problem('Feature, app identity or saved loop settings changed; Start was refused.');
    return current;
  }
  // A new scratch page/loop begins only after the long quiet gap. A
  // verified, retained same-loop session can use the shorter Start interval.
  // Neither wait holds the browser queue or makes a remote read.
  async function waitForAuthority(initial, deadline, verifyAuthority) {
    while (now() < deadline) {
      const controller = new AbortController();
      pacing = { target: initial, controller };
      try {
        await sleep(deadline - now(), controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        if (pacing?.controller === controller) pacing = null;
      }
      await verifyAuthority();
    }
    await verifyAuthority();
  }
  const paceBrowser = (initial, dryRun, evaluation = null, verifyAuthority = () => checkAuthority(initial, dryRun, evaluation), sameLoop = false) =>
    waitForAuthority(initial, sameLoop ? nextSameLoopVisitAt : nextBrowserVisitAt, verifyAuthority);
  function markBrowserVisit() {
    const finishedAt = now();
    nextBrowserVisitAt = finishedAt + BROWSER_VISIT_GAP_MS;
    nextSameLoopVisitAt = finishedAt + SAME_LOOP_VISIT_GAP_MS;
  }
  const browserScope = entry => JSON.stringify([entry.appId, entry.workspaceId, entry.workspaceSlug, entry.repository,
    entry.repoSlug, entry.loopId, entry.loopName, entry.revision, entry.ownerInstanceId]);
  async function closeBrowserGroup(group) {
    const session = group.session;
    group.session = null;
    group.scope = null;
    try { await session?.close(); } finally {
      // Closing itself waits for the shared browser queue. Preserve any scoped
      // navigation 429 observed before the listener detached during that wait.
      session?.checkNavigation?.();
    }
  }
  async function finishFailedBrowserGroup(group, failure) {
    try { await closeBrowserGroup(group); } catch (error) {
      // Keep the original failure unless the closing tab proved a stronger
      // install-wide rate-limit hold. An uncertain Start remains uncertain.
      if (error?.stitchReason === 'browser-rate-limited') return error;
    }
    return failure;
  }
  async function paceBrowserGroup(group, initial, dryRun, evaluation, verifyAuthority) {
    // Keep the prior tab's listener alive even on a cross-loop wait or a
    // concurrent revocation; only close it after the quiet gap is over.
    group.session?.checkNavigation?.();
    const reused = Boolean(group.session && group.scope === browserScope(initial));
    await paceBrowser(initial, dryRun, evaluation, verifyAuthority, reused);
    group.session?.checkNavigation?.();
    return reused;
  }
  const sameReceipt = (a, b) => a?.state === 'pending' && b?.state === 'pending'
    && a.at === b.at && a.insightId === b.insightId && a.itemId === b.itemId;
  const confirmationMessage = 'Stitch now confirms the previously attempted task was created.';
  function reconcileEvaluationReport(app, current) {
    if (app.appId !== current.appId || !sameRepo(app, current) || app.ownerInstanceId !== current.ownerInstanceId) return app;
    const receipt = current.lastStart;
    // Update only the historical decision for this exact receipt. A different
    // generation, held selection or other workspace is not confirmed by it.
    // Retain the original report time: reconciliation is not a new app run.
    const reports = (app.reports || []).map(report => {
      if (report.outcome !== 'uncertain' || Date.parse(report.at) < Date.parse(receipt.at)) return report;
      const matchesReceipt = decision => decision.outcome === 'uncertain' && decision.workspaceId === current.workspaceId
        && decision.loopId === current.loopId && decision.insightId === receipt.insightId && decision.assessmentId === receipt.itemId;
      if (report.decisions.filter(matchesReceipt).length !== 1) return report;
      const decisions = report.decisions.map(decision => matchesReceipt(decision) ? {
        ...decision, outcome: 'started', deliveryReason: confirmationMessage,
      } : decision);
      // Preserve the fact that this batch stopped, even if the only uncertain
      // delivery is now proved. A fresh evaluation, not this receipt, decides
      // whether any other previously held selections should be started.
      return { ...report, outcome: 'held', message: boundedDeliveryReason(`${confirmationMessage} Original delivery stopped; no held selections were retried. ${report.message}`), decisions };
    });
    if (reports[0] === app.reports?.[0]) return { ...app, reports };
    const { id: _id, decisions, ...result } = reports[0];
    // A newer app result is never overwritten by an older reconciliation.
    if (app.lastResult?.at !== reports[0].at || app.lastResult.outcome !== 'uncertain') return { ...app, reports };
    return { ...app, reports, lastResult: result, lastDecisions: decisions };
  }
  async function confirmAttempt(target, recordReconciliation = false, expectedReceipt = null) {
    const current = await getEntry(target);
    if (current?.lastStart?.state !== 'pending' || expectedReceipt && !sameReceipt(current.lastStart, expectedReceipt)) return false;
    const identity = await repo(current.appId);
    const owner = await instanceId();
    if (!await feature() || !identity || !sameRepo(identity, current) || owner === UNKNOWN_INSTANCE_ID || owner !== current.ownerInstanceId) throw problem('The pending Start belongs to an unavailable repository or installation; confirmation was refused.');
    if (!await readAttempt(current)) return false;
    let confirmed = false;
    const event = { at: nowIso(now), outcome: 'started', message: confirmationMessage, itemId: current.lastStart.itemId };
    await store.update(state => {
      const entry = state.entries.find(value => matches(value, current));
      if (!entry || entry.workspaceId !== current.workspaceId || entry.ownerInstanceId !== current.ownerInstanceId
        || !sameRepo(entry, current) || !sameReceipt(entry.lastStart, current.lastStart)) return state;
      confirmed = true;
      return { ...state,
        entries: state.entries.map(value => matches(value, current) ? { ...value, lastStart: { ...value.lastStart, state: 'confirmed' },
          ...(recordReconciliation ? { lastResult: event, history: [event, ...value.history].slice(0, HISTORY_LIMIT) } : {}) } : value),
        ...(recordReconciliation ? { evaluationApps: (state.evaluationApps || []).map(app => reconcileEvaluationReport(app, current)) } : {}),
      };
    });
    if (confirmed) await changed();
    return confirmed;
  }
  async function confirmDelayed(initial, receipt, group, evaluation, contextStillCurrent) {
    const verify = async () => {
      group.session?.checkNavigation?.();
      await checkAuthority(initial, false, evaluation);
      if (evaluation && !await contextStillCurrent()) throw problem('Committed repository context changed; wait for a fresh app evaluation.');
      if (allHolds(await store.read()) > now()) throw problem('A rate-limit cooldown began; confirmation is deferred.');
      group.session?.checkNavigation?.();
    };
    for (const gap of CONFIRMATION_RECHECK_GAPS_MS) {
      // The browser visit already returned and released its serialized queue.
      // Keep the listener and running/evaluation admission alive, but never
      // click, navigate or use the browser queue while waiting for CLI readback.
      await waitForAuthority(initial, now() + gap, verify);
      const confirmed = await confirmAttempt(initial, true, receipt);
      if (confirmed) {
        // Preserve receipt even if a delayed 429 was observed during the read.
        markBrowserVisit();
        return true;
      }
      group.session?.checkNavigation?.();
    }
    return false;
  }
  async function reserve(initial, candidate, evaluation = null) {
    const at = nowIso(now);
    let previous;
    await store.update(state => {
      const current = state.entries.find(entry => matches(entry, initial));
      const appGrant = evaluationFor(state, initial.appId);
      const authorized = evaluation ? appGrant?.mode === 'evaluate' && appGrant.revision === evaluation.revision && appGrant.policy === evaluation.policy && !appGrant.dryRun
        : !evaluationMode(state, initial.appId, initial) && current?.enabled && !current.dryRun;
      if (!current || current.revision !== initial.revision || !authorized) throw problem('Saved loop settings changed; Start was refused.');
      const related = allRecords(state).filter(entry => sameRepo(entry, current));
      if (related.some(entry => entry.lastStart?.state === 'pending')) throw problem('A prior Start is unconfirmed. Inspect it in Stitch before another Start.');
      if (related.some(entry => entry.startedIds.includes(candidate.itemId) || entry.startedInsightIds?.includes(candidate.insightId)
        || entry.lastStart?.insightId === candidate.insightId)) throw problem('This insight was already attempted; no alternative will be started.');
      previous = current.lastStart;
      return { ...state, entries: state.entries.map(entry => matches(entry, initial) ? { ...entry, startedIds: [...entry.startedIds, candidate.itemId], startedInsightIds: [...new Set([...(entry.startedInsightIds || []), ...(entry.lastStart ? [entry.lastStart.insightId] : []), candidate.insightId])], lastStart: { at, itemId: candidate.itemId, insightId: candidate.insightId, state: 'pending' } } : entry) };
    });
    return { at, previous };
  }
  async function releaseUndispatched(initial, candidate, receipt) {
    await replace(initial, entry => entry.lastStart?.at === receipt.at && entry.lastStart.itemId === candidate.itemId && entry.lastStart.state === 'pending'
      ? { ...entry, lastStart: receipt.previous, startedIds: entry.startedIds.filter(id => id !== candidate.itemId), startedInsightIds: entry.startedInsightIds?.filter(id => id !== candidate.insightId) } : entry);
  }
  async function checkEvaluationGrant(grant, { includeIdentity = false } = {}) {
    const [identity, owner] = await Promise.all([repo(grant.appId), instanceId()]);
    const state = await store.read();
    const current = evaluationFor(state, grant.appId);
    if (!await feature() || !current || current.mode !== 'evaluate' || current.revision !== grant.revision || current.policy !== grant.policy
      || owner === UNKNOWN_INSTANCE_ID || owner !== current.ownerInstanceId || !identity || !sameRepo(identity, grant)
      || allHolds(state) > now()) throw problem('App evaluation authority or cooldown changed; no Start was attempted.');
    return includeIdentity ? { state, identity } : state;
  }
  async function recordEvaluation(grant, outcome, message, decisions = [], rateLimitUntil, id = randomUUID()) {
    const event = { at: nowIso(now), policy: grant.policy || DEFAULT_STITCH_EVALUATION_POLICY, outcome, message: scrubSecretTokens(message).slice(0, 300) };
    await store.update(state => ({ ...state, evaluationApps: (state.evaluationApps || []).map(app => {
      if (app.appId !== grant.appId || !sameRepo(app, grant) || app.ownerInstanceId !== grant.ownerInstanceId) return app;
      const report = { ...event, id, decisions };
      return { ...app, lastResult: event, lastDecisions: decisions,
        reports: [report, ...(app.reports || []).filter(previous => previous.id !== id).map(reportAfterInterruption)].slice(0, 10),
        ...(rateLimitUntil ? { rateLimitUntil } : {}) };
    }) }));
    await changed();
  }
  async function readEvaluationCohort(grant, selections = []) {
    const { state, identity } = await checkEvaluationGrant(grant, { includeIdentity: true });
    const related = allRecords(state).filter(entry => sameRepo(entry, grant));
    if ((state.receipts || []).some(receipt => sameRepo(receipt, grant) && receipt.lastStart?.state === 'pending')) {
      throw problem('A previous Start is unconfirmed. No alternate assessment can be started.');
    }
    const pendingEntries = state.entries.filter(entry => sameRepo(entry, grant) && entry.lastStart?.state === 'pending');
    for (let i = 0; i < pendingEntries.length; i++) {
      if (i > 0) await checkEvaluationGrant(grant);
      if (!await confirmAttempt(pendingEntries[i], true)) throw problem('A previous Start is unconfirmed. No alternate assessment can be started.');
    }
    if (pendingEntries.length) await checkEvaluationGrant(grant);
    const { workspaces } = await discover(identity);
    if (!workspaces.length || workspaces.length !== grant.bindings.length || workspaces.some(workspace => !sameRepo(workspace, grant)
      || !Array.isArray(workspace.loops) || !grant.bindings.some(binding => binding.workspaceId === workspace.workspaceId))) throw problem('Workspace roster changed; refresh the app evaluation bindings.');
    if (new Set(workspaces.map(workspace => workspace.workspaceId)).size !== workspaces.length
      || workspaces.reduce((sum, workspace) => sum + workspace.loops.length, 0) > 64
      || workspaces.some(workspace => new Set(workspace.loops.map(loop => loop.loopId)).size !== workspace.loops.length)) throw problem('The complete loop roster is ambiguous or exceeds the evaluation limit.');
    const loops = [];
    const fullSpecs = [];
    const byInsight = new Map();
    const rankDiscovery = new Map();
    for (const workspace of [...workspaces].sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))) {
      const binding = grant.bindings.find(item => item.workspaceId === workspace.workspaceId);
      const fullSpecIds = selections.filter(selection => selection.workspaceId === binding.workspaceId).map(selection => selection.itemId);
      for (const loop of [...workspace.loops].sort((a, b) => a.loopId.localeCompare(b.loopId))) {
        await checkEvaluationGrant(grant);
        const entry = { appId: grant.appId, repository: grant.repository, ...binding, ...loop };
        const metadata = await readMetadata(entry, {
          evaluation: true,
          policy: grant.policy,
          ...(fullSpecIds.length ? { fullSpecIds } : {}),
        });
        if (!Array.isArray(metadata?.cohort) || metadata.workspaceLabel !== workspace.label) throw problem('Stitch cohort could not be verified.');
        if (fullSpecIds.length) for (const spec of metadata.fullSpecs || []) fullSpecs.push({ workspaceId: binding.workspaceId, ...spec });
        loops.push({ workspaceId: binding.workspaceId, loopId: loop.loopId, loopName: loop.loopName, mode: metadata.mode });
        for (const item of metadata.cohort) {
          const attempted = related.some(saved => saved.startedInsightIds?.includes(item.insightId)
            || saved.lastStart?.insightId === item.insightId || item.assessments.some(assessment => saved.startedIds.includes(assessment.itemId)));
          const unavailableReason = attempted || item.assessments.some(assessment => assessment.taskCreated) ? 'A task already exists or a Start was attempted for this insight.'
            : metadata.mode !== 'CREATE_SUGGESTIONS' ? 'Native Stitch automation is active; PortOS cannot Start this loop.'
              : !item.assessments.length ? 'No assessment generation is available yet.'
                : item.unavailableReason || (!item.assessments.some(assessment => assessment.selectable) ? 'Every assessment has risk outside the saved policy or unverified risk.' : null);
          const candidate = { ...item, ...(unavailableReason ? { unavailableReason } : {}),
            assessments: item.assessments.map(assessment => ({ ...assessment, selectable: !unavailableReason && assessment.selectable })) };
          const key = `${item.workspaceId}/${item.insightId}`;
          const canDiscover = !attempted && metadata.mode === 'CREATE_SUGGESTIONS'
            && item.rankStatus === 'unranked' && item.assessments.length > 0 && item.assessments.length <= 26
            && item.assessments.every(option => option.rank === null && !option.rankMalformed && !option.taskCreated)
            && item.assessments.some(option => stitchRiskAllowed(grant.policy, option.axes?.risk?.level));
          const previous = byInsight.get(key);
          if (previous) {
            // A shared insight must have exactly the same generation and
            // proposal data in both loops. Keep the first verified loop that
            // can legally Start it; native-active loops cannot grant authority.
            const comparable = ({ loopId, loopName, unavailableReason, assessments, ...rest }) => ({ ...rest, assessments: assessments.map(({ selectable, ...assessment }) => assessment) });
            if (stitchEvaluationFingerprint(comparable(previous)) !== stitchEvaluationFingerprint(comparable(candidate))) throw problem('Shared insight assessments disagree across loops.');
            if (!previous.assessments.some(value => value.selectable) && (candidate.assessments.some(value => value.selectable)
              || canDiscover && !rankDiscovery.has(key))) {
              byInsight.set(key, candidate);
              if (canDiscover) rankDiscovery.set(key, { entry, workspaceLabel: metadata.workspaceLabel });
            }
          } else {
            byInsight.set(key, candidate);
            if (canDiscover) rankDiscovery.set(key, { entry, workspaceLabel: metadata.workspaceLabel });
          }
        }
      }
    }
    const cohort = [...byInsight.values()].sort((a, b) => `${a.workspaceId}/${a.insightId}`.localeCompare(`${b.workspaceId}/${b.insightId}`));
    if (cohort.length > STITCH_EVALUATION_MAX_INSIGHTS || Buffer.byteLength(JSON.stringify({ loops, cohort })) > STITCH_EVALUATION_MAX_COHORT_BYTES) throw problem('The complete app cohort exceeds the evaluation limit; no partial decision was admitted.');
    await checkEvaluationGrant(grant);
    return { loops, cohort, fingerprint: stitchEvaluationFingerprint({ policy: grant.policy, loops, cohort }), rankDiscovery, ...(selections.length ? { fullSpecs } : {}) };
  }
  // One paced read-only tab per loop. No receipt, Start capability or native
  // settings are created. A local card mismatch holds only that insight; an
  // authority/navigation/rate-limit failure aborts the complete cohort.
  async function discoverEvaluationRanks(grant, snapshot) {
    if (!snapshot.rankDiscovery.size) return snapshot;
    const rankProofs = [];
    const results = new Map();
    let session;
    let currentLoop;
    const close = async () => {
      if (!session) return;
      const active = session;
      session = null;
      try { active.checkNavigation?.(); } finally { await active.close(); }
    };
    const held = item => ({ ...item, unavailableReason: 'Stitch CLI omitted ranks and the complete visible title/rank set could not be verified.' });
    try {
      // Group by workspace and loop to reuse one tab at a time, but preserve
      // the original canonical cohort ordering supplied to the evaluator.
      const targets = snapshot.cohort.filter(item => snapshot.rankDiscovery.has(`${item.workspaceId}/${item.insightId}`))
        .sort((a, b) => `${a.workspaceId}/${a.loopId}/${a.insightId}`.localeCompare(`${b.workspaceId}/${b.loopId}/${b.insightId}`));
      for (const item of targets) {
        const insightKey = `${item.workspaceId}/${item.insightId}`;
        const target = snapshot.rankDiscovery.get(insightKey);
        const key = `${item.workspaceId}/${item.loopId}`;
        const verifyAuthority = () => checkEvaluationGrant(grant);
        // Preserve a previous tab's delayed 429 through the quiet gap,
        // including when the next insight belongs to a new loop.
        session?.checkNavigation?.();
        await paceBrowser(target.entry, true, grant, verifyAuthority);
        session?.checkNavigation?.();
        if (currentLoop !== key) await close();
        if (!session) {
          session = createBrowserSession(target.entry);
          currentLoop = key;
        }
        try {
          const ranks = await browser(target.entry, {
            workspaceLabel: target.workspaceLabel, evaluation: true,
            candidate: { insightId: item.insightId, insightTitle: item.insightTitle },
            rankDiscoveryTitles: item.assessments.map(option => option.solutionTitle),
          }, () => { throw problem('Read-only rank discovery cannot access Start.'); }, { session, beforeOpen: verifyAuthority })
            .finally(markBrowserVisit);
          const ranked = applyVisibleEvaluationRanks(item, ranks, grant.policy);
          if (!ranked) { results.set(insightKey, held(item)); continue; }
          rankProofs.push({ workspaceId: item.workspaceId, insightId: item.insightId, rawFingerprint: stitchEvaluationFingerprint(item), ranks });
          results.set(insightKey, ranked);
        } catch (error) {
          session.checkNavigation?.();
          if (error?.stitchReason !== 'browser-recommended-unverified') throw error;
          // A mismatched card set must not be reused as the next navigation
          // starting point. A new tab is allowed only after the quiet gap.
          await close();
          results.set(insightKey, held(item));
        }
      }
      await checkEvaluationGrant(grant);
      const cohort = snapshot.cohort.map(item => results.get(`${item.workspaceId}/${item.insightId}`) ?? item);
      return { ...snapshot, cohort, rawFingerprint: snapshot.fingerprint, rankProofs,
        fingerprint: stitchEvaluationFingerprint({ policy: grant.policy, loops: snapshot.loops, cohort }) };
    } catch (error) {
      session?.checkNavigation?.();
      throw error;
    } finally {
      await close();
    }
  }

  const preparingEvaluation = () => ({ skip: { reason: 'stitch-evaluation-preparing', recordExecution: false,
    detail: 'Reading visible Stitch recommendation ranks at the configured quiet interval; evaluation will continue when ready.' } });
  function pruneRankPreparations(state) {
    for (const [appId, ready] of readyPreparations) {
      const grant = state && evaluationFor(state, appId);
      if (now() - ready.at > RANK_PREPARATION_TTL_MS || state && (!grant || grant.mode !== 'evaluate' || grant.revision !== ready.grant.revision || grant.ownerInstanceId !== ready.grant.ownerInstanceId || !sameRepo(grant, ready.grant))) readyPreparations.delete(appId);
    }
    while (readyPreparations.size > MAX_READY_PREPARATIONS) readyPreparations.delete(readyPreparations.keys().next().value);
  }
  async function preparationFailure(grant, error) {
    const rateLimitUntil = ['cli-rate-limited', 'browser-rate-limited'].includes(error?.stitchReason) ? new Date(now() + 120 * CHECK_MS).toISOString() : undefined;
    const detail = boundedDeliveryReason(reasons[error?.stitchReason] || (error instanceof ServerError ? error.message : 'Could not verify the complete app cohort.'));
    await recordEvaluation(grant, 'held', detail, undefined, rateLimitUntil);
    return { skip: { reason: 'stitch-evaluation-held', detail } };
  }
  async function finishPreparation(grant, snapshot) {
    if (!snapshot.cohort.length) {
      const detail = `No active insights to evaluate in ${snapshot.loops.length} loops.`;
      await recordEvaluation(grant, 'held', detail, []);
      return { skip: { reason: 'stitch-evaluation-no-active-insights', detail } };
    }
    return { grant, ...snapshot };
  }
  async function prepareEvaluation(appId, { scheduled = false, deferRanks = false, preflight = false } = {}) {
    const state = await store.read();
    const grant = evaluationFor(state, appId);
    if (!grant || grant.mode !== 'evaluate' || !await feature()) return { skip: { reason: 'stitch-evaluation-not-ready', detail: 'Enable app Agent evaluation and the Stitch feature first.' } };
    pruneRankPreparations(state);
    // A model's one-use prepared input is ownership too. Starting a slow
    // rank collection while it judges another app could hold its eventual
    // server-owned delivery. No remote poll is needed for this local gate.
    if (deferRanks && await modelBusy(appId, preflight)) return preflight ? preparingEvaluation() : scheduled ? evaluationDeferred('stitch-evaluation-active') : { skip: { reason: 'stitch-evaluation-active', detail: 'Another Stitch app evaluation is queued or running.' } };
    // Keep another app from taking the browser in the short preclaim→hook
    // handoff of a ready manual request. The reservation expires with evidence.
    if (deferRanks) {
      for (const [id, value] of readyPreparations) {
        if (id === appId || !value.manualOnly) continue;
        // The original request may have been cancelled while rank discovery
        // was running. Keep the reservation only if it is still durable or a
        // drain owns its short atomic-acquisition→input-hook handoff.
        const pending = manualHandoffs.has(id) || await manualPending(id).catch(() => true);
        if (readyPreparations.get(id) !== value) continue;
        if (pending || manualHandoffs.has(id)) return preflight ? preparingEvaluation() : evaluationDeferred('stitch-evaluation-active');
        readyPreparations.delete(id);
      }
      // A concurrent drain could have admitted a model while the local queue
      // was read. Do not begin a new browser collection across that handoff.
      if (await modelBusy(appId, preflight)) return preflight ? preparingEvaluation() : evaluationDeferred('stitch-evaluation-active');
    }
    const ready = readyPreparations.get(appId);
    if (ready && ready.grant.revision !== grant.revision) readyPreparations.delete(appId);
    else if (ready) {
      if (preflight) {
        ready.manualOnly = true;
        return running || evaluationActive ? preparingEvaluation() : { ready: true };
      }
      if (scheduled && ready.manualOnly) return evaluationDeferred('stitch-evaluation-active');
      if (running || evaluationActive) return scheduled ? evaluationDeferred('stitch-evaluation-active') : { skip: { reason: 'stitch-evaluation-active', detail: 'Another Stitch check or app evaluation is running.' } };
      // Consume one snapshot. Before the model gets it, check the local grant
      // and exact raw cohort again, never reuse proof for a new generation.
      let releaseOperation = noopRelease;
      if (!ready.result.skip) {
        try { releaseOperation = beginOperation(); }
        catch (error) {
          if (!isMaintenanceHold(error)) throw error;
          return { skip: { reason: 'stitch-evaluation-maintenance', recordExecution: false, detail: maintenanceDetail } };
        }
      }
      readyPreparations.delete(appId);
      if (ready.result.skip) return ready.result;
      evaluationActive = grant;
      try {
        const fresh = await readEvaluationCohort(grant);
        if (fresh.fingerprint !== (ready.result.rawFingerprint ?? ready.result.fingerprint)) throw problem('Stitch recommendations changed during rank preparation. Run a fresh app evaluation.');
        return ready.result;
      } catch (error) { return await preparationFailure(grant, error); }
      finally {
        evaluationActive = null;
        await releaseOperation();
        await changed();
      }
    }
    if (rankPreparation?.grant.appId === appId) {
      if (preflight) rankPreparation.manualOnly = true;
      return preparingEvaluation();
    }
    if (running || evaluationActive) return preflight ? preparingEvaluation() : scheduled ? evaluationDeferred('stitch-evaluation-active') : { skip: { reason: 'stitch-evaluation-active', detail: 'Another Stitch check or app evaluation is running.' } };
    const holdUntil = allHolds(state);
    if (holdUntil > now()) return scheduled ? evaluationDeferred('stitch-evaluation-rate-limit', holdUntil) : { skip: { reason: 'stitch-evaluation-rate-limit', detail: 'Stitch checks are paused after a rate limit. Wait for the recorded cooldown.' } };
    const lastAt = lastEvaluationAt(grant);
    if (scheduled && lastAt && lastAt + EVALUATION_COOLDOWN_MS > now()) return evaluationDeferred('stitch-evaluation-cooldown', lastAt + EVALUATION_COOLDOWN_MS);
    // Reserve synchronously before the first remote read; if a concurrent
    // manual request arrives, it must not consume or duplicate this read.
    let releaseOperation;
    try { releaseOperation = beginOperation(); }
    catch (error) {
      if (!isMaintenanceHold(error)) throw error;
      return preflight ? preparingEvaluation() : { skip: { reason: 'stitch-evaluation-maintenance', recordExecution: false, detail: maintenanceDetail } };
    }
    evaluationActive = grant;
    let detached = false;
    const stage = { grant, manualOnly: preflight };
    if (deferRanks) rankPreparation = stage;
    try {
      const raw = await readEvaluationCohort(grant);
      if (deferRanks && raw.rankDiscovery.size) {
        detached = true;
        void (async () => {
          let result;
          try { result = await finishPreparation(grant, await discoverEvaluationRanks(grant, raw)); }
          catch (error) {
            // A storage/report failure must not turn a detached preparation
            // into an immediately repeated remote check. Fail closed once.
            result = { skip: { reason: 'stitch-evaluation-held', detail: 'Stitch preparation ended before its result could be recorded.' } };
            result = await preparationFailure(grant, error);
          }
          finally {
            if (result) readyPreparations.set(appId, { grant, result, at: now(), manualOnly: stage.manualOnly });
            pruneRankPreparations();
            rankPreparation = null;
            evaluationActive = null;
            await releaseOperation();
            await changed();
            wakeEvaluation();
          }
        })().catch(() => console.log('⚠️ Stitch rank preparation ended before its result could be recorded.'));
        return preparingEvaluation();
      }
      const result = await finishPreparation(grant, await discoverEvaluationRanks(grant, raw));
      // A waiting explicit request reserves the result until its original
      // queue record wins normal admission. No new synthetic request is made.
      if (stage.manualOnly) {
        readyPreparations.set(appId, { grant, result, at: now(), manualOnly: true });
        return preflight ? { ready: true } : preparingEvaluation();
      }
      return result;
    } catch (error) {
      const result = await preparationFailure(grant, error);
      if (stage.manualOnly) {
        readyPreparations.set(appId, { grant, result, at: now(), manualOnly: true });
        return preflight ? { ready: true } : preparingEvaluation();
      }
      return result;
    } finally {
      if (!detached) {
        if (rankPreparation === stage) rankPreparation = null;
        evaluationActive = null;
        await releaseOperation();
        await changed();
        if (stage.manualOnly && !preflight) wakeEvaluation();
      }
    }
  }
  // On-demand requests stay in their original durable queue during rank
  // preparation, before claim/consume, so restarts cannot lose the request.
  function beginManualRankHandoff(appId) {
    manualHandoffs.set(appId, (manualHandoffs.get(appId) ?? 0) + 1);
    return () => {
      const count = manualHandoffs.get(appId) ?? 0;
      if (count <= 1) manualHandoffs.delete(appId);
      else manualHandoffs.set(appId, count - 1);
    };
  }
  async function preflightEvaluationRequest(appId) {
    const result = await prepareEvaluation(appId, { deferRanks: true, preflight: true });
    return result.skip?.reason === 'stitch-evaluation-preparing';
  }
  async function ensureEvaluationEntry(grant, item) {
    const binding = grant.bindings.find(value => value.workspaceId === item.workspaceId);
    const target = { appId: grant.appId, loopId: item.loopId };
    await withGrant(async () => {
      await checkEvaluationGrant(grant);
      await store.update(state => {
        const prior = state.entries.find(entry => matches(entry, target));
        if (prior) {
          if (!sameRepo(prior, grant) || prior.ownerInstanceId !== grant.ownerInstanceId || prior.workspaceId !== item.workspaceId
            || prior.workspaceSlug !== binding.workspaceSlug || prior.repoSlug !== binding.repoSlug || prior.loopName !== item.loopName) throw problem('Existing loop receipt identity differs from this app evaluation.');
          return state;
        }
        if (allRecords(state).some(entry => !matches(entry, target) && entry.workspaceId === item.workspaceId && entry.loopId === item.loopId)) throw problem('Loop receipt is owned by another app.');
        const tombstone = (state.receipts || []).find(receipt => matches(receipt, target));
        if (tombstone) {
          if (!sameRepo(tombstone, grant) || tombstone.ownerInstanceId !== grant.ownerInstanceId || tombstone.workspaceId !== item.workspaceId
            || tombstone.workspaceSlug !== binding.workspaceSlug || tombstone.repoSlug !== binding.repoSlug) throw problem('Existing loop receipt identity differs from this app evaluation.');
          const { removedAt: _removedAt, ...restored } = tombstone;
          return {
            ...state,
            entries: [...state.entries, { ...restored, ...target, ...binding, loopName: item.loopName, repository: grant.repository,
              ownerInstanceId: grant.ownerInstanceId, revision: tombstone.revision + 1, enabled: false, dryRun: true, intervalMinutes: 120 }],
            receipts: (state.receipts || []).filter(receipt => !matches(receipt, target)),
          };
        }
        return { ...state, entries: [...state.entries, { ...target, ...binding, loopName: item.loopName, repository: grant.repository,
          ownerInstanceId: grant.ownerInstanceId, revision: 1, enabled: false, dryRun: true, intervalMinutes: 120,
          nativeMode: null, lastResult: null, lastAttemptAt: null, lastStart: null, startedIds: [], history: [] }] };
      });
    });
    return target;
  }
  async function executeEvaluation(snapshot, payload, { contextStillCurrent = async () => true } = {}) {
    const { grant, cohort } = snapshot;
    const validated = validateStitchEvaluationOutput(payload, cohort);
    const reportId = randomUUID();
    if (!validated || running || evaluationActive) {
      await recordEvaluation(grant, validated ? 'held' : 'invalid', validated ? 'Another Stitch operation was running; no Start was attempted.' : 'Invalid or incomplete decision; no Start was attempted.', [], undefined, reportId);
      return false;
    }
    let releaseOperation;
    try { releaseOperation = beginOperation(); }
    catch (error) {
      if (!isMaintenanceHold(error)) throw error;
      await recordEvaluation(grant, 'held', maintenanceDetail + ' No Start was attempted.', [], undefined, reportId);
      return false;
    }
    evaluationActive = grant;
    let checkingDecision = null;
    const browserGroup = { session: null, scope: null };
    const decisions = validated.map(decision => {
      const item = cohort.find(value => value.workspaceId === decision.workspaceId && value.insightId === decision.insightId);
      const assessment = item.assessments.find(value => value.itemId === decision.assessmentId);
      const recommended = !item.rankStatus && item.assessments.find(value => value.rank === 1);
      const unavailable = !item.assessments.some(option => option.selectable);
      return { ...decision, loopId: item.loopId, selection: unavailable ? 'held' : assessment ? assessment.rank === 1 ? 'default' : 'alternative' : 'skip',
        ...(recommended ? { recommendedAssessmentId: recommended.itemId, recommendedTitle: scrubSecretTokens(recommended.solutionTitle).slice(0, 500), ...(recommended.axes?.risk?.level ? { recommendedRisk: recommended.axes.risk.level } : {}) } : {}), rationale: unavailable ? item.unavailableReason || 'No selectable assessment.' : scrubSecretTokens(decision.rationale).slice(0, 1000), loopName: item.loopName, insightTitle: scrubSecretTokens(item.insightTitle).slice(0, 500),
        ...(assessment ? { solutionTitle: scrubSecretTokens(assessment.solutionTitle).slice(0, 500), chosenRank: assessment.rank, ...(assessment.axes?.risk?.level ? { chosenRisk: assessment.axes.risk.level } : {}) } : {}), outcome: unavailable ? 'held' : assessment ? 'selected' : 'skipped' };
    });
    try {
      const selected = decisions.filter(decision => decision.assessmentId !== null).map(decision => {
        const item = cohort.find(value => value.workspaceId === decision.workspaceId && value.insightId === decision.insightId);
        const assessment = item.assessments.find(value => value.itemId === decision.assessmentId);
        return { workspaceId: item.workspaceId, insightId: item.insightId, itemId: assessment.itemId, specSha256: assessment.specSha256 };
      });
      const fresh = await readEvaluationCohort(grant, selected);
      if (!await contextStillCurrent()) throw problem('Committed repository context changed; evaluate again before starting.');
      if (fresh.fingerprint !== (snapshot.rawFingerprint || snapshot.fingerprint)) throw problem('The app recommendation cohort changed; evaluate the new options on the next scheduled run.');
      if (selected.length && !await screenSelectedPlans(selected, fresh.fullSpecs || [])) throw problem('Selected full implementation plans did not pass mandatory security screening; no Start was attempted.');
      await checkEvaluationGrant(grant);
      await recordEvaluation(grant, 'running', 'App-wide decision validated. Selected Starts are being checked.', decisions, undefined, reportId);
      // Stable grouping keeps each exact workspace/loop in its own scratch
      // tab while reports retain the evaluator's original decision order.
      const groups = new Map();
      for (const decision of decisions.filter(value => value.assessmentId !== null)) {
        const key = JSON.stringify([decision.workspaceId, decision.loopId]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(decision);
      }
      for (const decision of [...groups.values()].flat()) {
        checkingDecision = decision;
        await checkEvaluationGrant(grant);
        if (!await contextStillCurrent()) throw problem('Committed repository context changed; evaluate again before starting.');
        const item = cohort.find(value => value.workspaceId === decision.workspaceId && value.insightId === decision.insightId);
        const assessment = item.assessments.find(value => value.itemId === decision.assessmentId);
        const target = await ensureEvaluationEntry(grant, item);
        const candidate = { ...assessment, insightId: item.insightId, insightTitle: item.insightTitle };
        const proof = snapshot.rankProofs?.find(value => value.workspaceId === item.workspaceId && value.insightId === item.insightId);
        const result = await run(target, { dryRun: grant.dryRun, evaluation: grant, selection: { item, candidate, proof }, contextStillCurrent, browserGroup });
        const event = result.entries.find(entry => matches(entry, target))?.lastResult;
        const exactEvent = event?.itemId === candidate.itemId ? event : null;
        const outcome = exactEvent?.outcome;
        decision.outcome = ['started', 'dry-run', 'uncertain'].includes(outcome) ? outcome : 'held';
        if (decision.outcome === 'held' || decision.outcome === 'uncertain') decision.deliveryReason = boundedDeliveryReason(exactEvent?.message || 'The exact selected assessment outcome could not be verified; inspect the loop attempt history.');
        checkingDecision = null;
        await recordEvaluation(grant, 'running', 'App-wide evaluation decisions and selected Start outcomes.', decisions, undefined, reportId);
        if (decision.outcome === 'uncertain' || decision.outcome === 'held') break;
      }
      for (const decision of decisions) if (decision.outcome === 'selected') Object.assign(decision, { outcome: 'held', deliveryReason: NOT_CHECKED_AFTER_HOLD });
      // Complete the owned browser cleanup before finalizing the app report.
      // A delayed 429 during any preceding report write or the serialized
      // close must pass through the same failure/cooldown path as navigation.
      await closeBrowserGroup(browserGroup);
      const outcome = decisions.some(d => d.outcome === 'uncertain') ? 'uncertain' : decisions.some(d => d.outcome === 'held' && d.selection !== 'held') ? 'held' : grant.dryRun ? 'dry-run' : 'completed';
      await recordEvaluation(grant, outcome, 'App-wide evaluation decisions and selected Start outcomes.', decisions, undefined, reportId);
      return outcome !== 'held' && outcome !== 'uncertain';
    } catch (failure) {
      const error = await finishFailedBrowserGroup(browserGroup, failure);
      const message = boundedDeliveryReason(safeFailure(error, 'cohort', true));
      for (const decision of decisions) if (decision.outcome === 'selected') Object.assign(decision, {
        outcome: 'held', deliveryReason: checkingDecision && checkingDecision !== decision ? NOT_CHECKED_AFTER_HOLD : message,
      });
      await recordEvaluation(grant, decisions.some(value => value.outcome === 'uncertain') ? 'uncertain' : 'held', message, decisions,
        ['cli-rate-limited', 'browser-rate-limited'].includes(error?.stitchReason) ? new Date(now() + 120 * CHECK_MS).toISOString() : undefined, reportId);
      return false;
    } finally {
      try { await closeBrowserGroup(browserGroup); } finally {
        evaluationActive = null;
        await releaseOperation();
        await changed();
        wakeEvaluation();
      }
    }
  }
  async function discoverApp({ appId }) {
    if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
    let identity;
    try { identity = await repo(appId); } catch { throw problem(checkoutUnavailable); }
    if (!identity) throw problem('A non-archived managed GitHub.com repository is required.');
    try { return await discover(identity); } catch (error) {
      throw problem(reasons[error?.stitchReason] || 'Stitch workspace discovery failed. Verify the CLI sign-in and try again.');
    }
  }
  async function roster() {
    if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
    if (rosterRead) return rosterRead;
    rosterRead = (async () => {
      try {
        const remotePromise = discoverRoster().catch(error => {
          throw problem(reasons[error?.stitchReason] || 'Stitch workspace discovery failed. Verify the CLI sign-in and try again.');
        });
        const localPromise = (async () => {
          const apps = await activeApps().catch(() => { throw problem('Could not read the managed app registry. Check Apps and refresh discovery.'); });
          const resolved = await mapWithConcurrency(apps, repoConcurrency, async app => {
            // A moved, missing or inaccessible checkout cannot prove an origin.
            // Preserve the remote roster and other verified local bindings.
            try {
              const identity = await repo(app.id, app);
              return identity ? { binding: { appId: app.id, appName: app.name, ...identity } } : null;
            } catch {
              return { unavailable: { appId: app.id, appName: app.name } };
            }
          });
          const bindings = [];
          const unavailableApps = [];
          for (const entry of resolved) {
            if (entry?.binding) bindings.push(entry.binding);
            else if (entry?.unavailable) unavailableApps.push(entry.unavailable);
          }
          return { bindings, unavailableApps };
        })();
        // Deterministic error precedence: surface CLI discovery errors before local registry errors.
        const [remoteResult, localResult] = await Promise.allSettled([remotePromise, localPromise]);
        if (remoteResult.status === 'rejected') throw remoteResult.reason;
        if (localResult.status === 'rejected') throw localResult.reason;
        const { workspaces } = remoteResult.value;
        const { bindings, unavailableApps } = localResult.value;
        return { unavailableApps, workspaces: workspaces.map(workspace => ({
          ...workspace,
          ...(workspace.error ? { error: reasons[workspace.error] || 'Could not read this workspace. Refresh discovery to try again.' } : {}),
          apps: workspace.repository ? bindings.filter(binding => sameRepo(binding, workspace)) : [],
        })) };
      } finally {
        rosterRead = null;
      }
    })();
    return rosterRead;
  }
  async function findWorkspaceUrl({ appId, workspaceId }) {
    if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
    const identity = await repo(appId);
    if (!identity) throw problem('A non-archived managed GitHub.com repository is required.');
    try {
      const { workspaces } = await discover(identity);
      const workspace = workspaces.find(item => item.workspaceId === workspaceId && sameRepo(item, identity));
      // The visible browser does not expose the CLI workspace UUID; never bind
      // ambiguous CLI labels/repositories or a workspace with no verified loops.
      if (!workspace?.loops?.length || workspaces.filter(item => item.label === workspace.label && sameRepo(item, identity)).length !== 1) {
        throw problem('The workspace could not be uniquely matched to this repository.');
      }
      const result = await resolveWorkspaceUrl(workspace, { beforeOpen: async () => {
        const latest = await repo(appId);
        if (!await feature() || !latest || !sameRepo(latest, identity)) throw problem('Feature or managed repository changed. Refresh discovery.');
      } });
      const path = parseStitchOverviewUrl(result?.url);
      if (!path) throw problem('Could not verify the official Stitch workspace path.');
      const key = urlProofKey(appId, workspace.workspaceId, identity.repository, path.workspaceSlug, path.repoSlug);
      verifiedUrls.set(key, { at: now(), loops: workspace.loops });
      pruneUrls();
      return { url: path.url.href };
    } catch (error) {
      if (error instanceof ServerError) throw error;
      throw problem(reasons[error?.stitchReason] || 'Could not verify the workspace URL in the managed browser. Open Stitch and paste the official Loops URL instead.');
    }
  }
  async function switchNativeMode(target, config) {
    if (running || evaluationActive) throw problem('Another Stitch operation is running.');
    const releaseOperation = beginOperation();
    running = { ...target };
    switchingNative = { ...target, workspaceId: config.workspaceId };
    let dispatchAttempted = false;
    const verifyLocal = async identity => {
      if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
      const current = await repo(target.appId);
      if (!current || !sameRepo(identity, current)) throw problem('The managed repository changed. Refresh discovery.');
      const state = await store.read();
      if (evaluationMode(state, target.appId, identity)) throw problem('Switch back to direct mode before changing native automation.');
      const related = allRecords(state).filter(entry => matches(entry, target)
        || entry.workspaceId === config.workspaceId && entry.loopId === target.loopId);
      if (related.some(entry => entry.workspaceId !== config.workspaceId || !sameRepo(entry, identity)
        || entry.enabled && !entry.dryRun || entry.lastStart?.state === 'pending')) {
        throw problem('Disable live automation or resolve any pending Start before changing native mode.');
      }
    };
    try {
      await changed();
      const identity = await repo(target.appId);
      if (!identity) throw problem('A non-archived managed GitHub.com repository is required.');
      await verifyLocal(identity);
      const result = await switchNative({ ...target, ...identity, workspaceId: config.workspaceId, loopName: config.loopName }, {
        expectedMode: config.expectedMode, expectedUpdatedAt: config.expectedUpdatedAt,
        dispatch: async fn => {
          const { result } = await withGrant(async () => {
            await verifyLocal(identity);
            return nativeDispatch(({ settings, corrupt }) => {
              if (!resolveInstanceFeature(STITCH_FEATURE_ID, settings, { corrupt }).enabled) throw problem('Stitch was disabled before the native mode change.');
              dispatchAttempted = true;
              return fn();
            });
          });
          return result;
        },
      });
      // No local config, history or Start receipt is created or changed; the
      // fresh discovery response will expose the actual new native mode.
      return result;
    } catch (error) {
      if (dispatchAttempted) throw problem('The native mode change may have been sent but could not be verified. Refresh discovery before retrying; no browser Start was attempted.');
      if (error instanceof ServerError) throw error;
      throw problem(reasons[error?.stitchReason] || 'Could not verify current Stitch native mode. Refresh discovery and try again.');
    } finally {
      switchingNative = null;
      running = null;
      await releaseOperation();
      await changed();
    }
  }
  async function run(target, { dryRun = true, scheduled = false, evaluation = null, selection = null, contextStillCurrent = async () => true, browserGroup = null } = {}, admittedRelease = null) {
    if (running || (evaluationActive && evaluationActive !== evaluation)) {
      if (admittedRelease) await admittedRelease();
      throw problem('Another Stitch loop check is running.');
    }
    const releaseOperation = admittedRelease ?? (evaluation && evaluationActive === evaluation ? noopRelease : beginOperation());
    running = { appId: target.appId, loopId: target.loopId };
    await changed();
    let initial;
    let candidate = evaluation ? selection?.candidate : undefined;
    let phase = 'configuration';
    let mode;
    let reserved = false;
    const group = browserGroup ?? { session: null, scope: null };
    let paced = false;
    let reused = false;
    try {
      initial = await getEntry(target);
      if (!initial) throw problem('Save this Stitch loop first.', 'STITCH_BROWSER_NOT_FOUND', 404);
      if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
      await checkAuthority(initial, dryRun, evaluation);
      if (!evaluation && (!dryRun || scheduled) && (!initial.enabled || (!dryRun && initial.dryRun))) throw problem('Enable this loop and turn off dry-run before starting recommendations.');
      // A preceding evaluation Start owns the quiet gap. Check its delayed
      // navigation errors before any new remote metadata or scratch tab.
      if (browserGroup?.session) {
        reused = await paceBrowserGroup(group, initial, dryRun, evaluation, async () => {
          await checkAuthority(initial, dryRun, evaluation);
          if (!await contextStillCurrent()) throw problem('Committed repository context changed; evaluate again before starting.');
        });
        paced = true;
      }
      await replace(target, entry => ({ ...entry, lastAttemptAt: nowIso(now) }));
      phase = 'metadata';
      const metadata = await readMetadata(initial, evaluation ? { insightId: selection.item.insightId, evaluation: true, policy: evaluation.policy } : undefined);
      mode = metadata.mode;
      const currentSelection = fresh => fresh.cohort?.some(item => {
        const proof = selection.proof;
        if (proof) {
          if (stitchEvaluationFingerprint(item) !== proof.rawFingerprint) return false;
          const ranked = applyVisibleEvaluationRanks(item, proof.ranks, evaluation.policy);
          return ranked && stitchEvaluationFingerprint(ranked) === stitchEvaluationFingerprint(selection.item);
        }
        return stitchEvaluationFingerprint(item) === stitchEvaluationFingerprint(selection.item);
      });
      if (evaluation && !currentSelection(metadata)) throw problem('The selected assessment generation changed; no Start was attempted.');
      candidate = evaluation ? selection.candidate : metadata.candidate;
      await confirmAttempt(target, true);
      await checkAuthority(initial, dryRun, evaluation);
      if (mode !== 'CREATE_SUGGESTIONS') {
        await note(target, 'held', `Native Stitch autonomy is ${mode}; switch to CREATE_SUGGESTIONS before using browser Starts.`, candidate?.itemId, mode);
      } else if (!candidate) {
        await note(target, 'no-candidate', 'No current active rank-one pending recommendation found.', undefined, mode);
      } else {
        // A dry check proves the first pending visible control, not every
        // recommendation. Live runs process the initial cohort at most once.
        // Newly appearing recommendations wait for the next scheduled check.
        const cohort = evaluation ? [candidate] : dryRun ? metadata.pending.slice(0, 1) : [...metadata.pending];
        for (const item of cohort) {
          candidate = item;
          reserved = false;
          let expectedReceipt;
          if (!evaluation && !metadata.pending.some(value => sameCandidate(value, candidate))) continue;
          const current = await checkAuthority(initial, dryRun, evaluation);
          const related = !dryRun ? allRecords(await store.read()).filter(entry => sameRepo(entry, current)) : [];
          if (!dryRun && related.some(entry => entry.lastStart?.state === 'pending' || entry.startedIds.includes(candidate.itemId) || entry.startedInsightIds?.includes(candidate.insightId) || entry.lastStart?.insightId === candidate.insightId)) {
            await note(target, 'held', 'A previous Start is awaiting confirmation or this recommendation was already attempted.', candidate.itemId, mode);
            break;
          }
          if (!paced) reused = await paceBrowserGroup(group, initial, dryRun, evaluation);
          // Even after the CLI read, recheck the prior listener immediately
          // before closing it or following the next verified visible link.
          group.session?.checkNavigation?.();
          if (!reused) {
            await closeBrowserGroup(group);
            group.session = createBrowserSession(initial);
            group.scope = browserScope(initial);
          }
          paced = false;
          phase = 'browser';
          const outcome = await browser(initial, { ...metadata, candidate, ...(evaluation ? { evaluation: true, ...(selection.proof ? { visibleRankProof: selection.proof.ranks } : {}) } : {}) }, async control => {
            if (dryRun) {
              await note(target, 'dry-run', evaluation ? 'Verified the selected assessment Start control. No Start was clicked.' : `Verified the first pending recommended Start control (1 of ${metadata.pending.length}). No Start was clicked.`, candidate.itemId, mode);
              return 'dry-run';
            }
            await control.start(async ({ verify, click }) => {
              // Read remote authority outside the local grant lock, so a user
              // can save a disable while the network or browser is preparing.
              phase = 'metadata';
              const fresh = await readMetadata(initial, { insightId: candidate.insightId, ...(evaluation ? { evaluation: true, policy: evaluation.policy } : {}) });
              mode = fresh.mode;
              if (mode !== 'CREATE_SUGGESTIONS' || (evaluation ? !currentSelection(fresh) : !fresh.pending.some(value => sameCandidate(candidate, value))) || fresh.workspaceLabel !== metadata.workspaceLabel) throw problem('Stitch native mode or recommendation changed; no Start was attempted.');
              phase = 'browser';
              await withGrant(async () => {
                await verify();
                if (evaluation && !await contextStillCurrent()) throw problem('Committed repository context changed; evaluate again before starting.');
                await checkAuthority(initial, false, evaluation);
                const receipt = await reserve(initial, candidate, evaluation);
                expectedReceipt = { at: receipt.at, itemId: candidate.itemId, insightId: candidate.insightId, state: 'pending' };
                reserved = true;
                let dispatched = false;
                try {
                  // A completed save cannot precede a stale Start. The last
                  // local/feature check follows all browser awaits; only an
                  // actual dispatch attempt can leave an ambiguous receipt.
                  await verify();
                  if (evaluation && !await contextStillCurrent()) throw problem('Committed repository context changed; evaluate again before starting.');
                  await checkAuthority(initial, false, evaluation);
                  await click(() => { dispatched = true; });
                  if (!dispatched) throw problem('The verified browser Start was not dispatched.');
                } catch (error) {
                  if (!dispatched) {
                    await releaseUndispatched(initial, candidate, receipt);
                    reserved = false;
                  }
                  throw error;
                }
              });
            });
            phase = 'confirmation';
            const confirmed = await confirmAttempt(target, false, expectedReceipt);
            reserved = !confirmed;
            await note(target, confirmed ? 'started' : 'uncertain', confirmed ? 'Stitch confirmed the task was created.' : 'Start was clicked; awaiting exact task confirmation. No additional Start until confirmed.', candidate.itemId, mode);
            return confirmed ? 'started' : 'uncertain';
          }, { session: group.session, beforeOpen: () => checkAuthority(initial, dryRun, evaluation) }).finally(markBrowserVisit);
          if (outcome === 'uncertain') {
            // Only the exact original reservation can be confirmed. Never
            // retry an uncertain click, even when a delayed read remains false.
            if (!expectedReceipt || !await confirmDelayed(initial, expectedReceipt, group, evaluation, contextStillCurrent)) {
              await note(target, 'uncertain', 'Start was clicked, but task creation is still not confirmed after bounded readback. No additional Start will run for this repository.', candidate.itemId, mode);
              break;
            }
            reserved = false;
            // A delayed 429 is checked by the next gap or terminal close,
            // after the exact confirmed outcome has reached the app report.
          }
        }
      }
      // Direct runs own this tab. Close it inside the outcome boundary so a
      // final delayed 429 still records the install-wide cooldown.
      if (!browserGroup) await closeBrowserGroup(group);
    } catch (failure) {
      let error = failure;
      // A delayed official navigation may have returned 429 during the quiet
      // gap, even if a local disable interrupted that wait. Preserve the hold.
      try { group.session?.checkNavigation?.(); } catch (navigationError) { error = navigationError; }
      if (!browserGroup) error = await finishFailedBrowserGroup(group, error);
      const rateLimited = ['cli-rate-limited', 'browser-rate-limited'].includes(error?.stitchReason);
      if (!initial || !await feature() && !reserved && !rateLimited) throw error;
      const rateLimitUntil = rateLimited ? new Date(now() + initial.intervalMinutes * CHECK_MS).toISOString() : undefined;
      const message = reserved ? 'A Start may have been dispatched. No retry; wait for Stitch to confirm the previously attempted recommendation.'
        : safeFailure(error, phase, Boolean(evaluation));
      const detail = rateLimited ? `${message} All automatic Stitch checks pause for ${initial.intervalMinutes} minutes; do not retry repeatedly.` : message;
      await note(target, reserved ? 'uncertain' : ['cli-network-error', 'cli-rate-limited', 'browser-rate-limited', 'cli-unavailable'].includes(error?.stitchReason) ? 'error' : 'held', boundedDeliveryReason(detail), candidate?.itemId, mode, rateLimitUntil);
    } finally {
      try {
        if (!browserGroup) await closeBrowserGroup(group);
      } finally {
        running = null;
        await releaseOperation();
        await changed();
        if (!evaluation) wakeEvaluation();
      }
    }
    return status();
  }
  async function queueRun(target, options = {}) {
    const entry = await getEntry(target);
    if (!entry) throw problem('Save this Stitch loop first.', 'STITCH_BROWSER_NOT_FOUND', 404);
    if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
    if (evaluationMode(await store.read(), target.appId, entry)) throw problem('This app uses CoS evaluation. Run the app-level scheduled task instead.');
    if (options.dryRun === false && (!entry.enabled || entry.dryRun)) throw problem('Enable this loop and turn off dry-run before starting recommendations.');
    if (running || evaluationActive) throw problem('Another Stitch loop check is running.');
    // The HTTP request admits the run, not the entire cohort. The owner can
    // disable or change the saved loop while checks are in progress; every
    // subsequent Start revalidates the revision and current feature grant.
    // Reserve before replying that the detached run was accepted. Holding
    // maintenance must be visible as a refusal, not a swallowed async failure.
    const releaseOperation = beginOperation();
    run(target, options, releaseOperation).catch(() => console.log('⚠️ Stitch browser operation ended; inspect recent activity.'));
    return status();
  }
  async function tick() {
    if (checking || running || evaluationActive || !await feature()) return;
    checking = true;
    try {
      const currentTime = now();
      const state = await store.read();
      const saved = state.entries;
      // The provider credential is shared across loops. A typed, persisted
      // rate-limit cooldown applies even when the affected loop is disabled
      // or a later manual check succeeded, and survives a restart.
      if (allHolds(state) > currentTime) return;
      const entries = saved.filter(entry => entry.enabled && !evaluationMode(state, entry.appId, entry))
        .map(entry => ({ entry, at: lastCheckAt(entry) }))
        .filter(({ entry, at }) => !at || currentTime - at >= entry.intervalMinutes * CHECK_MS)
        .sort((a, b) => a.at - b.at);
      const entry = entries[0]?.entry;
      if (entry) await run(entry, { dryRun: entry.dryRun, scheduled: true });
    } finally { checking = false; }
  }
  async function reconcile() {
    const featureEnabled = await feature();
    if (!featureEnabled) pacing?.controller.abort();
    const state = await store.read();
    const enabled = featureEnabled && state.entries.some(entry => entry.enabled && !evaluationMode(state, entry.appId, entry));
    if (enabled && !timer) {
      timer = setInterval(() => tick().catch(() => console.log('⚠️ Stitch browser check deferred; inspect Stitch configuration.')), CHECK_MS);
      timer.unref?.();
    } else if (!enabled && timer) {
      clearInterval(timer);
      timer = null;
    }
  }
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  return { status, save, remove, saveEvaluation, prepareEvaluation, preflightEvaluationRequest, beginManualRankHandoff, executeEvaluation, recordEvaluation, checkEvaluationGrant, run, queueRun, discoverApp, roster, findWorkspaceUrl, switchNativeMode, tick, reconcile, stop };
}
const automation = createStitchBrowserAutomation({
  modelBusy: async (appId, preflight) => (await import('./evaluationTask.js')).hasPreparedStitchEvaluation(preflight ? null : appId),
  manualPending: async appId => (await (await import('../taskSchedule.js')).getOnDemandRequests()).some(request => request.appId === appId && request.taskType === STITCH_EVALUATION_TASK_TYPE && isUserOriginRequest(request)),
});
export const getStitchBrowserStatus = automation.status;
export const saveStitchBrowserLoop = automation.save;
export const deleteStitchBrowserLoop = automation.remove;
export const saveStitchEvaluationApp = automation.saveEvaluation;
export const prepareStitchEvaluation = (appId, options) => automation.prepareEvaluation(appId, { ...options, deferRanks: true });
export const preflightStitchEvaluationRequest = automation.preflightEvaluationRequest;
export const beginStitchManualRankHandoff = automation.beginManualRankHandoff;
export const executeStitchEvaluation = automation.executeEvaluation;
export const recordStitchEvaluation = automation.recordEvaluation;
export const validateStitchEvaluationGrant = automation.checkEvaluationGrant;
export const runStitchBrowserLoop = automation.queueRun;
export const discoverStitchBrowserApp = automation.discoverApp;
export const discoverStitchBrowserRoster = automation.roster;
export const findStitchBrowserWorkspaceUrl = automation.findWorkspaceUrl;
export const switchStitchBrowserNativeMode = automation.switchNativeMode;
let subscribed = false;
export function startStitchBrowserSchedule() {
  if (!subscribed) {
    subscribed = true;
    settingsEvents.on('settings:updated', () => {
      automation.reconcile().catch(() => console.log('⚠️ Stitch browser schedule deferred; inspect Stitch configuration.'));
      defaultNotify().catch(() => {});
    });
  }
  return automation.reconcile();
}
