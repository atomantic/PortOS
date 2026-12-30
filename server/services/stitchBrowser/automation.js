/** Opt-in scheduled and manual Stitch browser Starts, with exact identity/mode checks and a durable single-attempt fence. */
import { setTimeout as delay } from 'node:timers/promises';
import { createMutex } from '../../lib/asyncMutex.js';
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

const CHECK_MS = 60_000;
const BROWSER_VISIT_GAP_MS = 60_000;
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
const getFeature = () => isInstanceFeatureEnabled(STITCH_FEATURE_ID);
const defaultNotify = () => import('../socketIo.js').then(({ emitToOperators }) => emitToOperators('stitch-browser:changed', {}));

async function resolveRepository(appId) {
  const app = await getAppById(appId);
  if (!app || app.archived || !app.repoPath) return null;
  const origin = await getOriginInfo(app.repoPath).catch(() => { throw problem(checkoutUnavailable); });
  if (githubApiHost(origin?.host) !== 'github.com' || !origin.fullName || !origin.repo) return null;
  return { repository: origin.fullName, repoSlug: origin.repo.toLowerCase() };
}

// Dependency injection keeps tests at the real admission boundary without
// using the operator's browser, CLI sign-in, or managed checkout.
export function createStitchBrowserAutomation({ store = createStitchBrowserStore(), feature = getFeature, repo = resolveRepository,
  readMetadata = readStitchMetadata, readAttempt = readStitchAttempt, browser = withStitchBrowser, health = getHealthStatus, cliAuth = async () => (await resolveStitchAuth()).source,
  notify = defaultNotify, now = Date.now, sleep = waitForBrowserGap, createBrowserSession = createStitchBrowserSession, runtimeReady = isStitchRuntimeReady, discover = discoverStitchLoops, discoverRoster = discoverStitchRoster, resolveWorkspaceUrl = findStitchWorkspaceUrl, switchNative = switchStitchNativeToSuggestions, nativeDispatch = dispatchWithSettingsSnapshot, activeApps = getActiveApps, instanceId = getInstanceId } = {}) {
  let running = null;
  let switchingNative = null;
  let timer = null;
  let checking = false;
  let rosterRead = null;
  let nextBrowserVisitAt = 0;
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
  const replace = (target, fn) => store.update(state => ({ ...state, entries: state.entries.map(entry => matches(entry, target) ? fn(entry) : entry) }));
  async function status() {
    const [state, featureEnabled, browserHealth, source, installed] = await Promise.all([
      store.read(), feature(), health().catch(() => ({ connected: false })), cliAuth(), runtimeReady(),
    ]);
    const blockedUntil = automaticHoldUntil(state.entries);
    return { featureEnabled, browser: { connected: browserHealth?.connected === true }, cli: { signedIn: source !== 'none', authSource: source, runtimeReady: installed }, entries: state.entries, running: running ? [running] : [],
      automaticRateLimitUntil: blockedUntil > now() ? new Date(blockedUntil).toISOString() : null };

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
      const prior = current.entries.find(entry => matches(entry, target));
      if (!prior && current.entries.some(entry => savedBinding(entry, config, identity))) {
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
      if (switchingNative && switchingNative.workspaceId === config.workspaceId && switchingNative.loopId === target.loopId
        && config.enabled && !config.dryRun) throw problem('Wait for the native mode change to finish before enabling live automation.');
      if (prior && (prior.workspaceId !== config.workspaceId || prior.workspaceSlug !== config.workspaceSlug
        || browserRepoSlug !== undefined && prior.repoSlug !== browserRepoSlug || !sameRepo(prior, identity))) {
        throw problem('The existing loop identity is retained for Start deduplication. Configure another loop for a different workspace or repository.');
      }
      if (!prior && aliased && !hasVerifiedUrl(target, config, identity)
        && !(verifiedSavedAliasLoop && state.entries.some(entry => savedBinding(entry, config, identity)))) {
        throw problem('Find and verify the browser workspace URL before using a repository alias.');
      }
      if (state.entries.some(entry => !matches(entry, target) && entry.workspaceId === config.workspaceId && entry.loopId === target.loopId)) {
        throw problem('This Stitch workspace and loop are already configured on another app.');
      }
      if (prior && prior.ownerInstanceId !== ownerInstanceId && config.enabled) throw problem('This loop was configured on a different PortOS installation. Disable it there and save it disabled here before re-enabling.');
      const next = { nativeMode: null, lastResult: null, lastAttemptAt: null, lastStart: null, startedIds: [], history: [], ...prior,
        ...target, ...identity, ...savedConfig, repoSlug: prior?.repoSlug ?? browserRepoSlug ?? identity.repoSlug, ownerInstanceId, revision: (prior?.revision ?? 0) + 1 };
      return { ...state, entries: [...state.entries.filter(entry => !matches(entry, target)), next] };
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
  async function checkAuthority(initial, dryRun) {
    const current = await getEntry(initial);
    const identity = await repo(initial.appId);
    const owner = await instanceId();
    if (owner !== initial.ownerInstanceId || owner === UNKNOWN_INSTANCE_ID) throw problem('This loop belongs to another PortOS installation; Start was refused.');
    if (!await feature() || !current || current.revision !== initial.revision || !identity || !sameRepo(identity, initial)
      || (!dryRun && (!current.enabled || current.dryRun))) throw problem('Feature, app identity or saved loop settings changed; Start was refused.');
    return current;
  }
  // Across loops as well as within a cohort, leave a quiet interval after the
  // previous browser visit. No browser queue or remote reads during the wait.
  async function paceBrowser(initial, dryRun) {
    while (now() < nextBrowserVisitAt) {
      const controller = new AbortController();
      pacing = { target: initial, controller };
      try {
        await sleep(nextBrowserVisitAt - now(), controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        if (pacing?.controller === controller) pacing = null;
      }
      await checkAuthority(initial, dryRun);
    }
    await checkAuthority(initial, dryRun);
  }
  async function confirmAttempt(target, recordReconciliation = false) {
    const current = await getEntry(target);
    if (current?.lastStart?.state !== 'pending') return false;
    if (!await readAttempt(current)) return false;
    await replace(target, entry => ({ ...entry, lastStart: { ...entry.lastStart, state: 'confirmed' } }));
    if (recordReconciliation) await note(target, 'started', 'Stitch now confirms the previously attempted task was created.', current.lastStart.itemId);
    else await changed();
    return true;
  }
  async function reserve(initial, candidate) {
    const at = nowIso(now);
    let previous;
    await store.update(state => {
      const current = state.entries.find(entry => matches(entry, initial));
      if (!current || current.revision !== initial.revision || !current.enabled || current.dryRun) throw problem('Saved loop settings changed; Start was refused.');
      const related = state.entries.filter(entry => sameRepo(entry, current));
      if (related.some(entry => entry.lastStart?.state === 'pending')) throw problem('A prior Start is unconfirmed. Inspect it in Stitch before another Start.');
      if (related.some(entry => entry.startedIds.includes(candidate.itemId))) throw problem('This recommendation was already attempted; it will not be started again.');
      previous = current.lastStart;
      return { ...state, entries: state.entries.map(entry => matches(entry, initial) ? { ...entry, startedIds: [...entry.startedIds, candidate.itemId], lastStart: { at, itemId: candidate.itemId, insightId: candidate.insightId, state: 'pending' } } : entry) };
    });
    return { at, previous };
  }
  async function releaseUndispatched(initial, candidate, receipt) {
    await replace(initial, entry => entry.lastStart?.at === receipt.at && entry.lastStart.itemId === candidate.itemId && entry.lastStart.state === 'pending'
      ? { ...entry, lastStart: receipt.previous, startedIds: entry.startedIds.filter(id => id !== candidate.itemId) } : entry);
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
        const { workspaces } = await discoverRoster().catch(error => {
          throw problem(reasons[error?.stitchReason] || 'Stitch workspace discovery failed. Verify the CLI sign-in and try again.');
        });
        const bindings = [];
        const unavailableApps = [];
        const apps = await activeApps().catch(() => { throw problem('Could not read the managed app registry. Check Apps and refresh discovery.'); });
        for (const app of apps) {
          // A moved, missing or inaccessible checkout cannot prove an origin.
          // Preserve the remote roster and other verified local bindings.
          try {
            const identity = await repo(app.id);
            if (identity) bindings.push({ appId: app.id, appName: app.name, ...identity });
          } catch {
            unavailableApps.push({ appId: app.id, appName: app.name });
          }
        }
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
    if (running) throw problem('Another Stitch operation is running.');
    running = { ...target };
    switchingNative = { ...target, workspaceId: config.workspaceId };
    let dispatchAttempted = false;
    const verifyLocal = async identity => {
      if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
      const current = await repo(target.appId);
      if (!current || !sameRepo(identity, current)) throw problem('The managed repository changed. Refresh discovery.');
      const related = (await store.read()).entries.filter(entry => matches(entry, target)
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
      await changed();
    }
  }
  async function run(target, { dryRun = true, scheduled = false } = {}) {
    if (running) throw problem('Another Stitch loop check is running.');
    running = { appId: target.appId, loopId: target.loopId };
    await changed();
    let initial;
    let candidate;
    let mode;
    let reserved = false;
    let session;
    try {
      initial = await getEntry(target);
      if (!initial) throw problem('Save this Stitch loop first.', 'STITCH_BROWSER_NOT_FOUND', 404);
      if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
      await checkAuthority(initial, dryRun);
      if ((!dryRun || scheduled) && (!initial.enabled || (!dryRun && initial.dryRun))) throw problem('Enable this loop and turn off dry-run before starting recommendations.');
      await replace(target, entry => ({ ...entry, lastAttemptAt: nowIso(now) }));
      const metadata = await readMetadata(initial);
      mode = metadata.mode;
      candidate = metadata.candidate;
      await confirmAttempt(target, true);
      await checkAuthority(initial, dryRun);
      if (mode !== 'CREATE_SUGGESTIONS') {
        await note(target, 'held', `Native Stitch autonomy is ${mode}; switch to CREATE_SUGGESTIONS before using browser Starts.`, undefined, mode);
      } else if (!candidate) {
        await note(target, 'no-candidate', 'No current active rank-one pending recommendation found.', undefined, mode);
      } else {
        // A dry check proves the first pending visible control, not every
        // recommendation. Live runs process the initial cohort at most once.
        // Newly appearing recommendations wait for the next scheduled check.
        const cohort = dryRun ? metadata.pending.slice(0, 1) : [...metadata.pending];
        session = createBrowserSession(initial);
        for (const item of cohort) {
          candidate = item;
          reserved = false;
          if (!metadata.pending.some(value => sameCandidate(value, candidate))) continue;
          const current = await checkAuthority(initial, dryRun);
          if (!dryRun && (current.lastStart?.state === 'pending' || current.startedIds.includes(candidate.itemId))) {
            await note(target, 'held', 'A previous Start is awaiting confirmation or this recommendation was already attempted.', candidate.itemId, mode);
            break;
          }
          session.checkNavigation?.();
          await paceBrowser(initial, dryRun);
          session.checkNavigation?.();
          const outcome = await browser(initial, { ...metadata, candidate }, async control => {
            if (dryRun) {
              await note(target, 'dry-run', `Verified the first pending recommended Start control (1 of ${metadata.pending.length}). No Start was clicked.`, candidate.itemId, mode);
              return 'dry-run';
            }
            await control.start(async ({ verify, click }) => {
              // Read remote authority outside the local grant lock, so a user
              // can save a disable while the network or browser is preparing.
              const fresh = await readMetadata(initial, { insightId: candidate.insightId });
              mode = fresh.mode;
              if (mode !== 'CREATE_SUGGESTIONS' || !fresh.pending.some(value => sameCandidate(candidate, value)) || fresh.workspaceLabel !== metadata.workspaceLabel) throw problem('Stitch native mode or recommendation changed; no Start was attempted.');
              await withGrant(async () => {
                await verify();
                await checkAuthority(initial, false);
                const receipt = await reserve(initial, candidate);
                reserved = true;
                let dispatched = false;
                try {
                  // A completed save cannot precede a stale Start. The last
                  // local/feature check follows all browser awaits; only an
                  // actual dispatch attempt can leave an ambiguous receipt.
                  await verify();
                  await checkAuthority(initial, false);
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
            const confirmed = await confirmAttempt(target);
            reserved = !confirmed;
            await note(target, confirmed ? 'started' : 'uncertain', confirmed ? 'Stitch confirmed the task was created.' : 'Start was clicked, but task creation is not yet confirmed. No additional Start will run for this repository.', candidate.itemId, mode);
            return confirmed ? 'started' : 'uncertain';
          }, { session, beforeOpen: () => checkAuthority(initial, dryRun) }).finally(() => {
            nextBrowserVisitAt = now() + BROWSER_VISIT_GAP_MS;
          });
          if (outcome === 'uncertain') break;
        }
      }
    } catch (failure) {
      let error = failure;
      // A delayed official navigation may have returned 429 during the quiet
      // gap, even if a local disable interrupted that wait. Preserve the hold.
      try { session?.checkNavigation?.(); } catch (navigationError) { error = navigationError; }
      const rateLimited = ['cli-rate-limited', 'browser-rate-limited'].includes(error?.stitchReason);
      if (!initial || !await feature() && !reserved && !rateLimited) throw error;
      const rateLimitUntil = rateLimited ? new Date(now() + initial.intervalMinutes * CHECK_MS).toISOString() : undefined;
      const message = reserved ? 'A Start may have been dispatched. No retry; wait for Stitch to confirm the previously attempted recommendation.'
        : reasons[error?.stitchReason] || (error instanceof ServerError ? error.message : 'Stitch check failed. Verify the browser and CLI sign-ins and try again.');
      const detail = rateLimited ? `${message} All automatic Stitch checks pause for ${initial.intervalMinutes} minutes; do not retry repeatedly.` : message;
      await note(target, reserved ? 'uncertain' : ['cli-network-error', 'cli-rate-limited', 'browser-rate-limited', 'cli-unavailable'].includes(error?.stitchReason) ? 'error' : 'held', detail, candidate?.itemId, mode, rateLimitUntil);
    } finally {
      try {
        await session?.close();
      } finally {
        running = null;
        await changed();
      }
    }
    return status();
  }
  async function queueRun(target, options = {}) {
    const entry = await getEntry(target);
    if (!entry) throw problem('Save this Stitch loop first.', 'STITCH_BROWSER_NOT_FOUND', 404);
    if (!await feature()) throw problem('Turn on Stitch in Settings > Features first.');
    if (options.dryRun === false && (!entry.enabled || entry.dryRun)) throw problem('Enable this loop and turn off dry-run before starting recommendations.');
    if (running) throw problem('Another Stitch loop check is running.');
    // The HTTP request admits the run, not the entire cohort. The owner can
    // disable or change the saved loop while checks are in progress; every
    // subsequent Start revalidates the revision and current feature grant.
    run(target, options).catch(() => console.log('⚠️ Stitch browser operation ended; inspect recent activity.'));
    return status();
  }
  async function tick() {
    if (checking || running || !await feature()) return;
    checking = true;
    try {
      const currentTime = now();
      const saved = (await store.read()).entries;
      // The provider credential is shared across loops. A typed, persisted
      // rate-limit cooldown applies even when the affected loop is disabled
      // or a later manual check succeeded, and survives a restart.
      if (automaticHoldUntil(saved) > currentTime) return;
      const entries = saved.filter(entry => entry.enabled)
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
    const enabled = featureEnabled && (await store.read()).entries.some(entry => entry.enabled);
    if (enabled && !timer) {
      timer = setInterval(() => tick().catch(() => console.log('⚠️ Stitch browser check deferred; inspect Stitch configuration.')), CHECK_MS);
      timer.unref?.();
    } else if (!enabled && timer) {
      clearInterval(timer);
      timer = null;
    }
  }
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  return { status, save, run, queueRun, discoverApp, roster, findWorkspaceUrl, switchNativeMode, tick, reconcile, stop };
}
const automation = createStitchBrowserAutomation();
export const getStitchBrowserStatus = automation.status;
export const saveStitchBrowserLoop = automation.save;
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
