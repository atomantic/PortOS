import { describe, it, expect, vi, beforeEach } from 'vitest';

const mock = vi.hoisted(() => ({
  resolutions: [],
  goals: [],
  evidence: {},
  memory: { used: 1, total: 100 },
  processes: [],
  desktopProcessNames: new Set(),
  desktopLookupError: null,
  performance: { needsAttention: [], skipped: [] },
  nativeWatch: { available: true },
  descriptors: { status: 'ok', severity: 'normal' },
}));

vi.mock('./reviewQueueTriageStore.js', () => ({
  listReviewQueueTriage: vi.fn(async () => mock.resolutions),
  upsertReviewQueueTriage: vi.fn(async value => { mock.resolutions.push(value); return value; }),
}));
vi.mock('./fileDescriptorPressure.js', () => ({ getFileDescriptorPressure: vi.fn(async () => mock.descriptors) }));
vi.mock('./identity.js', () => ({ getGoals: vi.fn(async () => ({ goals: mock.goals })) }));
vi.mock('./goalEvidence.js', () => ({ readGoalEvidence: vi.fn(async () => mock.evidence) }));
vi.mock('./taskLearning.js', () => ({
  getPerformanceSummary: vi.fn(async () => mock.performance)
}));
vi.mock('pm2', () => ({
  default: { custom: function () {
    return {
      disconnect: callback => callback(null),
      Client: {
        launchRPC: callback => callback(null),
        client_sock: { connected: true, once: () => {} },
        client: { call: (_method, _data, callback) => callback(null, mock.processes) },
      },
    };
  } },
}));
// Mirrors the real annotateExpectedExit, including its fail-open behavior: a
// registry read failure marks nothing expected, so nothing is exempted.
vi.mock('./appProcessStatus.js', () => ({
  annotateExpectedExit: vi.fn(async (processes) => {
    const names = mock.desktopLookupError ? new Set() : mock.desktopProcessNames;
    return processes.map(p => ({ ...p, expectedExit: names.has(p?.name) }));
  })
}));
vi.mock('./usage/usage.js', () => ({ getUsage: vi.fn(() => ({ dailyActivity: {} })) }));
vi.mock('./tribe.js', () => ({ getCareSummary: vi.fn(async () => ({ overdueCount: 0, overdue: [] })) }));
vi.mock('./nativeWatchHealth.js', async (importActual) => ({
  ...(await importActual()),
  getNativeWatchHealth: () => mock.nativeWatch,
}));
vi.mock('./tribeOutreach.js', () => ({ findUnansweredTribeThreads: vi.fn(async () => []) }));
// Saturated resources remain telemetry, not an alert.
vi.mock('../lib/memoryStats.js', () => ({
  getMemoryStats: vi.fn(async () => mock.memory)
}));
vi.mock('node:os', async original => {
  const os = await original();
  return { ...os, default: { ...os.default, loadavg: () => [100], cpus: () => [{}] } };
});

import { generateNonProductAlerts, resolveHealthAlert } from './proactiveAlertSources.js';
import { clearJlistCache, listProcesses } from './pm2.js';
import { getPerformanceSummary } from './taskLearning.js';
import { getUsage } from './usage/usage.js';

const processAlerts = async () => {
  const alerts = await generateNonProductAlerts();
  return alerts.filter(a => a.type === 'process_error');
};

function pm2Row(id, name, status, fields = {}) {
  return { pm_id: id, name, pm2_env: { status, ...fields } };
}

function setProcesses(...rows) {
  mock.processes = rows;
  clearJlistCache();
}

function shortRuns(instanceId, fields = {}) {
  return {
    unique_id: instanceId,
    created_at: Date.now() - 3_000,
    pm_uptime: Date.now() - 500,
    unstable_restarts: 3,
    restart_time: 3,
    min_uptime: 10_000,
    exit_code: 1,
    ...fields,
  };
}

