/**
 * Account half of the Codex app-server client: cached readiness, the ChatGPT
 * sign-in state machine, and sign-out.
 *
 * Codex owns the credentials. PortOS never reads `~/.codex/auth.json`, never
 * asks for a token and never persists one; `account/read` is the source of
 * truth. The readiness snapshot is CACHED and separately PEEKABLE:
 * `GET /api/providers` decorates cards from `peekCodexAccountReadiness()`,
 * which never spawns anything.
 */
import { invalidateModelObservation } from '../modelObservation.js';
import {
  CODEX_ERROR_CODES,
  CODEX_NOTIFICATIONS,
  CODEX_RPC,
  deriveCodexAccountStatus,
  describeCodexAccountStatus,
  normalizeCodexAccount,
  normalizeCodexLoginStart,
  normalizeCodexRateLimits,
} from '../../lib/codexAccount.js';
import { call, codexError, resolveCodexBinary } from './transport.js';
import { clearCodexModelCache, clearCodexTextTransportBench } from './modelsAndBench.js';

/**
 * How long a browser sign-in may stay pending before PortOS stops waiting. Long
 * enough for a real OAuth round trip in another tab, short enough that an
 * abandoned flow does not pin the card in `login-pending` until a restart.
 */
const LOGIN_TIMEOUT_MS = 5 * 60_000;
/**
 * Matches the Providers page's poll cadence: a user who just signed in must see
 * `ready` on the next tick, while a page reload landing on top of a poll reuses
 * the answer instead of spawning a second read.
 */
const READINESS_TTL_MS = 15_000;

/** `{ at, readiness }` — the last successful read. `null` = never probed. */
let readinessCache = null;
/** `{ loginId, startedAt, expiresAt, timer }` for a PortOS-initiated login. */
let pendingLogin = null;
/** Synchronous latch for the awaited `account/login/start` window, before `pendingLogin` exists. */
let startingLogin = false;

/**
 * Last failure logged per read (`account` / `quota`), as `code|first line`. The
 * Providers page re-reads every 20s, so an unchanged failure is logged once and
 * a success after a logged failure logs one recovery line.
 */
const loggedReadFailures = new Map();

const logReadFailure = (read, label, err) => {
  const firstLine = String(err.message ?? '').split(/\r?\n/)[0];
  const signature = `${err.code || ''}|${firstLine}`;
  if (loggedReadFailures.get(read) === signature) return;
  loggedReadFailures.set(read, signature);
  console.error(`❌ Codex ${label} failed: ${firstLine}`);
};

const logReadRecovery = (read, label) => {
  if (!loggedReadFailures.delete(read)) return;
  console.log(`✅ Codex ${label} recovered`);
};

/** A sign-in lives inside the shared child, so that child must not be closed while one is open. */
export const isCodexLoginPending = () => startingLogin || pendingLogin !== null;

/** Settle a pending login once, clearing its deadline. */
export const settleLogin = (reason, loginId) => {
  if (!pendingLogin) return;
  // A deadline or completion for an earlier login must not end a newer one.
  if (loginId && loginId !== pendingLogin.loginId) return;
  clearTimeout(pendingLogin.timer);
  pendingLogin = null;
  if (reason) console.log(`🔑 Codex sign-in ${reason}`);
};

/**
 * Account-related server notifications. The account cache is dropped rather
 * than patched: the notification says the state CHANGED, and re-reading
 * `account/read` is one cheap local call, whereas merging a partial payload
 * would invent state PortOS was not told.
 */
export const handleAccountNotification = (method, params) => {
  if (method === CODEX_NOTIFICATIONS.accountUpdated || method === CODEX_NOTIFICATIONS.rateLimitsUpdated) {
    readinessCache = null;
    invalidateModelObservation('codex-account');
    return;
  }
  if (method !== CODEX_NOTIFICATIONS.loginCompleted) return;
  readinessCache = null;
  invalidateModelObservation('codex-account');
  // A sign-in that actually completed changed the ACCOUNT, whoever started it —
  // so the cached catalog belongs to whoever was signed in before, and an
  // auth/quota bench was benching a subscription that is no longer the current
  // one. Both are invalidated ahead of the correlation check below, because a
  // login another Codex client on this host started switches accounts just as
  // completely as one PortOS started.
  if (params?.success !== false) {
    clearCodexModelCache();
    clearCodexTextTransportBench();
  }
  const loginId = typeof params?.loginId === 'string' ? params.loginId : null;
  // A completion for a login PortOS did not start still invalidates the caches
  // above, but must not settle ours.
  if (!pendingLogin || (loginId && loginId !== pendingLogin.loginId)) return;
  settleLogin(params?.success === false ? 'failed' : 'completed');
};

