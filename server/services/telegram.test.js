/**
 * Tests for the settings-backed Telegram bot service (server/services/telegram.js).
 *
 * The rate limiter (token bucket) and the "unauthorized chat" rejection are the
 * two behaviors called out in the issue. Neither helper is exported, so they are
 * exercised through the public surface: `init()` wires a fake bot (created via a
 * mocked `createTelegramBot`) and registers the message/callback handlers, and
 * `sendMessage()` drives the token bucket. All external modules are mocked so no
 * network, disk, or real timers are touched.
 *
 * Each test re-imports the module via `loadTelegram()` (resetModules) so the
 * module-level token bucket and `authorizedChatId` start fresh.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TELEGRAM_MAX_RAW_CHARS } from '../lib/telegramMessage.js';

// Shared, mutable holder for the fake bot's captured handlers + spies. Reset in
// beforeEach so each test sees a clean bot. `vi.hoisted` makes it available to
// the hoisted `vi.mock` factory below.
const h = vi.hoisted(() => ({
  textHandlers: [],
  eventHandlers: {},
  sendMessage: null,
  sendMedia: null,
  getMe: null,
  stopPolling: null,
}));

vi.mock('../lib/telegramClient.js', () => ({
  createTelegramBot: vi.fn(() => ({
    getMe: (...a) => h.getMe(...a),
    sendMessage: (...a) => h.sendMessage(...a),
    sendMedia: (...a) => h.sendMedia(...a),
    onText: (regex, fn) => h.textHandlers.push({ regex, fn }),
    on: (event, fn) => { (h.eventHandlers[event] ||= []).push(fn); },
    stopPolling: (...a) => h.stopPolling(...a),
  })),
}));

// Settings supply the token + authorized chat id init() caches. Held in a
// mutable holder so a test can drop the chatId to exercise the "no chatId
// configured" send guard; reset to the default in beforeEach.
const cfg = vi.hoisted(() => ({ settings: null }));
function defaultSettings() {
  return {
    secrets: { telegram: { token: '123456:test-token' } },
    telegram: { chatId: '42', forwardTypes: null },
    backup: { enabled: false },
  };
}
vi.mock('./settings.js', () => ({
  getSettings: vi.fn(async () => cfg.settings),
}));

// A minimal EventEmitter stand-in so init()'s notification subscription works.
const notifEmitter = vi.hoisted(() => {
  const listeners = {};
  return {
    listeners,
    on(event, fn) { (listeners[event] ||= []).push(fn); },
    removeListener(event, fn) {
      listeners[event] = (listeners[event] || []).filter((f) => f !== fn);
    },
    emit(event, ...args) { (listeners[event] || []).forEach((fn) => fn(...args)); },
  };
});

vi.mock('./notifications.js', () => ({
  notificationEvents: notifEmitter,
  NOTIFICATION_TYPES: {
    TASK_APPROVAL: 'task_approval',
    CODE_REVIEW: 'code_review',
    HEALTH_ISSUE: 'health_issue',
    AUTOBIOGRAPHY_PROMPT: 'autobiography_prompt',
    PLAN_QUESTION: 'plan_question',
    DAILY_POST_REMINDER: 'daily_post_reminder',
  },
  getUnreadCount: vi.fn(async () => 0),
}));

vi.mock('./cos/cosState.js', () => ({
  getDomainAutonomyMode: vi.fn(async () => 'execute'),
}));

// These fixtures are uncorrelated notifications; queue-backed delivery is
// covered by telegramForward.test.js. Avoid importing its unrelated app graph.
vi.mock('./reviewActionAdapters.js', () => ({ adaptNotification: vi.fn(() => null) }));

vi.mock('./domainUsage.js', () => ({
  getDomainBudgetStatus: vi.fn(async () => ({ withinBudget: true, exceeded: null })),
  recordDomainUsage: vi.fn(async () => {}),
}));


// Mutable disk stand-in. `strictRead` is what `readJSONFileStrict` returns when
// set (null = "fall through to the persisted `store`, or the caller's default
// when nothing has been written yet"); `writes` records every atomicWrite so a
// test can assert that NOTHING was written. `store` reflects the latest
// atomicWrite payload so a second read-modify-write cycle in the SAME test sees
// the first cycle's persisted state — needed to prove the checkins write queue
// serializes concurrent responses instead of one clobbering the other. Held in
// a hoisted holder because loadTelegram() calls vi.resetModules(), which
// re-evaluates this factory and would otherwise hand each test fresh,
// unreachable spies.
const fu = vi.hoisted(() => ({ strictRead: null, writes: [], store: null }));

// Exhaustive factory (no importActual spread) — every export telegram.js
// imports must be listed here or the access throws "not defined on the mock".
vi.mock('../lib/fileUtils.js', () => ({
  ensureDir: vi.fn(async () => {}),
  PATHS: { data: '/mock/data' },
  readJSONFileStrict: vi.fn(async (_path, def) => fu.strictRead ?? { ok: true, value: fu.store ?? def }),
  formatDuration: vi.fn(() => '1m'),
  atomicWrite: vi.fn(async (path, data) => { fu.writes.push({ path, data }); fu.store = data; }),
}));

// The jail itself is covered by lib/telegramDeliverables.test.js and the bridge
// suite; here the collector hands back a canned validated attachment so the
// direct bot's upload wiring is what's under test.
const dl = vi.hoisted(() => ({ attachments: [] }));
vi.mock('../lib/telegramDeliverables.js', () => ({
  collectNotificationDeliverables: vi.fn(async () => dl.attachments),
  stripDeliverablePaths: vi.fn((text) => text),
}));

vi.mock('./agent/agentManagement.js', () => ({ getActiveAgents: vi.fn(() => []) }));
vi.mock('./identity.js', () => ({
  getGoals: vi.fn(async () => ({ goals: [] })),
  addProgressEntry: vi.fn(async () => ({ id: 'prog-1' })),
  computeGoalVelocity: vi.fn((goal) => (goal.progressHistory ? { percentPerMonth: 12.5 } : null)),
}));
vi.mock('./userTimezone.js', () => ({ userLocalToday: async () => '2026-05-04' }));
vi.mock('../lib/uuid.js', () => ({ v4: vi.fn(() => 'test-uuid') }));

async function loadTelegram() {
  vi.resetModules();
  const { registerLateBoundService } = await import('../lib/lateBoundServices.js');
  registerLateBoundService('agentManagement', () => import('./agent/agentManagement.js'));
  return import('./telegram.js');
}

describe('telegram service', () => {
  let logSpy;
  let errorSpy;

  // The active module instance (set by loadTelegram) so afterEach can always
  // cleanup() — stopping the real health-check interval even if an assertion
  // throws before the in-body cleanup runs.
  let active;

  beforeEach(() => {
    cfg.settings = defaultSettings();
    fu.strictRead = null;
    fu.writes = [];
    fu.store = null;
    active = null;
    h.textHandlers = [];
    h.eventHandlers = {};
    h.sendMessage = vi.fn(async () => ({ message_id: 1 }));
    h.sendMedia = vi.fn(async () => ({ message_id: 2 }));
    dl.attachments = [];
    h.getMe = vi.fn(async () => ({ username: 'example_bot' }));
    h.stopPolling = vi.fn(async () => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (active) {
      await active.cleanup();
      // Each isolated import registers its own shutdown handlers.
      process.removeListener('SIGTERM', active.cleanup);
      process.removeListener('SIGINT', active.cleanup);
    }
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.useRealTimers();
  });

  async function loadTelegramActive() {
    active = await loadTelegram();
    return active;
  }

  function sendCheckinCommand() {
    const { fn } = h.textHandlers.find((t) => t.regex.source.includes('checkin'));
    return fn({ chat: { id: 42 }, text: '/checkin' });
  }

  it('stops a failed startup before returning and can connect again', async () => {
    const telegram = await loadTelegramActive();
    h.getMe.mockRejectedValueOnce(new Error('Temporary validation outage'));
    let finishShutdown;
    const shutdown = new Promise(resolve => { finishShutdown = resolve; });
    h.stopPolling.mockReturnValueOnce(shutdown);

    let initialized = false;
    const failedInit = telegram.init(false).then(() => { initialized = true; });
    await vi.waitFor(() => expect(h.stopPolling).toHaveBeenCalledTimes(1));
    expect(initialized).toBe(false);
    finishShutdown();
    await failedInit;
    expect(telegram.getStatus()).toMatchObject({ connected: false, botUsername: null });
    expect(h.textHandlers).toHaveLength(0);

    await telegram.init(false);
    expect(h.stopPolling).toHaveBeenCalledTimes(1);
    expect(telegram.getStatus()).toMatchObject({ connected: true, botUsername: 'example_bot' });
    const help = h.textHandlers.find(({ regex }) => regex.test('/help'));
    await help.fn({ chat: { id: 42 }, text: '/help' });
    expect(h.sendMessage).toHaveBeenCalledWith('42', expect.stringContaining('PortOS Bot Commands'), { parse_mode: 'HTML' });

    await telegram.cleanup();
    expect(h.stopPolling).toHaveBeenCalledTimes(2);
    expect(telegram.getStatus()).toMatchObject({ connected: false, botUsername: null });
  });

  it.each(['123456:', 'not-a-token', '123456:a/../b'])('starts no bot and schedules no reconnect for a stored malformed token (%j)', async (token) => {
    vi.useFakeTimers();
    cfg.settings.secrets.telegram.token = token;
    const telegram = await loadTelegramActive();
    const { createTelegramBot } = await import('../lib/telegramClient.js');
    await telegram.init(false);
    expect(createTelegramBot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('stored bot token is malformed'));
    expect(errorSpy.mock.calls.flat().join('\n')).not.toContain(token);
  });

  describe('rate limiting (token bucket)', () => {
    it('sends up to the bucket max then rejects further messages in the same window', async () => {
      const telegram = await loadTelegramActive();
      await telegram.init(false);

      const results = [];
      // BUCKET_MAX is 30 in telegram.js; the 31st send must be rate limited.
      for (let i = 0; i < 31; i++) {
        results.push(await telegram.sendMessage(`msg ${i}`));
      }

      const successes = results.filter((r) => r.success).length;
      expect(successes).toBe(30);
      expect(results[30]).toEqual({ success: false, error: 'Rate limit exceeded' });
      // The underlying bot.sendMessage is only called for the 30 that passed the gate.
      expect(h.sendMessage).toHaveBeenCalledTimes(30);
    });

    it('refills the bucket after the refill interval elapses', async () => {
      // Fake timers control both setInterval AND Date.now(), so advancing the
      // clock past REFILL_INTERVAL (60s) makes refillTokens() reset the bucket.
      vi.useFakeTimers();
      const telegram = await loadTelegramActive();
      await telegram.init(false);

      // Exhaust the bucket, confirm the next send is rate limited.
      for (let i = 0; i < 30; i++) await telegram.sendMessage(`msg ${i}`);
      const exhausted = await telegram.sendMessage('over');
      expect(exhausted).toEqual({ success: false, error: 'Rate limit exceeded' });

      // Advance past the 60s refill window; the next send succeeds again.
      await vi.advanceTimersByTimeAsync(60_000);
      const afterRefill = await telegram.sendMessage('after refill');
      expect(afterRefill).toEqual({ success: true });
    });

    it('returns "No chatId configured" when a token is set but chatId is missing', async () => {
      // Token present so init() builds a live bot, but chatId is null — so the
      // send guard must hit the authorizedChatId branch, not the no-bot branch.
      cfg.settings = {
        secrets: { telegram: { token: '123456:test-token' } },
        telegram: { chatId: null, forwardTypes: null },
        backup: { enabled: false },
      };
      const telegram = await loadTelegramActive();
      await telegram.init(false);

      const res = await telegram.sendMessage('hello');
      expect(res).toEqual({ success: false, error: 'No chatId configured' });
      expect(h.sendMessage).not.toHaveBeenCalled();
    });
  });

  it('counts every unread notification in /status', async () => {
    const telegram = await loadTelegramActive();
    const { getUnreadCount } = await import('./notifications.js');
    getUnreadCount.mockResolvedValueOnce(37);
    await telegram.init(false);
    await h.textHandlers.find(({ regex }) => regex.test('/status')).fn({ chat: { id: 42 }, text: '/status' });
    expect(h.sendMessage).toHaveBeenCalledWith('42', expect.stringContaining('<b>Unread notifications:</b> 37'), { parse_mode: 'HTML' });
  });

  it.each([
    ['a saved destination with no enabled value', { destPath: '/backups' }, 'enabled'],
    ['a saved destination with enabled true', { destPath: '/backups', enabled: true }, 'enabled'],
    ['enabled without a destination', { enabled: true, destPath: null }, 'no destination'],
    ['enabled false', { enabled: false, destPath: '/backups' }, 'disabled'],
    ['no backup key at all', undefined, 'no destination'],
  ])('reports the backup state in /status for %s', async (_label, backup, expected) => {
    cfg.settings = { ...defaultSettings(), backup };
    if (backup === undefined) delete cfg.settings.backup;
    const telegram = await loadTelegramActive();
    await telegram.init(false);
    await h.textHandlers.find(({ regex }) => regex.test('/status')).fn({ chat: { id: 42 }, text: '/status' });
    expect(h.sendMessage).toHaveBeenCalledWith('42', expect.stringContaining(`<b>Backup:</b> ${expected}`), { parse_mode: 'HTML' });
  });

  it('says that an answer to an expired check-in question was not recorded', async () => {
    vi.useFakeTimers();
    const telegram = await loadTelegramActive();
    const { getGoals, addProgressEntry } = await import('./identity.js');
    getGoals.mockResolvedValueOnce({ goals: [{ id: 'g1', title: 'Write a book', status: 'active' }] });
    await telegram.init(false);
    await sendCheckinCommand();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const [answer] = h.eventHandlers.message;
    await answer({ chat: { id: 42 }, text: 'Two chapters done' });
    expect(addProgressEntry).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenLastCalledWith('42', expect.stringContaining('was not recorded'), { parse_mode: 'HTML' });
    h.sendMessage.mockClear();
    await answer({ chat: { id: 42 }, photo: [] });
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  describe('unauthorized chat rejection', () => {
    it('rejects a message from a non-authorized chat id and notifies that chat', async () => {
      const telegram = await loadTelegramActive();
      await telegram.init(false);

      const messageHandler = h.eventHandlers.message[0];
      expect(messageHandler).toBeTypeOf('function');

      // A message from chat id 999 (authorized is 42) must be rejected.
      await messageHandler({ chat: { id: 999 }, text: 'let me in' });

      // isAuthorized fires a "not configured for your chat ID" notice to the
      // sender's own chat, not the authorized one.
      expect(h.sendMessage).toHaveBeenCalledWith(
        '999',
        expect.stringContaining('not configured for your chat ID')
      );
    });

    it('does not run command handlers for an unauthorized chat', async () => {
      const telegram = await loadTelegramActive();
      await telegram.init(false);

      // /status is guarded by isAuthorized; find its handler.
      const statusEntry = h.textHandlers.find((t) => t.regex.source.includes('status'));
      expect(statusEntry).toBeDefined();

      h.sendMessage.mockClear();
      await statusEntry.fn({ chat: { id: 999 }, text: '/status' });

      // The only send is the rejection notice — the status report never runs, so
      // getMe/status content is never sent to the unauthorized chat.
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
      expect(h.sendMessage).toHaveBeenCalledWith(
        '999',
        expect.stringContaining('not configured for your chat ID')
      );
    });

  });

  /**
   * Shared notification-forward pipeline (#5688).
   *
   * The message body is now built by lib/telegramMessage.js for BOTH transports.
   * These mirror telegramBridge.test.js so a change that pleases one transport
   * cannot silently regress the other.
   */
  describe('notification forwarding (#5688)', () => {
    async function forward(notification) {
      const telegram = await loadTelegramActive();
      await telegram.init(false);
      h.sendMessage.mockClear();
      notifEmitter.emit('added', notification);
      // Wait for observable delivery: lazy adapter imports can take more than
      // a fixed number of event-loop turns on a cold or contended CI worker.
      await vi.waitFor(() => expect(h.sendMessage).toHaveBeenCalled());
      return h.sendMessage.mock.calls[0];
    }

    it('uploads each validated deliverable to the authorized chat before the text (#17398)', async () => {
      const attachment = { path: '/mock/data/images/d.png', filename: 'd.png', method: 'sendPhoto', field: 'photo', caption: null, size: 3, rawTokens: [] };
      dl.attachments = [attachment];
      await forward({ type: 'creative_commission', title: 'Commission ready', description: 'ready', priority: 'low' });
      await vi.waitFor(() => expect(h.sendMedia).toHaveBeenCalled());
      expect(h.sendMedia).toHaveBeenCalledWith('42', attachment);
      expect(h.sendMedia.mock.invocationCallOrder[0]).toBeLessThan(h.sendMessage.mock.invocationCallOrder[0]);
    });

    it('reports an upload failure without reconnecting the bot (#17398)', async () => {
      const telegram = await loadTelegramActive();
      await telegram.init(false);
      h.sendMedia = vi.fn(async () => { throw new Error('Bad Request: wrong file'); });
      const result = await telegram.sendMedia({ filename: 'd.png', method: 'sendPhoto' });
      expect(result).toEqual({ success: false, error: 'Send failed' });
      expect(telegram.getStatus().connected).toBe(true);
    });

    it('does not produce an unhandled rejection when getDomainAutonomyMode rejects', async () => {
      const telegram = await loadTelegramActive();
      await telegram.init(false);
      const { getDomainAutonomyMode } = await import('./cos/cosState.js');
      getDomainAutonomyMode.mockRejectedValueOnce(new Error('cos state store down'));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // Direct bot listens via notificationEvents.on('added', forwardNotification)
      // Since EventEmitter ignores returned promises, forwardNotification returning or resolving
      // without rejection is verified by the promise not leaking to process unhandledRejection.
      const listeners = notifEmitter.listeners?.added || [];
      // or directly invoke the listener:
      await expect(
        Promise.all(listeners.map((fn) => fn({
          type: 'health_issue',
          title: 'Store down',
          priority: 'high',
        })))
      ).resolves.toBeDefined();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('📱 Telegram forward failed for health_issue: cos state store down')
      );
    });

    it('truncates a body past the raw cap before escaping it', async () => {
      // '&' sits exactly on the cut: escaping first would leave a split '&am'.
      const call = await forward({
        type: 'health_issue',
        title: 'Long one',
        priority: 'low',
        description: `${'a'.repeat(TELEGRAM_MAX_RAW_CHARS - 1)}&${'b'.repeat(200)}`,
      });

      const bodyLine = call[1].split('\n')[1];
      expect(bodyLine.endsWith('&amp;…')).toBe(true);
      expect(bodyLine).not.toContain('b');
    });

    it.each([
      ['null', null],
      ['empty', []],
      ['explicitly configured', ['daily_post_reminder']],
    ])('never forwards daily_post_reminder when forwardTypes is %s', async (_label, forwardTypes) => {
      cfg.settings.telegram.forwardTypes = forwardTypes;
      const telegram = await loadTelegramActive();
      await telegram.init(false);
      const { getDomainAutonomyMode } = await import('./cos/cosState.js');
      getDomainAutonomyMode.mockClear();
      h.sendMessage.mockClear();

      const listeners = notifEmitter.listeners?.added || [];
      expect(listeners).toHaveLength(1);
      await Promise.all(listeners.map((fn) => fn({
        id: 'post-reminder-1',
        type: 'daily_post_reminder',
        title: "Today's POST is still open",
        description: "You haven't completed a Power On Self Test session today.",
        priority: 'low',
        metadata: { actionId: 'product:daily-post', occurrence: '2026-12-23' },
      })));

      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(getDomainAutonomyMode).not.toHaveBeenCalled();
    });

    it('suppresses daily_post_reminder before dry-run logging so no false Telegram send is logged', async () => {
      cfg.settings.telegram.forwardTypes = ['daily_post_reminder'];
      const telegram = await loadTelegramActive();
      await telegram.init(false);
      const { getDomainAutonomyMode } = await import('./cos/cosState.js');
      getDomainAutonomyMode.mockResolvedValueOnce('dry-run');
      getDomainAutonomyMode.mockClear();
      logSpy.mockClear();
      h.sendMessage.mockClear();

      const listeners = notifEmitter.listeners?.added || [];
      await Promise.all(listeners.map((fn) => fn({
        id: 'post-reminder-dry',
        type: 'daily_post_reminder',
        title: "Today's POST is still open",
        priority: 'low',
        metadata: { actionId: 'product:daily-post', occurrence: '2026-12-23' },
      })));

      expect(h.sendMessage).not.toHaveBeenCalled();
      expect(getDomainAutonomyMode).not.toHaveBeenCalled();
      const logged = logSpy.mock.calls.map((c) => c.join(' '));
      expect(logged.some((line) => line.includes('[dry-run]') || line.includes('post-reminder-dry'))).toBe(false);
    });
  });

  /**
   * Strict-read regression (#4115).
   *
   * `handleCheckinResponse` is `loadCheckins → push → atomicWrite`. While the
   * read swallowed unreadable files, a corrupt checkins.json read as
   * { checkins: [] }, so answering one check-in wrote a ONE-entry log over the
   * user's whole check-in history.
   *
   * The fix uses a null sentinel rather than a throw: every caller runs inside a
   * `bot.on(...)` handler that node-telegram-bot-api never awaits, so a
   * rejection would leak as an unhandled rejection instead of reaching a caller.
   */
  describe('check-in log strict reads (#4115)', () => {
    async function armPendingCheckin(telegram) {
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({ goals: [{ id: 'g1', title: 'Example Goal', status: 'active', progress: 40 }] });
      await telegram.init(false);
      await sendCheckinCommand();
      h.sendMessage.mockClear();
    }

    it('does not overwrite an unreadable check-in log when an answer arrives', async () => {
      const telegram = await loadTelegramActive();
      await armPendingCheckin(telegram);

      // The log becomes unreadable between asking and answering.
      fu.strictRead = { ok: false, value: { checkins: [] } };
      fu.writes = [];

      const msgHandler = h.eventHandlers.message[0];
      await msgHandler({ chat: { id: 42 }, text: 'Made good progress' });

      expect(fu.writes, 'a one-entry log must never replace the real history').toEqual([]);
      expect(h.sendMessage).toHaveBeenCalledWith(
        '42',
        expect.stringContaining('Nothing was overwritten'),
        expect.anything(),
      );
    });

    it('records the answer normally when the log is readable', async () => {
      const telegram = await loadTelegramActive();
      await armPendingCheckin(telegram);
      fu.writes = [];

      const msgHandler = h.eventHandlers.message[0];
      await msgHandler({ chat: { id: 42 }, text: 'Made good progress' });

      expect(fu.writes).toHaveLength(1);
      // Ids and times only: the question and the answer stay out of the log.
      expect(Object.keys(fu.writes[0].data.checkins[0]).sort()).toEqual(['answeredAt', 'askedAt', 'goalId', 'id']);
    });

    const row = (goalId, askedAt, extra = {}) => ({ id: `row-${goalId}`, goalId, askedAt, answeredAt: askedAt, ...extra });

    it('drops rows of deleted goals on the next answer, and keeps older text of live ones', async () => {
      const telegram = await loadTelegramActive();
      await armPendingCheckin(telegram);
      const old = row('g1', '2026-01-02T00:00:00.000Z', { question: 'Old question', response: 'Old answer' });
      fu.store = { checkins: [old, row('gone', '2026-01-01T00:00:00.000Z', { response: 'Removed' })] };

      await h.eventHandlers.message[0]({ chat: { id: 42 }, text: 'Made good progress' });

      expect(fu.store.checkins).toHaveLength(2);
      expect(fu.store.checkins[0]).toEqual(old);
      expect(fu.store.checkins[1].goalId).toBe('g1');
    });

    it('keeps every row when the goals cannot be read', async () => {
      const telegram = await loadTelegramActive();
      await armPendingCheckin(telegram);
      const { getGoals } = await import('./identity.js');
      getGoals.mockRejectedValueOnce(new Error('Durable data store is unreadable'));
      fu.store = { checkins: [row('g0', '2026-01-01T00:00:00.000Z')] };

      await h.eventHandlers.message[0]({ chat: { id: 42 }, text: 'Made good progress' });

      expect(fu.store.checkins.map((c) => c.goalId)).toEqual(['g0', 'g1']);
    });

    it('asks about the goal that waited longest across old and new rows', async () => {
      const telegram = await loadTelegramActive();
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({ goals: [
        { id: 'g1', title: 'Recent Goal', status: 'active' },
        { id: 'g2', title: 'Waiting Goal', status: 'active' },
      ] });
      fu.store = { checkins: [
        row('g1', '2026-03-01T00:00:00.000Z'),
        row('g2', '2026-02-01T00:00:00.000Z', { question: 'Old question', response: 'Old answer' }),
      ] };
      await telegram.init(false);
      await sendCheckinCommand();
      expect(h.sendMessage).toHaveBeenLastCalledWith('42', expect.stringContaining('Waiting Goal'), expect.anything());
    });

    it('logs the answer on the goal with the day of the user, cut to what the field holds', async () => {
      const telegram = await loadTelegramActive();
      await armPendingCheckin(telegram);
      const { addProgressEntry } = await import('./identity.js');
      addProgressEntry.mockClear();
      await h.eventHandlers.message[0]({ chat: { id: 42 }, text: 'x'.repeat(1200) });
      expect(addProgressEntry).toHaveBeenCalledExactlyOnceWith('g1', { date: '2026-05-04', note: 'x'.repeat(1000) });
      expect(h.sendMessage).toHaveBeenCalledWith('42', expect.stringContaining('Only the first 1000 characters were kept'), expect.anything());
    });

    it('says that the goal was deleted meanwhile instead of "recorded"', async () => {
      const telegram = await loadTelegramActive();
      await armPendingCheckin(telegram);
      const { addProgressEntry } = await import('./identity.js');
      addProgressEntry.mockResolvedValueOnce(null);
      await h.eventHandlers.message[0]({ chat: { id: 42 }, text: 'Made good progress' });
      expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith('42', expect.stringContaining('deleted'), expect.anything());
      expect(h.sendMessage.mock.calls[0][1]).not.toContain('recorded');
    });

    it('shows the pace of a goal with enough dated progress in /goals', async () => {
      const telegram = await loadTelegramActive();
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({ goals: [
        { id: 'g1', title: 'Paced', status: 'active', progress: 40, progressHistory: [{}] },
        { id: 'g2', title: 'New', status: 'active', progress: 0 },
      ] });
      await telegram.init(false);
      await h.textHandlers.find(({ regex }) => regex.test('/goals')).fn({ chat: { id: 42 }, text: '/goals' });
      const [, text] = h.sendMessage.mock.calls.at(-1);
      expect(text).toContain('<b>Paced</b> (12.5%/mo)');
      expect(text).toMatch(/<b>New<\/b>$/);
    });

    it('reports the unreadable log rather than asking about an arbitrary goal', async () => {
      const telegram = await loadTelegramActive();
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({ goals: [{ id: 'g1', title: 'Example Goal', status: 'active', progress: 40 }] });
      await telegram.init(false);
      h.sendMessage.mockClear();

      fu.strictRead = { ok: false, value: { checkins: [] } };
      await sendCheckinCommand();

      expect(h.sendMessage).toHaveBeenCalledOnce();
      expect(h.sendMessage.mock.calls[0][1], 'staleness is unrankable without the log').toContain("can't pick the most overdue goal");
    });

    it('treats a readable-but-shapeless log as untrustworthy rather than replacing it', async () => {
      const telegram = await loadTelegramActive();
      await armPendingCheckin(telegram);

      // Parses fine, but there is no `checkins` array to append to. We cannot
      // interpret the file, so we must not write over it either.
      fu.strictRead = { ok: true, value: { unexpected: 'shape' } };
      fu.writes = [];

      const msgHandler = h.eventHandlers.message[0];
      await msgHandler({ chat: { id: 42 }, text: 'Made good progress' });

      expect(fu.writes).toEqual([]);
    });
  });

  /**
   * Guarded handlers (#8907).
   *
   * node-telegram-bot-api's EventEmitter never awaits `bot.onText`/`bot.on(...)`
   * callbacks, so an unhandled rejection inside one used to escape straight to
   * `process.on('unhandledRejection')` instead of being logged and contained.
   * These prove every registered handler is wrapped so a downstream failure
   * (a thrown error or a rejected `bot.sendMessage`) is caught and logged
   * instead of propagating out of the handler.
   */
  describe('guarded handlers (#8907)', () => {
    it('catches a command handler rejection instead of letting it escape', async () => {
      const telegram = await loadTelegramActive();
      await telegram.init(false);

      const statusEntry = h.textHandlers.find((t) => t.regex.source.includes('status'));
      h.sendMessage.mockRejectedValueOnce(new Error('Telegram 429: rate limited'));

      // The handler itself must not throw or return a rejected promise — the
      // caller (node-telegram-bot-api) never awaits it, so a throw here would
      // otherwise become an unhandled rejection.
      await expect(statusEntry.fn({ chat: { id: 42 }, text: '/status' })).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('handler error'));
    });

    it('catches a message-handler rejection (check-in response) instead of letting it escape', async () => {
      const telegram = await loadTelegramActive();
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({ goals: [{ id: 'g1', title: 'Example Goal', status: 'active', progress: 40 }] });
      await telegram.init(false);
      await sendCheckinCommand();

      const msgHandler = h.eventHandlers.message[0];
      h.sendMessage.mockRejectedValueOnce(new Error('Telegram 403: bot was blocked by the user'));

      await expect(msgHandler({ chat: { id: 42 }, text: 'Made good progress' })).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('handler error'));
    });

  });

  /**
   * Checkins write queue (#8907).
   *
   * `handleCheckinResponse` is a `loadCheckins → push → atomicWrite` cycle. Two
   * concurrent invocations racing against the same on-disk state used to
   * interleave: both read the same pre-write snapshot, so whichever
   * `atomicWrite` landed last silently discarded the OTHER entry (and any
   * pre-existing history it had already read past). The fix routes the cycle
   * through `createFileWriteQueue` so the second cycle only starts reading
   * after the first has fully persisted, and re-checks the pending check-in is
   * still the one it captured before consuming it — so a genuine race (two
   * messages answering the SAME outstanding question) records the answer
   * exactly once instead of duplicating it.
   */
  describe('checkins write queue (#8907)', () => {
    it('preserves prior history and records exactly one answer when two responses race the same question', async () => {
      const telegram = await loadTelegramActive();
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({ goals: [
        { id: 'g0', title: 'Done Goal', status: 'completed' },
        { id: 'g1', title: 'Example Goal', status: 'active', progress: 40 },
      ] });
      await telegram.init(false);
      await sendCheckinCommand();
      h.sendMessage.mockClear();
      fu.writes = [];
      // Seed pre-existing history so a clobbered (rather than serialized) RMW
      // would be visible: the buggy version's stale read would drop this
      // entry from whichever write "won".
      fu.store = { checkins: [{ id: 'seed', question: 'Old Q', response: 'Old A', goalId: 'g0', askedAt: '2026-01-01T00:00:00.000Z', answeredAt: '2026-01-01T00:00:01.000Z' }] };

      const msgHandler = h.eventHandlers.message[0];
      // Fire both "responses" without awaiting between them, so both handler
      // invocations are in flight before either reaches its persisted write —
      // exactly the race the un-serialized RMW cycle used to lose.
      const first = msgHandler({ chat: { id: 42 }, text: 'first response' });
      const second = msgHandler({ chat: { id: 42 }, text: 'second response' });
      await Promise.all([first, second]);

      // Only the winner of the race persists a write; the other finds the
      // pending check-in already consumed and skips silently (no duplicate,
      // no ack for the loser).
      expect(fu.writes).toHaveLength(1);
      expect(h.sendMessage).toHaveBeenCalledTimes(1);
      expect(h.sendMessage).toHaveBeenCalledWith('42', expect.stringContaining('Check-in recorded'), expect.anything());

      const finalCheckins = fu.writes[0].data.checkins;
      expect(finalCheckins).toHaveLength(2);
      expect(finalCheckins[0]).toMatchObject({ id: 'seed', response: 'Old A' });
      expect(finalCheckins[1]).toMatchObject({ goalId: 'g1' });
      const { addProgressEntry } = await import('./identity.js');
      expect(addProgressEntry).toHaveBeenLastCalledWith('g1', expect.objectContaining({ note: 'first response' }));
    });

    it('keeps the pending question intact for a retry when the save itself fails', async () => {
      const telegram = await loadTelegramActive();
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({ goals: [{ id: 'g1', title: 'Example Goal', status: 'active', progress: 40 }] });
      await telegram.init(false);
      await sendCheckinCommand();
      h.sendMessage.mockClear();

      const { atomicWrite } = await import('../lib/fileUtils.js');
      atomicWrite.mockRejectedValueOnce(new Error('disk full'));

      const msgHandler = h.eventHandlers.message[0];
      // The rejection propagates out of handleCheckinResponse; safeHandler (the
      // #8907 handler guard) is what keeps it from becoming an unhandled
      // rejection here, exactly like a real bot.on('message') dispatch.
      await expect(msgHandler({ chat: { id: 42 }, text: 'first attempt' })).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('handler error'));
      // The failed save must not have consumed the pending check-in — the
      // delete only runs after `saveCheckins` succeeds — so a retry with the
      // same text still finds a pending question and records it.
      h.sendMessage.mockClear();
      await msgHandler({ chat: { id: 42 }, text: 'retry attempt' });

      expect(fu.writes).toHaveLength(1);
      expect(fu.writes[0].data.checkins[0]).toMatchObject({ goalId: 'g1' });
      expect(h.sendMessage).toHaveBeenCalledWith('42', expect.stringContaining('Check-in recorded'), expect.anything());
    });

    it('does not clobber a new question armed while a prior response is still saving', async () => {
      const telegram = await loadTelegramActive();
      const { getGoals } = await import('./identity.js');
      getGoals.mockResolvedValue({
        goals: [
          { id: 'g1', title: 'First Goal', status: 'active', progress: 10 },
          { id: 'g2', title: 'Second Goal', status: 'active', progress: 20 },
        ],
      });
      await telegram.init(false);
      await sendCheckinCommand(); // arms g1 (oldest/only-ranked checkin so far)
      h.sendMessage.mockClear();

      const { readJSONFileStrict } = await import('../lib/fileUtils.js');
      let releaseRead;
      readJSONFileStrict.mockImplementationOnce(() => new Promise((resolve) => {
        releaseRead = () => resolve({ ok: true, value: fu.store ?? { checkins: [] } });
      }));

      const msgHandler = h.eventHandlers.message[0];
      // Answer g1; its loadCheckins() is now blocked on the deferred read above.
      const firstResponse = msgHandler({ chat: { id: 42 }, text: 'g1 answer' });
      // Let the handler's microtask chain actually reach the deferred read
      // (queueCheckinsWrite schedules the critical section a tick later) before
      // arming the new question below.
      await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));

      // While that read is still in flight, a new question is armed for the
      // SAME chat (only the first read is deferred, so this one isn't blocked).
      getGoals.mockResolvedValue({ goals: [
        { id: 'g1', title: 'First Goal', status: 'completed', progress: 100 },
        { id: 'g2', title: 'Second Goal', status: 'active', progress: 20 },
      ] });
      await sendCheckinCommand();
      expect(h.sendMessage).toHaveBeenCalledWith('42', expect.stringContaining('Second Goal'), expect.anything());

      // Release the delayed read and let the first response finish persisting.
      releaseRead();
      await firstResponse;

      // g1's answer still recorded (captured synchronously at dispatch, before
      // g2 was armed) …
      expect(fu.writes).toHaveLength(1);
      expect(fu.writes[0].data.checkins[0]).toMatchObject({ goalId: 'g1' });

      // … and g2's pending question survived — an unconditional delete here
      // would have wiped it, silencing the still-unanswered second prompt.
      fu.writes = [];
      await msgHandler({ chat: { id: 42 }, text: 'g2 answer' });
      expect(fu.writes).toHaveLength(1);
      expect(fu.writes[0].data.checkins[1]).toMatchObject({ goalId: 'g2' });
    });
  });

  describe('reconnect backoff', () => {
    async function connectThenDropNetwork() {
      vi.useFakeTimers();
      const telegram = await loadTelegramActive();
      await telegram.init(false);
      h.getMe.mockClear();
      h.getMe.mockRejectedValue(new Error('network down'));
      h.sendMessage.mockRejectedValue(new Error('network down'));
      return telegram;
    }

    it('arms exactly one reconnect timer for a burst of failed sends', async () => {
      const telegram = await connectThenDropNetwork();
      const baseline = vi.getTimerCount();

      for (let i = 0; i < 3; i++) await telegram.sendMessage(`msg ${i}`);

      expect(vi.getTimerCount()).toBe(baseline + 1);
      await telegram.cleanup();
      // cleanup() can cancel it because it is the only one
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps retrying with a growing delay capped at 5 minutes, still pending after 20 attempts, and resets on success', async () => {
      const telegram = await connectThenDropNetwork();
      await telegram.sendMessage('first'); // attempt 1 armed: 5s

      await vi.advanceTimersByTimeAsync(4_999);
      expect(h.getMe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.getMe).toHaveBeenCalledTimes(1);

      // attempt 2 is armed with a 10s delay, not dropped
      await vi.advanceTimersByTimeAsync(9_999);
      expect(h.getMe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.getMe).toHaveBeenCalledTimes(2);

      // Advance through attempts 3..20. Each attempt delay is min(5000 * attempt, 300_000)
      for (let attempt = 3; attempt <= 20; attempt++) {
        const delay = Math.min(5000 * attempt, 5 * 60 * 1000);
        expect(delay).toBeLessThanOrEqual(5 * 60 * 1000);
        await vi.advanceTimersByTimeAsync(delay);
        expect(h.getMe).toHaveBeenCalledTimes(attempt);
      }

      // After 20 consecutive transient failures, a reconnect is still pending
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      // A later successful connection resets the counter: the next outage starts at 5s again.
      h.getMe.mockResolvedValue({ username: 'example_bot' });
      await telegram.init(false);
      expect(telegram.getStatus().connected).toBe(true);
      h.getMe.mockRejectedValue(new Error('network down'));
      h.getMe.mockClear();
      h.sendMessage.mockRejectedValue(new Error('network down'));
      await telegram.sendMessage('again');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.getMe).toHaveBeenCalledTimes(1);
    });

    it('schedules a reconnect when boot init() fails with a network error, and starts polling on later success', async () => {
      vi.useFakeTimers();
      const telegram = await loadTelegramActive();
      h.getMe.mockRejectedValue(new Error('network down'));

      await telegram.init(false);
      expect(telegram.getStatus().connected).toBe(false);
      expect(vi.getTimerCount()).toBe(1);

      // When network recovers and timer fires at 5s, reconnects and polls
      let secondGetMeCalled;
      const secondGetMePromise = new Promise((resolve) => { secondGetMeCalled = resolve; });
      h.getMe.mockImplementation(async () => {
        secondGetMeCalled?.();
        return { username: 'boot_bot' };
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await secondGetMePromise;
      await vi.advanceTimersByTimeAsync(0);

      expect(telegram.getStatus().connected).toBe(true);
      expect(telegram.getStatus().botUsername).toBe('boot_bot');
    });

    it('does not schedule a reconnect when getMe() is rejected as Unauthorized or Not Found', async () => {
      vi.useFakeTimers();
      const telegram = await loadTelegramActive();
      const err = Object.assign(new Error('Unauthorized'), { error_code: 401 });
      h.getMe.mockRejectedValueOnce(err);

      await telegram.init(false);
      expect(telegram.getStatus().connected).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(600_000);
      expect(h.getMe).toHaveBeenCalledTimes(1);

      // Not Found (404) also does not schedule reconnect
      const err404 = Object.assign(new Error('Not Found'), { error_code: 404 });
      h.getMe.mockRejectedValueOnce(err404);

      await telegram.init(false);
      expect(telegram.getStatus().connected).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not restart the manual bot after switching to the MCP bridge', async () => {
      const telegram = await connectThenDropNetwork();
      await telegram.sendMessage('first');

      // Even a timer that survives (cleanup not run) must not bring the bot back.
      cfg.settings.telegram.method = 'mcp-bridge';
      h.getMe.mockResolvedValue({ username: 'example_bot' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.getMe).not.toHaveBeenCalled();
      expect(telegram.getStatus().connected).toBe(false);

      // And the routes' cleanup() leaves no pending reconnect.
      cfg.settings.telegram.method = undefined;
      await telegram.init(false);
      h.sendMessage.mockRejectedValue(new Error('network down'));
      await telegram.sendMessage('second');
      await telegram.cleanup();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