describe('proactive alert sources — desktop (GUI) process exemption (#2991)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setProcesses();
    mock.desktopProcessNames = new Set();
    mock.desktopLookupError = null;
    mock.performance = { needsAttention: [], skipped: [] };
  });

  it('does not alert when the only errored process is a quit game window', async () => {
    // Force-quitting a game leaves PM2 `errored`; that is a normal end to a play
    // session, not a failure to notify about.
    setProcesses(pm2Row(1, 'game', 'errored'));
    mock.desktopProcessNames = new Set(['game']);

    expect(await processAlerts()).toEqual([]);
  });

  it('still alerts on a genuinely errored web process', async () => {
    setProcesses(pm2Row(0, 'web', 'errored'));

    const alerts = await processAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].metadata.errored).toBe(1);
  });

  it('excludes the desktop process from both the count and the total', async () => {
    setProcesses(
      pm2Row(1, 'game', 'errored'),
      pm2Row(0, 'web', 'errored'),
      pm2Row(2, 'api', 'online'),
    );
    mock.desktopProcessNames = new Set(['game']);

    const alerts = await processAlerts();
    expect(alerts).toHaveLength(1);
    // 1 of 2 — the game is not part of the denominator either, so the ratio
    // the user reads is not diluted by an exempt process.
    expect(alerts[0].metadata).toEqual({ processId: 0, processName: 'web', errored: 1, total: 2 });
  });

  it('does not report a desktop app restart loop as crashing', async () => {
    setProcesses(pm2Row(1, 'game', 'online', shortRuns('game-instance')));
    mock.desktopProcessNames = new Set(['game']);

    expect(await processAlerts()).toEqual([]);
  });

  it('keeps per-process condition IDs through reorder, renaming and recovery', async () => {
    setProcesses(pm2Row(0, 'web', 'errored'), pm2Row(2, 'api', 'errored'));
    const first = await processAlerts();
    expect(first.map(a => a.id).sort()).toEqual(['process_errored:0', 'process_errored:2']);
    setProcesses(pm2Row(2, 'renamed api', 'errored'), pm2Row(0, 'web', 'online', shortRuns('web-instance')));
    const second = await processAlerts();
    expect(second.map(a => a.id).sort()).toEqual(['process_crash_loop:0', 'process_errored:2']);
  });

  it('reports missing process identity as unavailable rather than inventing a key', async () => {
    setProcesses(pm2Row(undefined, 'web', 'errored'));
    await expect(generateNonProductAlerts()).rejects.toThrow('Alert resource identity is unavailable');
  });

  it('alerts normally when the registry read fails (exempts nothing)', async () => {
    setProcesses(pm2Row(0, 'web', 'errored'));
    mock.desktopLookupError = new Error('registry unreadable');

    const alerts = await processAlerts();
    expect(alerts).toHaveLength(1);
  });
});