const loginSnapshot = () => (pendingLogin
  ? { loginId: pendingLogin.loginId, startedAt: pendingLogin.startedAt, expiresAt: pendingLogin.expiresAt }
  : null);

const buildReadiness = ({ runtimeInstalled, accountFetched, account, rateLimits, error }) => {
  const status = deriveCodexAccountStatus({
    runtimeInstalled,
    accountFetched,
    account,
    rateLimits,
    loginPending: pendingLogin !== null,
    error,
  });
  return {
    status,
    detail: describeCodexAccountStatus(status, account),
    runtimeInstalled,
    // Published, not derived downstream: `account: null` alone cannot tell a
    // successful read that found no account (SIGNED OUT) from a read that never
    // answered (UNKNOWN), and every consumer would have to re-derive it.
    accountFetched,
    account,
    rateLimits,
    login: loginSnapshot(),
    error,
    checkedAt: Date.now(),
  };
};

/**
 * Read the account and the quota window, and fold both into one readiness
 * verdict.
 *
 * The two reads are independent on purpose. A quota read that fails leaves
 * `rateLimits: null` — NOT FETCHED — and a signed-in account still reports
 * `ready`, because "PortOS could not read the usage window" is not "you are out
 * of quota". Only the account read can move the verdict off `unknown`.
 */
const readReadiness = async () => {
  const runtimeInstalled = resolveCodexBinary() !== null;
  if (!runtimeInstalled) {
    return buildReadiness({ runtimeInstalled: false, accountFetched: false, account: null, rateLimits: null, error: null });
  }

  let account = null;
  let accountFetched = false;
  let error = null;
  try {
    account = normalizeCodexAccount(await call(CODEX_RPC.accountRead));
    accountFetched = true;
    logReadRecovery('account', 'account/read');
  } catch (err) {
    error = { code: err.code || CODEX_ERROR_CODES.protocol, message: err.message };
    logReadFailure('account', 'account/read', err);
  }

  let rateLimits = null;
  if (accountFetched && account) {
    try {
      rateLimits = normalizeCodexRateLimits(await call(CODEX_RPC.rateLimitsRead));
      logReadRecovery('quota', 'rate-limit read');
    } catch (err) {
      // Sentinel, not a verdict: an unread quota stays `null` and the account
      // keeps whatever status it earned.
      logReadFailure('quota', 'rate-limit read', err);
    }
  }

  // Deliberately does NOT clear a bench. `ready` is far weaker evidence than it
  // looks: a per-session budget can be spent while the account's 5h/weekly
  // windows sit at 60%, and a quota read that merely FAILED also lands on
  // `ready` (an unread window is not an exhausted one). Clearing on either would
  // unbench a still-spent subscription on the Providers page's next 15s poll,
  // and loop that way for the whole window. The bench expires on the reset time
  // Codex itself reported; only an explicit sign-in or sign-out clears it early.
  return buildReadiness({ runtimeInstalled: true, accountFetched, account, rateLimits, error });
};

/**
 * The current Codex account readiness, from cache unless `fresh` is set or the
 * cache has aged out.
 *
 * LAZY: the only callers are the Providers page's explicit fetch and an
 * explicitly requested run. Nothing on the boot path may call this.
 */
export async function getCodexAccountReadiness({ fresh = false } = {}) {
  if (!fresh && readinessCache && Date.now() - readinessCache.at < READINESS_TTL_MS) {
    // Recompute the envelope so a login that started or expired since the read
    // is reflected without paying for another round trip — but keep the ORIGINAL
    // `checkedAt`, or a cache hit would claim a freshness it does not have.
    return { ...buildReadiness(readinessCache.readiness), checkedAt: readinessCache.readiness.checkedAt };
  }
  const readiness = await readReadiness();
  readinessCache = { at: Date.now(), readiness };
  return readiness;
}

