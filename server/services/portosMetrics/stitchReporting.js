/**
 * Optional outbound reporting of the PortOS Metrics report to a Google Stitch
 * Loop workspace, so Stitch's improvement loops can measure PortOS use.
 *
 * Reports require the generic `stitch-loop` feature, explicit reporting opt-in
 * and a saved workspace. Generic Stitch authentication and discovery remain
 * available without reporting; no metrics are prepared or sent while opted out. The Stitch CLI is an optional npm runtime
 * (`server/runtimes/stitch`) provisioned on the first send.
 *
 * What leaves the machine is exactly the aggregate report from `./report.js`
 * (counts, scores, percentages and dates): the same object the Insights tab
 * shows. One rolling Stitch context is created once and then edited in place,
 * so the workspace holds the current snapshot rather than a growing pile.
 *
 * Auth, first match wins: a Google sign-in through the CLI's own `stitch
 * login` (started from the reporting card; the session lives in
 * `~/.stitch/credentials.json`), then a Stitch API key saved in PortOS (the
 * `stitch` credential in the machine-local private key store), then
 * STITCH_API_KEY in the PortOS environment or install `.env`. A key reaches
 * only the CLI, as STITCH_API_KEY. The sign-in comes first because Loop's API
 * refuses API keys and wants a Google principal. Status reports only which
 * one applies.
 *
 * Storage: file-primary — the `portosMetricsStitch` slice of machine-local
 * `data/settings.json` (workspace id, context id, last result; the saved key
 * lives in `data/private/api-keys.json`). Never federated: each install
 * reports, or not, on its own. Losing it only means the next send creates a
 * new context.
 */

import { spawn as spawnChild } from '../../lib/childProcess.js';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { ServerError } from '../../lib/http/serverError.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { isPlainObject } from '../../lib/objects.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { resolveInstanceFeature } from '../../lib/instanceFeatureRegistry.js';
import { dispatchWithSettingsSnapshot, getSettings, settingsEvents, updateSettingsWith } from '../settings.js';

export const STITCH_FEATURE_ID = 'stitch-loop';
export const STITCH_SETTINGS_KEY = 'portosMetricsStitch';
export const STITCH_DATA_SOURCE = 'portos-metrics';
export const STITCH_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const STITCH_CONTEXT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DESCRIPTION = 'Daily aggregate PortOS product metrics from one private install: POST (daily cognitive exercise) use, adherence and streaks, per-domain score trends, memory practice and skill retention, creative feedback coverage, and a 30-day daily series. Counts, scores, percentages and dates only; "unavailable" means a read failed, not zero activity; "disabled" means the feature is off.';
const CLI_TIMEOUT_MS = 60_000;
const SEND_INTERVAL_MS = 23 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const ERROR_MAX_CHARS = 300;
const LOGIN_URL_TIMEOUT_MS = 20_000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const GOOGLE_AUTH_URL_PATTERN = /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+/;
const WORKSPACE_LABEL_MAX = 120;

const flight = createSingleFlight();

/** Normalize the stored slice; anything malformed reads as unset rather than throwing. */
export function normalizeStitchSettings(raw) {
  const value = isPlainObject(raw) ? raw : {};
  const text = (field, pattern) => (typeof value[field] === 'string' && pattern.test(value[field]) ? value[field] : null);
  const at = (field) => (typeof value[field] === 'string' && Number.isFinite(Date.parse(value[field])) ? value[field] : null);
  return {
    reportingEnabled: value.reportingEnabled === true,
    workspaceId: text('workspaceId', STITCH_WORKSPACE_ID_PATTERN),
    contextId: text('contextId', STITCH_CONTEXT_ID_PATTERN),
    lastSentAt: at('lastSentAt'),
    lastAttemptAt: at('lastAttemptAt'),
    lastError: typeof value.lastError === 'string' && value.lastError ? value.lastError.slice(0, ERROR_MAX_CHARS) : null,
  };
}