describe('PM2 crash-loop alerts', () => {
  beforeEach(() => {
    mock.resolutions = [];
    mock.desktopProcessNames = new Set();
    mock.desktopLookupError = null;
  });

  it.each([500, 12_000])('keeps a clean explicit restart as telemetry at %i ms uptime', async uptime => {
    setProcesses(pm2Row(0, 'worker', 'online', shortRuns('clean-worker', {
      pm_uptime: Date.now() - uptime,
      created_at: Date.now() - uptime - 200,
      unstable_restarts: 1,
      restart_time: 1,
      exit_code: 0,
    })));
    expect(await processAlerts()).toEqual([]);
    expect(await listProcesses()).toEqual([expect.objectContaining({ restarts: 1, unstableRestarts: 1 })]);
  });

  it('alerts on repeated short runs, then clears the alert after a stable run', async () => {
    const evidence = shortRuns('flaky-worker', { restart_delay: 5_000 });
    setProcesses(pm2Row(0, 'worker', 'waiting restart', evidence));
    expect(await processAlerts()).toEqual([expect.objectContaining({
      id: 'process_crash_loop:0', severity: 'high',
      evidence: expect.objectContaining({ unstableRestarts: 3, instanceId: 'flaky-worker' }),
    })]);
    setProcesses(pm2Row(0, 'worker', 'online', shortRuns('flaky-worker', {
      created_at: Date.now() - 15_000, pm_uptime: Date.now() - 12_000,
    })));
    expect(await processAlerts()).toEqual([]);
  });

  it('recognizes PM2 restart exhaustion when restart delay masks the errored state', async () => {
    setProcesses(pm2Row(0, 'worker', 'waiting restart', shortRuns('flaky-worker', {
      created_at: null, unstable_restarts: 0, restart_delay: 5_000,
    })));
    expect(await processAlerts()).toEqual([expect.objectContaining({ id: 'process_errored:0', severity: 'high' })]);
  });

  it('does not reuse historic unstable counts after the generation’s counting window', async () => {
    setProcesses(pm2Row(0, 'worker', 'online', shortRuns('worker-instance', {
      created_at: Date.now() - 200_000,
    })));
    expect(await processAlerts()).toEqual([]);
  });

  it('reopens on new restart evidence and isolates reused PM2 IDs', async () => {
    const initial = shortRuns('original');
    setProcesses(pm2Row(0, 'worker', 'online', initial));
    expect(await resolveHealthAlert('process_crash_loop:0')).toEqual({ resolved: true });
    expect(await processAlerts()).toEqual([]);

    const repeated = { ...initial, restart_time: 4, unstable_restarts: 4, pm_uptime: initial.pm_uptime + 100 };
    setProcesses(pm2Row(0, 'worker', 'online', repeated));
    expect(await processAlerts()).toHaveLength(1);
    expect(await resolveHealthAlert('process_crash_loop:0')).toEqual({ resolved: true });

    setProcesses(pm2Row(0, 'worker', 'online', { ...repeated, unique_id: 'replacement', unstable_restarts: 0 }));
    expect(await processAlerts()).toEqual([]);
    setProcesses(pm2Row(0, 'worker', 'online', { ...repeated, unique_id: 'replacement' }));
    expect(await processAlerts()).toEqual([expect.objectContaining({
      evidence: expect.objectContaining({ instanceId: 'replacement' }),
    })]);
  });
});

describe('proactive alert sources — current task performance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setProcesses();
    mock.desktopProcessNames = new Set();
    mock.desktopLookupError = null;
    mock.performance = { needsAttention: [], skipped: [] };
  });

  it('does not alert on a low historical rate when the task type has not run recently', async () => {
    const stale = {
      taskType: 'self-improve:example',
      successRate: 0,
      completed: 12,
      rateSource: 'lifetime',
      windowedCompleted: 0
    };
    mock.performance = { needsAttention: [stale], skipped: [stale] };

    const alerts = await generateNonProductAlerts();
    expect(alerts.filter(a => a.type === 'success_drop' || a.type === 'learning_health')).toEqual([]);
  });

  it('keeps one advisory per recent poor-performing type without claiming scheduling is paused', async () => {
    const active = {
      taskType: 'self-improve:example',
      successRate: 20,
      completed: 25,
      rateSource: 'windowed',
      windowedCompleted: 5
    };
    mock.performance = { needsAttention: [active], skipped: [active] };

    const alerts = await generateNonProductAlerts();
    expect(alerts.find(a => a.type === 'success_drop')).toMatchObject({
      severity: 'medium',
      detail: '20% success across the last 5 runs. Review run outcomes for blockers; this history does not pause scheduling.'
    });
    expect(alerts.filter(a => a.type === 'learning_health')).toEqual([]);
    expect(alerts.filter(a => a.severity === 'high' || a.severity === 'critical')).toEqual([]);
  });

  it('keeps separate task-type advice without a duplicate learning aggregate', async () => {
    const task1 = {
      taskType: 'internal-task',
      successRate: 10,
      completed: 30,
      rateSource: 'windowed',
      windowedCompleted: 30
    };
    const task2 = {
      taskType: 'self-improve:claim-issue',
      successRate: 3,
      completed: 30,
      rateSource: 'windowed',
      windowedCompleted: 30
    };
    mock.performance = { needsAttention: [task1, task2], skipped: [task1, task2] };

    const alerts = await generateNonProductAlerts();
    expect(alerts.filter(a => a.type === 'success_drop').map(a => a.metadata.taskType)).toEqual(['internal-task', 'self-improve:claim-issue']);
    expect(alerts.some(a => a.type === 'learning_health')).toBe(false);
  });
});