/**
 * The cached readiness, or `null` when nothing has probed it yet.
 *
 * Spawns nothing and awaits nothing, so `GET /api/providers` can decorate cards
 * with it on a hot cache while a cold one publishes an honest "unprobed"
 * instead of an accusation.
 */
export function peekCodexAccountReadiness({ includeDiagnostics = true } = {}) {
  if (!readinessCache) return null;
  if (Date.now() - readinessCache.at >= READINESS_TTL_MS) return null;
  const { readiness } = readinessCache;
  if (includeDiagnostics || !readiness.error) return readiness;
  // Process and protocol diagnostics may contain absolute host paths.
  return { ...readiness, error: { code: readiness.error.code, message: 'Codex account check failed.' } };
}

/**
 * Start an explicit ChatGPT sign-in and hand back only what the browser needs.
 *
 * Never called implicitly: an OAuth flow is a user action, so this runs from a
 * POST and from nowhere else. A second call while one is pending is refused
 * rather than silently replacing it — two live `loginId`s would leave the
 * completion notification unable to say which flow finished.
 *
 * @param {object} [options]
 * @param {boolean} [options.deviceCode] — use the device-code flow (a URL plus
 *   a short code) instead of opening a browser URL directly.
 */
export async function startCodexChatGptLogin({ deviceCode = false } = {}) {
  if (pendingLogin || startingLogin) {
    throw codexError(CODEX_ERROR_CODES.loginFailed, 'A ChatGPT sign-in is already in progress. Finish or cancel it first.', { status: 409 });
  }
  // Latched before the first await: `pendingLogin` is only set after the RPC
  // answers, so two concurrent starts would both pass the check above.
  startingLogin = true;
  let result;
  try {
    result = await call(CODEX_RPC.loginStart, { type: deviceCode ? 'chatgptDeviceCode' : 'chatgpt' });
  } finally {
    startingLogin = false;
  }
  const login = normalizeCodexLoginStart(result);
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    readinessCache = null;
    settleLogin('timed out', login.loginId);
  }, LOGIN_TIMEOUT_MS);
  timer.unref?.();
  pendingLogin = { loginId: login.loginId, startedAt, expiresAt: startedAt + LOGIN_TIMEOUT_MS, timer };
  readinessCache = null;
  console.log('🔑 Codex ChatGPT sign-in started');
  return { ...login, startedAt, expiresAt: startedAt + LOGIN_TIMEOUT_MS };
}

/**
 * Cancel the sign-in this PortOS started.
 *
 * The id is checked against the pending login before anything is sent, so a
 * stale page cannot cancel a flow the user started afterwards.
 */
export async function cancelCodexChatGptLogin(loginId) {
  if (!pendingLogin || pendingLogin.loginId !== loginId) {
    throw codexError(CODEX_ERROR_CODES.unknownLogin, 'That ChatGPT sign-in is no longer in progress.', { status: 409 });
  }
  try {
    await call(CODEX_RPC.loginCancel, { loginId });
  } finally {
    // The flow is over for PortOS either way: a cancel the app-server refused
    // must not strand the card in `login-pending` forever.
    settleLogin('cancelled');
    readinessCache = null;
  }
  return getCodexAccountReadiness({ fresh: true });
}

/** Sign out of ChatGPT. Codex drops its own credentials; PortOS holds none. */
export async function codexLogout() {
  await call(CODEX_RPC.logout);
  settleLogin('ended by sign-out');
  readinessCache = null;
  clearCodexModelCache();
  // Signing out invalidates whatever the bench was waiting on, and signing back
  // in must not inherit the previous account's cooldown.
  clearCodexTextTransportBench();
  console.log('🔒 Codex ChatGPT account signed out');
  return getCodexAccountReadiness({ fresh: true });
}

/** Shutdown: end any pending login and drop the readiness cache. */
export function stopAccount() {
  settleLogin(null);
  readinessCache = null;
}

export function resetAccount() {
  if (pendingLogin) clearTimeout(pendingLogin.timer);
  pendingLogin = null;
  startingLogin = false;
  readinessCache = null;
  loggedReadFailures.clear();
}