async function readStitchSettings() {
  return normalizeStitchSettings((await getSettings())?.[STITCH_SETTINGS_KEY]);
}

// Fields outside the normalized shape (the saved API key, which the settings
// store moves to the private key store) must survive every write: dropping
// one would read as the owner clearing it.
const withSlice = (current, next) => ({
  ...current,
  [STITCH_SETTINGS_KEY]: { ...(isPlainObject(current?.[STITCH_SETTINGS_KEY]) ? current[STITCH_SETTINGS_KEY] : {}), ...next },
});


const savedApiKey = (settings) => {
  const value = settings?.[STITCH_SETTINGS_KEY]?.apiKey;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

/** Where a `stitch login` session lives for the user PortOS runs as. */
export const stitchLoginPath = (env = process.env) => join(env.HOME || homedir(), '.stitch', 'credentials.json');

export async function hasStitchLogin(env = process.env) {
  return access(stitchLoginPath(env)).then(() => true, () => false);
}

/**
 * Which credential the CLI will use, and the key to hand it. `source` is one
 * of settings | env | env-file | cli | none (the Credentials page's labels).
 */
export async function resolveStitchAuth({ settings, env = process.env, envFile } = {}) {
  if (await hasStitchLogin(env)) return { source: 'cli', apiKey: null };
  const fromSettings = savedApiKey(settings ?? await getSettings());
  if (fromSettings) return { source: 'settings', apiKey: fromSettings };
  if (env.STITCH_API_KEY?.trim()) return { source: 'env', apiKey: env.STITCH_API_KEY.trim() };
  const file = envFile ?? await (await import('../credentialInventory.js')).loadInstallEnvFile();
  const fromFile = file.get?.('STITCH_API_KEY')?.trim();
  if (fromFile) return { source: 'env-file', apiKey: fromFile };
  return { source: 'none', apiKey: null };
}

export async function getStitchReportingStatus() {
  const settings = await getSettings();
  const [enabled, auth] = await Promise.all([isInstanceFeatureEnabled(STITCH_FEATURE_ID), resolveStitchAuth({ settings })]);
  return { enabled, ...normalizeStitchSettings(settings?.[STITCH_SETTINGS_KEY]), auth: { source: auth.source } };
}

/** Save (or clear, with null) the workspace. A new workspace starts a new context. */
export async function saveStitchWorkspace(workspaceId) {
  await assertFeatureOn();
  await updateSettingsWith(current => {
    const stored = normalizeStitchSettings(current?.[STITCH_SETTINGS_KEY]);
    const next = stored.workspaceId !== workspaceId
      ? { ...stored, workspaceId, reportingEnabled: false, contextId: null, lastSentAt: null, lastAttemptAt: null, lastError: null }
      : stored;
    return withSlice(current, next);
  }, { actor: 'user' });
  return getStitchReportingStatus();
}

/** Explicit opt-in is separate from selecting a reporting destination or authenticating. */
export async function saveStitchReportingEnabled(reportingEnabled, expectedWorkspaceId) {
  await assertFeatureOn();
  await updateSettingsWith(current => {
    const stored = normalizeStitchSettings(current?.[STITCH_SETTINGS_KEY]);
    if (reportingEnabled && !stored.workspaceId) {
      throw new ServerError('Save a Stitch Loop workspace id first.', { status: 409, code: 'STITCH_WORKSPACE_MISSING' });
    }
    if (reportingEnabled && stored.workspaceId !== expectedWorkspaceId) {
      throw new ServerError('The reporting workspace changed. Refresh before enabling metrics reporting.', { status: 409, code: 'STITCH_CONFIGURATION_CHANGED' });
    }
    return withSlice(current, { ...stored, reportingEnabled: reportingEnabled === true });
  }, { actor: 'user' });
  return getStitchReportingStatus();
}

/** The exact context payload PortOS sends: the aggregate report and nothing else. */
export function buildStitchContextPayload(report) {
  return { dataSource: STITCH_DATA_SOURCE, description: DESCRIPTION, data: report };
}

/**
 * Child environment for the CLI: only what it needs to find its stored login
 * or API key and the workspace. PortOS's own tokens and secrets stay out.
 */
export function stitchCliEnv(workspaceId, env = process.env, apiKey = null) {
  const passthrough = ['SystemRoot', 'SystemDrive', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP'];
  return {
    HOME: env.HOME || homedir(),
    PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter),
    ...Object.fromEntries(passthrough.filter((key) => env[key]).map((key) => [key, env[key]])),
    ...(apiKey ? { STITCH_API_KEY: apiKey } : {}),
    ...(workspaceId ? { STITCH_WORKSPACE: workspaceId } : {}),
    // Loop commands (contexts, workspaces) sit behind a CLI experiment. Turn it
    // on for PortOS's own calls rather than editing the owner's ~/.stitch.json.
    STITCH_YOLO: 'loop',
    // Never open a browser from a background send; signing in is the owner's action.
    STITCH_NO_BROWSER: '1',
  };
}

/** Pull a context id out of CLI JSON output: `{ id }`, `{ name: 'workspaces/w/contexts/<id>' }`, or wrapped in `item`. */
export function parseStitchContextId(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '').trim());
  } catch {
    return null;
  }
  // The CLI wraps results as `{ success, data }`.
  const body = isPlainObject(parsed?.data) ? parsed.data : parsed;
  const item = isPlainObject(body?.item) ? body.item : body;
  if (!isPlainObject(item)) return null;
  const candidate = typeof item.id === 'string' ? item.id
    : typeof item.name === 'string' ? item.name.split('/contexts/')[1] : null;
  return candidate && STITCH_CONTEXT_ID_PATTERN.test(candidate) ? candidate : null;
}