describe('proactive alert sources — resource identities', () => {
  it('keys goals and resource conditions independently of their presentation', async () => {
    setProcesses();
    mock.performance = { needsAttention: [], skipped: [] };
    mock.goals = [
      { id: 'example:one', title: 'Same title', status: 'active', createdAt: '2020-01-01' },
      { id: 'example%3Aone', title: 'Same title', status: 'active', createdAt: '2020-01-01' }
    ];
    mock.memory = { used: 90, total: 100 };
    const first = await generateNonProductAlerts();
    expect(first.map(a => a.id)).toEqual(['goal_stall:all']);
    mock.goals.reverse();
    mock.goals[0].title = 'Renamed goal';
    mock.memory = { used: 99, total: 100 };
    const next = await generateNonProductAlerts();
    expect(next.map(a => [a.id, a.revision])).toEqual(first.map(a => [a.id, a.revision]));
    expect(next.some(a => a.type === 'system_resource')).toBe(false);
  });
});


describe('proactive alert sources — stalled goals', () => {
  const stallAlerts = async () => (await generateNonProductAlerts()).filter(a => a.type === 'goal_stall');

  it('counts companion-app goals by their check-ins and reports them in one alert', async () => {
    mock.resolutions = [];
    setProcesses();
    const recent = new Date().toISOString().slice(0, 10);
    const goal = (id, date) => ({
      id, title: `Example ${id}`, status: 'active', createdDate: '2020-01-01',
      progressHistory: [], checkIns: [{ date, progressPct: 10 }],
    });
    mock.goals = [goal('a', '2020-02-01'), goal('b', '2020-03-01'), goal('c', recent),
      { ...goal('logged', '2020-02-01'), progressLog: [{ id: 'prog-1', date: recent, note: 'Two hours' }] },
      { id: 'd', title: 'Undated', status: 'active', createdDate: 'unknown' }];

    const [alert, ...rest] = await stallAlerts();
    expect(rest).toEqual([]);
    expect(alert.detail).toBe('2 goals have had no update since 2020-03-01');
    expect(alert.metadata.goalIds).toEqual(['a', 'b']);
  });

  it('flags a goal that has only a creation date', async () => {
    mock.resolutions = [];
    setProcesses();
    mock.goals = [{ id: 'a', title: 'Example', status: 'active', createdDate: '2020-01-01' }];
    expect(await stallAlerts()).toMatchObject([{ title: 'Goal stalled: Example', detail: expect.stringMatching(/^No update in \d+ days$/), link: '/goals/list/a' }]);
  });

  describe('with work PortOS recorded since the last update', () => {
    const row = (area, count) => ({ area, count });
    const evidence = (...areas) => ({ sinceCheckIn: true, areas });
    beforeEach(() => {
      mock.resolutions = [];
      setProcesses();
      mock.goals = ['a', 'b', 'c'].map((id, index) => ({ id, title: `Example ${id}`, status: 'active', createdDate: `2020-01-0${index + 1}` }));
      return () => { mock.evidence = {}; };
    });

    it('asks for news of one goal and says what was finished', async () => {
      mock.goals.length = 1;
      mock.evidence = { a: evidence(row('musicVideo', 3), row('music', 1)) };
      expect(await stallAlerts()).toMatchObject([{ title: 'Any news on “Example a”?', detail: '3 videos finished, 1 track added since your last update' }]);
      mock.evidence.a.sinceCheckIn = false;
      expect((await stallAlerts())[0].detail).toBe('3 videos finished, 1 track added since you set it');
    });

    it('counts shared areas once and keeps the date for the goals without evidence', async () => {
      mock.evidence = { a: evidence(row('musicVideo', 3)), b: evidence(row('musicVideo', 2), row('post', 4)) };
      expect(await stallAlerts()).toMatchObject([{
        title: 'Any news on 2 goals?',
        detail: '3 videos finished, 4 POST sessions since your last update. 1 other goal has had no update since 2020-01-03',
      }]);
    });

    it('names a failed count and does not report it as work or as none', async () => {
      mock.goals.length = 1;
      mock.evidence = { a: evidence(row('music', null)) };
      expect(await stallAlerts()).toMatchObject([{ title: 'Goal stalled: Example a', detail: expect.stringMatching(/^No update in \d+ days\. Could not count Music$/) }]);
      mock.evidence = { a: evidence(row('musicVideo', 2), row('music', null)) };
      expect((await stallAlerts())[0].detail).toBe('2 videos finished since your last update. Could not count Music');
    });
  });

  it('leaves out a goal that is deferred, muted or still inside its own check-in interval', async () => {
    mock.resolutions = [];
    setProcesses();
    const daysFromNow = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    const goal = (id, extra) => ({ id, title: `Example ${id}`, status: 'active', createdDate: daysFromNow(-40), ...extra });
    mock.goals = [
      goal('deferred', { deferredUntil: daysFromNow(3) }),
      goal('muted', { mutedSignals: ['Check-in overdue'] }),
      goal('slow', { checkInIntervalDays: 60 }),
      goal('back', { deferredUntil: daysFromNow(-3), checkInIntervalDays: 7, mutedSignals: ['Slipping past deadline'] }),
    ];
    expect((await stallAlerts()).map(alert => alert.metadata.goalIds)).toEqual([['back']]);
  });

  it('stays resolved when a goal moves and returns only for goals that stall later', async () => {
    mock.resolutions = [];
    setProcesses();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T12:00:00Z') });
    const goal = (id, createdDate) => ({ id, title: `Example ${id}`, status: 'active', createdDate, checkIns: [] });
    mock.goals = [goal('a', '2026-01-01'), goal('b', '2026-02-01'), goal('c', '2026-05-25')];
    await resolveHealthAlert('goal_stall:all');

    mock.goals[1].checkIns.push({ date: '2026-06-01', progressPct: 20 });
    expect(await stallAlerts()).toEqual([]);

    vi.setSystemTime(new Date('2026-06-10T12:00:00Z'));
    const [later] = await stallAlerts();
    vi.useRealTimers();
    expect(later.metadata.goalIds).toEqual(['c']);
    expect(later.occurrence).toBe('2026-06-01T12:00:00.000Z');
  });

  it('keeps a goal quiet that was resolved before the goals shared one alert', async () => {
    setProcesses();
    mock.goals = ['old:one', 'b'].map(id => ({ id, title: `Example ${id}`, status: 'active', createdDate: '2020-01-01' }));
    mock.resolutions = [{ actionKey: 'health.resolved:goal_stall:old%3Aone', occurrence: '2026-06-01T12:00:00.000Z', revision: 'old', dismissed: true }];
    expect((await stallAlerts()).map(alert => alert.metadata.goalIds)).toEqual([['b']]);
  });

  it('counts a companion-app note without a number as an update', async () => {
    mock.resolutions = [];
    setProcesses();
    const today = new Date().toISOString().slice(0, 10);
    mock.goals = [{ id: 'a', title: 'Example', status: 'active', createdDate: '2020-01-01', checkIns: [{ id: 'EXAMPLE', date: today, note: 'Slow week' }] }];
    expect(await stallAlerts()).toEqual([]);
  });
});