const cliFailure = (result) => {
  const text = scrubHomePath(`${result.stderr || ''} ${result.stdout || ''}`).replace(/\s+/g, ' ').trim();
  if (result.timedOut) return 'The Stitch CLI timed out.';
  if (/NEEDS_LOOP_AUTH|NEEDS_STITCH_AUTH|AUTH_FAILED|AUTH_REQUIRED|not signed in|unauthenticated|401/i.test(text)) {
    return 'Stitch did not accept the sign-in. Press Sign in with Google on the Stitch setup card, then retry.';
  }
  return (text || `The Stitch CLI exited with code ${result.code ?? 'unknown'}.`).slice(0, ERROR_MAX_CHARS);
};

/** Preserve recognized workspace entries for the picker; completeness requires explicit evidence. */
function parseStitchWorkspaceResponse(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '').trim());
  } catch {
    return null;
  }
  if (parsed?.success === false) return null;
  const body = isPlainObject(parsed) && 'data' in parsed ? parsed.data : parsed;
  const list = Array.isArray(body) ? body
    : Array.isArray(body?.workspaces) ? body.workspaces
      : Array.isArray(body?.items) ? body.items : null;
  if (!list) return null;
  const seen = new Set();
  const workspaces = list.flatMap((item) => {
    if (!isPlainObject(item)) return [];
    const id = typeof item.id === 'string' ? item.id
      : typeof item.name === 'string' && item.name.startsWith('workspaces/') ? item.name.slice('workspaces/'.length) : null;
    if (!id || !STITCH_WORKSPACE_ID_PATTERN.test(id) || seen.has(id)) return [];
    seen.add(id);
    const named = [item.displayName, item.title].find((value) => typeof value === 'string' && value.trim());
    return [{ id, label: (named || id).trim().slice(0, WORKSPACE_LABEL_MAX) }];
  });
  const complete = body?.isTruncated === false && workspaces.length === list.length
    && (body.returnedCount === undefined || body.returnedCount === list.length)
    && !body.nextPageToken && !parsed?.nextPageToken && parsed?.isTruncated !== true;
  return { workspaces, complete };
}