describe('proactive alert sources — activity is not spending evidence', () => {
  it('does not turn a busy day into a cost warning', async () => {
    const dailyActivity = {};
    for (let offset = 0; offset < 5; offset++) {
      const date = new Date();
      date.setDate(date.getDate() - offset);
      dailyActivity[date.toISOString().slice(0, 10)] = {
        tokens: offset === 0 ? 1_000_000 : 100,
        sessions: offset === 0 ? 1000 : 1,
      };
    }
    getUsage.mockReturnValue({ dailyActivity });
    const alerts = await generateNonProductAlerts();
    expect(alerts.filter(alert => alert.type === 'cost_spike')).toEqual([]);
  });
});


describe('health alert resolution', () => {
  beforeEach(() => {
    mock.resolutions = [];
    mock.goals = [];
    mock.performance = { needsAttention: [], skipped: [] };
    mock.desktopProcessNames = new Set();
    mock.desktopLookupError = null;
    setProcesses(pm2Row(7, 'example-service', 'errored', { restart_time: 3 }));
  });

  it('keeps corrected evidence quiet and permits a new failure', async () => {
    expect(await resolveHealthAlert('process_errored:7')).toEqual({ resolved: true });
    expect(await processAlerts()).toEqual([]);
    expect(mock.resolutions[0]).toMatchObject({ actionKey: 'health.resolved:process_errored:7', dismissed: true });
    expect(mock.resolutions[0].revision).toMatch(/^[a-f0-9]{64}$/);
    setProcesses(pm2Row(7, 'example-service', 'errored', { restart_time: 4 }));
    expect(await processAlerts()).toHaveLength(1);
  });

  it('passes the correction time into both run-based alert detectors', async () => {
    mock.performance = { needsAttention: [{ taskType: 'example:task', rateSource: 'windowed', successRate: 3, windowedCompleted: 30 }], skipped: [] };
    await resolveHealthAlert('success_drop:example%3Atask');
    const regenerated = await generateNonProductAlerts();
    expect(regenerated.find(alert => alert.id === 'success_drop:example%3Atask').occurrence)
      .toBe(mock.resolutions[0].occurrence);
    expect(getPerformanceSummary).toHaveBeenLastCalledWith({
      sinceByTaskType: { 'example:task': mock.resolutions[0].occurrence }, since: null,
    });
  });

  it('does not resurrect a stalled goal merely because another day passed', async () => {
    mock.goals = [{ id: 'example', title: 'Example goal', status: 'active', createdAt: '2020-01-01' }];
    await resolveHealthAlert('goal_stall:all');
    mock.goals[0].title = 'Renamed goal';
    const alerts = await generateNonProductAlerts();
    expect(alerts.some(alert => alert.type === 'goal_stall')).toBe(false);
    expect(await resolveHealthAlert('goal_stall:missing')).toBeNull();
  });
});