export function parseStitchWorkspaces(stdout) {
  return parseStitchWorkspaceResponse(stdout)?.workspaces ?? null;
}

async function runStitch(cliPath, args, workspaceId, apiKey, spawn) {
  return spawn(process.execPath, [cliPath, ...args, '--format', 'json'], {
    env: stitchCliEnv(workspaceId, process.env, apiKey), timeoutMs: CLI_TIMEOUT_MS, shell: false,
  });
}

const readMetricsReport = () => import('./report.js').then(({ getPortosMetricsReport }) => getPortosMetricsReport());

async function loadStitchCli() {
  const { loadOptionalNpmRuntime } = await import('../optionalRuntimes/npmRuntime.js');
  return (await loadOptionalNpmRuntime('stitch')).stitchCliPath;
}

/** Refuse Stitch work while the feature is off, so an off install never installs or spawns the CLI. */
async function assertFeatureOn() {
  if (!(await isInstanceFeatureEnabled(STITCH_FEATURE_ID))) {
    throw new ServerError('Stitch is off for this install. Turn it on in Settings > Features first.', { status: 409, code: 'STITCH_REPORTING_DISABLED' });
  }
}

/** The workspaces the current sign-in can see, for the picker. */
export async function listStitchWorkspaces({ deps = {} } = {}) {
  const { spawn = bufferedSpawn, loadCli = loadStitchCli, resolveAuth = resolveStitchAuth } = deps;
  await assertFeatureOn();
  const { source, apiKey } = await resolveAuth();
  if (source === 'none') {
    throw new ServerError('Sign in to Stitch first.', { status: 409, code: 'STITCH_SIGN_IN_REQUIRED' });
  }
  const result = await runStitch(await loadCli(), ['find', 'workspaces', '--no-cache'], null, apiKey, spawn);
  if (!result.success) throw new ServerError(cliFailure(result), { status: 502, code: 'STITCH_LIST_FAILED' });
  const response = parseStitchWorkspaceResponse(result.stdout);
  if (!response) throw new ServerError('Stitch returned workspaces in a shape PortOS does not recognize.', { status: 502, code: 'STITCH_LIST_FAILED' });
  return response;
}

let loginChild = null;

/**
 * Start the Stitch CLI's own Google sign-in (OAuth PKCE with a loopback
 * callback on this machine) and return the sign-in URL for the owner to open.
 * The CLI stays up for a few minutes waiting for Google's redirect, then
 * saves its session in ~/.stitch and exits. The redirect lands on this
 * machine's 127.0.0.1, so it completes only in a browser on this machine.
 */
export async function startStitchLogin({ deps = {} } = {}) {
  const { spawn = spawnChild, loadCli = loadStitchCli } = deps;
  await assertFeatureOn();
  const cliPath = await loadCli();
  if (loginChild) loginChild.kill();
  const child = spawn(process.execPath, [cliPath, 'login'], {
    env: stitchCliEnv(null), shell: false, stdio: ['ignore', 'pipe', 'pipe'],
  });
  loginChild = child;
  const windowTimer = setTimeout(() => child.kill(), LOGIN_WINDOW_MS);
  child.on('exit', (code) => {
    clearTimeout(windowTimer);
    if (loginChild === child) loginChild = null;
    console.log(code === 0 ? '🔐 Stitch sign-in finished' : `🔐 Stitch sign-in ended without completing (exit ${code ?? 'signal'})`);
  });
  return new Promise((resolve, reject) => {
    let output = '';
    const fail = (message) => {
      clearTimeout(urlTimer);
      child.kill();
      reject(new ServerError(message, { status: 502, code: 'STITCH_LOGIN_FAILED' }));
    };
    const urlTimer = setTimeout(() => fail('The Stitch CLI did not offer a sign-in link.'), LOGIN_URL_TIMEOUT_MS);
    const onData = (chunk) => {
      output = `${output}${chunk}`.slice(-8000);
      const url = output.match(GOOGLE_AUTH_URL_PATTERN)?.[0];
      if (!url) return;
      clearTimeout(urlTimer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      resolve({ url });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (error) => fail(`The Stitch CLI could not start: ${error.message}`));
    child.on('exit', () => fail(cliFailure({ stdout: output, stderr: '', code: child.exitCode })));
  });
}

/**
 * Send the current report. `dryRun` validates through the CLI without writing.
 * Refuses (409) while the feature is off or no workspace is saved, so an
 * unconfigured install never installs or spawns anything.
 */
export async function sendStitchReport({ dryRun = false, reason = 'manual', deps = {} } = {}) {
  const { spawn = bufferedSpawn, loadCli = loadStitchCli, readReport = readMetricsReport, resolveAuth = resolveStitchAuth } = deps;
  return flight.run(dryRun ? 'dry-run' : 'send', async () => {
    const status = await getStitchReportingStatus();
    assertSendable(status);
    // The configuration that authorized this send. Preparing the report and the
    // first CLI download can take a while; if the owner turns reporting off or
    // changes the workspace meanwhile, nothing more is spawned and no late
    // result is written over the new configuration.
    const authorized = { workspaceId: status.workspaceId, contextId: status.contextId, reportingEnabled: true };
    const payload = JSON.stringify(buildStitchContextPayload(await readReport()));
    const cliPath = await loadCli();
    const attemptAt = new Date().toISOString();
    const run = async (args) => {
      const { apiKey } = await resolveAuth();
      // Credential resolution may await filesystem I/O. Read the latest
      // consent and feature atomically with dispatch, after all that work.
      // The settings lane does not wait for the child to exit.
      const { result } = await dispatchWithSettingsSnapshot(({ settings, corrupt }) => {
        const status = { enabled: resolveInstanceFeature(STITCH_FEATURE_ID, settings, { corrupt }).enabled,
          ...normalizeStitchSettings(settings?.[STITCH_SETTINGS_KEY]) };
        assertStillAuthorized(status, authorized);
        return runStitch(cliPath, [...args, '--json', payload, ...(dryRun ? ['--dry-run'] : [])], authorized.workspaceId, apiKey, spawn);
      });
      return result;
    };
    let result;
    let contextId = authorized.contextId;
    if (contextId) {
      result = await run(['edit', 'context', contextId]);
      // The rolling context was deleted in Stitch: start a new one.
      if (!result.success && /NOT_FOUND|not found|404/i.test(`${result.stderr} ${result.stdout}`)) {
        contextId = null;
        result = await run(['create', 'context']);
      }
    } else {
      result = await run(['create', 'context']);
    }
    if (dryRun) {
      if (!result.success) throw new ServerError(cliFailure(result), { status: 502, code: 'STITCH_SEND_FAILED' });
      return { ...status, dryRun: true };
    }
    if (!result.success) {
      const lastError = cliFailure(result);
      console.log(`⚠️ Stitch Loop report not sent (${reason}): ${lastError}`);
      await writeSendResult(authorized, { lastAttemptAt: attemptAt, lastError });
      throw new ServerError(lastError, { status: 502, code: 'STITCH_SEND_FAILED' });
    }
    const nextContextId = contextId || parseStitchContextId(result.stdout);
    console.log(`📈 Stitch Loop report sent (${reason})${nextContextId ? '' : '; context id not reported, the next send creates a new one'}`);
    await writeSendResult(authorized, { contextId: nextContextId, lastSentAt: attemptAt, lastAttemptAt: attemptAt, lastError: null });
    return getStitchReportingStatus();
  });
}

function assertSendable(status) {
  if (!status.enabled) {
    throw new ServerError('Stitch is off for this install. Turn it on in Settings > Features first.', { status: 409, code: 'STITCH_REPORTING_DISABLED' });
  }
  if (!status.workspaceId) {
    throw new ServerError('Save a Stitch Loop workspace id first.', { status: 409, code: 'STITCH_WORKSPACE_MISSING' });
  }
  if (!status.reportingEnabled) {
    throw new ServerError('Enable daily PortOS Metrics reporting before sending a report.', { status: 409, code: 'STITCH_REPORTING_OPT_IN_REQUIRED' });
  }
}

const sameConfiguration = (settings, authorized) => settings.workspaceId === authorized.workspaceId
  && settings.contextId === authorized.contextId && settings.reportingEnabled === authorized.reportingEnabled;

function assertStillAuthorized(status, authorized) {
  assertSendable(status);
  if (!sameConfiguration(status, authorized)) {
    throw new ServerError('The Stitch Loop workspace changed while this report was being prepared, so it was not sent.', { status: 409, code: 'STITCH_CONFIGURATION_CHANGED' });
  }
}

/** Record a send's outcome only if the configuration that authorized it is still the saved one. */
async function writeSendResult(authorized, patch) {
  let applied = false;
  if (!(await isInstanceFeatureEnabled(STITCH_FEATURE_ID))) return false;
  await updateSettingsWith((current) => {
    const stored = normalizeStitchSettings(current?.[STITCH_SETTINGS_KEY]);
    if (!sameConfiguration(stored, authorized)) return current;
    applied = true;
    return withSlice(current, normalizeStitchSettings({ ...stored, ...patch }));
  }, { actor: 'system' });
  if (!applied) console.log('📈 Stitch Loop result not recorded: the workspace changed during the send');
  return applied;
}

/** Whether the daily send is due. A failed attempt waits a full check interval before retrying. */
export function isStitchReportDue(settings, now = Date.now()) {
  if (!settings.reportingEnabled || !settings.workspaceId) return false;
  const lastSent = settings.lastSentAt ? Date.parse(settings.lastSentAt) : null;
  const lastAttempt = settings.lastAttemptAt ? Date.parse(settings.lastAttemptAt) : null;
  if (lastAttempt && now - lastAttempt < CHECK_INTERVAL_MS) return false;
  return lastSent === null || now - lastSent >= SEND_INTERVAL_MS;
}

let timer = null;

async function tick() {
  const status = await getStitchReportingStatus();
  if (!status.enabled || !status.reportingEnabled || !status.workspaceId) {
    stopStitchReportingSchedule();
    return;
  }
  if (isStitchReportDue(status)) await sendStitchReport({ reason: 'daily' });
}

const runTick = () => {
  tick().catch((error) => console.log(`⚠️ Stitch Loop daily report skipped: ${error?.message || error}`));
};

export function stopStitchReportingSchedule() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Start or stop the opt-in daily schedule. Settings changes never send immediately. */
export async function reconcileStitchReportingSchedule({ runImmediately = false } = {}) {
  const enabled = await isInstanceFeatureEnabled(STITCH_FEATURE_ID);
  const settings = await readStitchSettings();
  if (!enabled || !settings.reportingEnabled || !settings.workspaceId) {
    stopStitchReportingSchedule();
    return false;
  }
  if (!timer) {
    timer = setInterval(runTick, CHECK_INTERVAL_MS);
    timer.unref?.();
    if (runImmediately) runTick();
  }
  return true;
}

let subscribed = false;
/** Boot hook: reconcile now and whenever settings (including feature toggles) change. */
export function startStitchReportingSchedule() {
  if (!subscribed) {
    subscribed = true;
    settingsEvents.on('settings:updated', () => {
      reconcileStitchReportingSchedule().catch((error) => console.log(`⚠️ Stitch Loop schedule reconcile skipped: ${error?.message || error}`));
    });
  }
  return reconcileStitchReportingSchedule({ runImmediately: true });
}