describe('host file-notification outage', () => {
  beforeEach(() => {
    mock.resolutions = [];
    mock.goals = [];
    mock.performance = { needsAttention: [], skipped: [] };
    setProcesses();
  });
  const hostAlerts = async () => (await generateNonProductAlerts()).filter(a => a.type === 'host_file_notifications');

  it('raises one high alert with the repair step, held per outage across dismissal', async () => {
    mock.nativeWatch = { available: null };
    expect(await hostAlerts()).toEqual([]);
    mock.nativeWatch = { available: false, changedAt: 1000, checkedAt: 2000, daemon: { cpuPercent: 82.8, rssBytes: 5 * 1024 ** 3 } };
    const [alert] = await hostAlerts();
    expect(alert).toMatchObject({ id: 'native_file_notifications:host', severity: 'high', investigationUnavailable: expect.any(String) });
    expect(alert.detail).toContain('83% CPU');
    expect(await resolveHealthAlert(alert.id)).toEqual({ resolved: true });
    // A new reading inside the same outage stays dismissed; a new outage alerts again.
    mock.nativeWatch = { ...mock.nativeWatch, checkedAt: 9000, daemon: { cpuPercent: 99, rssBytes: 1 } };
    expect(await hostAlerts()).toEqual([]);
    mock.nativeWatch = { ...mock.nativeWatch, changedAt: 50_000 };
    expect(await hostAlerts()).toHaveLength(1);
    mock.nativeWatch = { available: true };
    expect(await hostAlerts()).toEqual([]);
  });
});


it('surfaces a critical file-table episode as count-only diagnostic guidance without an automatic repair task', async () => {
  mock.descriptors = { status: 'ok', severity: 'critical', reason: null, episodeAt: 123, used: '95', limit: '100' };
  try {
    const alerts = await generateNonProductAlerts();
    expect(alerts).toContainEqual(expect.objectContaining({
      id: 'file_descriptor_pressure:host', severity: 'critical', type: 'file_descriptor_pressure',
      link: '/system-resources/overview', evidence: { severity: 'critical', reason: null, episodeAt: 123 },
      investigationUnavailable: expect.stringContaining('never stops or restarts processes'),
    }));
  } finally { mock.descriptors = { status: 'ok', severity: 'normal' }; }
});
