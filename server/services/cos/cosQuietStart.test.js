/**
 * "When agents are done" from the event to the queued request: the real
 * scheduler timer, readiness checks and settings, with the stored schedule, the
 * Chief of Staff state and the activity doubled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { summarizeSystemActivity } from '../../lib/systemIdle.js';

const f = vi.hoisted(() => ({ schedule: null, state: null, running: true, activity: {}, apps: [] }));

vi.mock('../taskScheduleStore.js', async importOriginal => ({
  ...(await importOriginal()),
  loadSchedule: async () => structuredClone(f.schedule),
  updateSchedule: async (mutate) => {
    const next = structuredClone(f.schedule);
    const { result, changed } = await mutate(next);
    if (changed) f.schedule = next;
    return result;
  },
}));
vi.mock('./cosState.js', async importOriginal => ({
  ...(await importOriginal()), loadState: async () => f.state, isDaemonRunning: () => f.running,
}));
vi.mock('./cosTaskStore.js', () => ({ getCosTasks: async () => ({ tasks: [] }) }));
vi.mock('../activeProcessing.js', () => ({ getAgentWorkActivity: async () => summarizeSystemActivity(f.activity) }));
vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => 'UTC' }));
vi.mock('../userActions.js', () => ({ recordUserAction: vi.fn(async () => {}) }));
vi.mock('../apps.js', () => {
  const override = async (appId, taskType) => f.apps.find(app => app.id === appId)?.taskTypeOverrides?.[taskType];
  return {
    getActiveApps: async () => f.apps,
    getAppById: async id => f.apps.find(app => app.id === id) ?? null,
    isTaskTypeEnabledForApp: async (...args) => (await override(...args))?.enabled === true,
    getAppTaskTypeInterval: async (...args) => (await override(...args))?.interval ?? null,
    getAppTaskTypeIntervalMs: async () => null,
  };
});

const MINUTE = 60_000;
const TYPE = 'branch-reconcile';
const TIMER = `cos-quiet-start:${TYPE}`;
let m;

/** A server process: fresh modules, listeners on, daemon as `f.running` says. */
async function boot() {
  vi.resetModules();
  m = {
    ...await import('./cosQuietStart.js'), ...await import('./quietStartState.js'), ...await import('./cosEvents.js'),
    ...await import('../eventScheduler.js'), ...await import('../systemActivityNotify.js'),
    ...await import('../taskSchedule.js'),
  };
  // The service loads these when it needs them; load them now so no real load runs against the fake clock.
  await Promise.all([import('../activeProcessing.js'), import('./cosTaskStore.js'), import('./cosImprovementQueuePolicy.js')]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  m.initQuietStarts();
  await settle();
}
const settle = async () => {
  for (let i = 0; i < 40; i += 1) await new Promise(resolve => { setImmediate(resolve); });
};
const minutes = async (count) => {
  await vi.advanceTimersByTimeAsync(count * MINUTE);
  await settle();
};
const armed = () => m.getEvent(TIMER)?.active === true;
const emit = async (event, payload) => {
  m.cosEvents.emit(event, payload);
  await settle();
};
const agentStarts = () => { f.activity = { agents: { active: 1 } }; return emit('agent:spawned', {}); };
const agentEnds = (taskType = 'example-work') => {
  f.activity = {};
  return emit('agent:completed', { metadata: { taskAnalysisType: taskType }, result: { success: true } });
};
const requests = () => f.schedule.onDemandRequests.map(({ appId, origin }) => ({ appId, origin }));
const started = appId => ({ appId, origin: 'agents-done' });
/** Let the start after the boot pass, so a test begins with nothing due. */
const passFirstStart = async () => {
  await minutes(15);
  f.schedule.onDemandRequests = [];
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-06-01T12:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  f.running = true;
  f.state = { paused: false, agents: {}, config: { improvementEnabled: true, idleReviewEnabled: true, domainAutonomy: { cos: 'execute' } } };
  f.activity = {};
  f.apps = [{ id: 'example-app', name: 'Example App', taskTypeOverrides: { [TYPE]: { enabled: true } } }];
  f.schedule = {
    tasks: { [TYPE]: { enabled: true, type: 'on-demand', perpetual: true, autoStart: false, quietStartMinutes: 15 } },
    executions: {}, onDemandRequests: [],
  };
});

afterEach(() => {
  m.cosEvents.removeAllListeners();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a task that starts when agents are done', () => {
  it('starts one run after the last agent finished and 15 quiet minutes passed', async () => {
    await boot();
    await passFirstStart();
    const dequeue = vi.fn();
    m.cosEvents.on('cos:dequeue-requested', dequeue);

    await agentStarts();
    await minutes(60);
    expect(requests()).toEqual([]);
    expect(m.getQuietStartView(TYPE)).toEqual({ nextRunAt: null, waitsFor: '1 CoS agent running' });

    await agentEnds();
    expect(m.getQuietStartView(TYPE)).toEqual({ nextRunAt: new Date(Date.now() + 15 * MINUTE).toISOString(), waitsFor: null });
    await minutes(14);
    expect(requests()).toEqual([]);
    await minutes(1);
    expect(requests()).toEqual([started('example-app')]);
    expect(dequeue).toHaveBeenCalledOnce();
    expect(f.schedule.executions[`task:${TYPE}`].quietStartedAt).toBe(new Date().toISOString());

    await minutes(24 * 60);
    expect(requests()).toHaveLength(1);
  });

  it('counts the quiet time again after a second agent that starts in minute 10', async () => {
    await boot();
    await passFirstStart();
    await agentEnds();
    await minutes(10);
    await agentStarts();
    await minutes(30);
    await agentEnds();
    await minutes(14);
    expect(requests()).toEqual([]);
    await minutes(1);
    expect(requests()).toHaveLength(1);
  });

  it('does not start again after the agent of its own run, until another agent finished', async () => {
    await boot();
    await passFirstStart();
    await agentStarts();
    await agentEnds(TYPE);
    expect(armed()).toBe(false);
    expect(m.getQuietStartView(TYPE)).toEqual({ nextRunAt: null, waitsFor: 'no agent has finished since the last run' });
    await minutes(24 * 60);
    expect(requests()).toEqual([]);

    await agentEnds();
    await minutes(15);
    expect(requests()).toHaveLength(1);
  });

  it.each([
    ['a queued task', { agents: { queued: 1 } }, 'tasks:changed', '1 CoS task queued'],
    ['an app operation', { appOperations: [{}] }, 'appOperations', '1 app operation running'],
    ['an update', { update: { inProgress: true } }, 'update', 'An update is already running'],
  ])('waits for %s', async (_name, activity, event, waitsFor) => {
    await boot();
    const change = async (next) => {
      f.activity = next;
      if (event === 'tasks:changed') return emit(event, {});
      m.noteSystemActivity(event, 'start');
      return settle();
    };
    await minutes(10);
    await change(activity);
    expect(m.getQuietStartView(TYPE)).toEqual({ nextRunAt: null, waitsFor });
    await minutes(60);
    expect(requests()).toEqual([]);
    await change({});
    await minutes(15);
    expect(requests()).toHaveLength(1);
  });

  it('reads the activity again when the timer fires, before it starts anything', async () => {
    await boot();
    f.activity = { agents: { active: 1 } };
    await minutes(15);
    expect(requests()).toEqual([]);
    expect(m.getQuietStartView(TYPE).waitsFor).toBe('1 CoS agent running');
  });

  it('does not lose the step in a restart during the quiet time', async () => {
    await boot();
    await passFirstStart();
    await agentEnds();
    await minutes(10);
    m.cosEvents.removeAllListeners();
    m.cancel(TIMER);

    await boot();
    await minutes(15);
    expect(requests()).toHaveLength(1);
  });
});

describe('the choice', () => {
  it.each([
    ['On Demand', { autoStart: false }],
    ['the automatic drain', {}],
    ['Scheduled', { type: 'cron', cronExpression: '0 3 * * *', quietStartMinutes: 15 }],
    ['a paused task', { enabled: false, autoStart: false, quietStartMinutes: 15 }],
  ])('arms no timer for %s', async (_name, config) => {
    f.schedule.tasks[TYPE] = { enabled: true, type: 'on-demand', perpetual: true, ...config };
    await boot();
    await agentEnds();
    expect(armed()).toBe(false);
    await minutes(60);
    expect(requests()).toEqual([]);
  });

  it('takes effect at once, on and off, without a restart', async () => {
    f.schedule.tasks[TYPE] = { enabled: true, type: 'on-demand', perpetual: true, autoStart: false };
    await boot();
    await m.updateTaskInterval(TYPE, { quietStartMinutes: 20 });
    await settle();
    expect(m.getQuietStartView(TYPE).nextRunAt).toBe(new Date(Date.now() + 20 * MINUTE).toISOString());

    await minutes(5);
    await m.updateTaskInterval(TYPE, { quietStartMinutes: 30 });
    await settle();
    expect(m.getQuietStartView(TYPE).nextRunAt).toBe(new Date(Date.now() + 25 * MINUTE).toISOString());

    await m.updateTaskInterval(TYPE, { type: 'on-demand', cronExpression: null, autoStart: false });
    await settle();
    expect(armed()).toBe(false);
    await minutes(60);
    expect(requests()).toEqual([]);
  });

  it('starts only for enabled apps that follow the choice', async () => {
    f.apps = [
      ...f.apps,
      { id: 'off-app', name: 'Off', taskTypeOverrides: { [TYPE]: { enabled: false } } },
      { id: 'manual-app', name: 'Manual', taskTypeOverrides: { [TYPE]: { enabled: true, interval: 'on-demand' } } },
      { id: 'clock-app', name: 'Clock', taskTypeOverrides: { [TYPE]: { enabled: true, interval: '0 3 * * *' } } },
    ];
    await boot();
    await minutes(15);
    expect(requests()).toEqual([started('example-app')]);
  });

  it('skips an app whose task is parked after failures', async () => {
    f.schedule.executions[`task:${TYPE}`] = { perApp: { 'example-app': { failureParkedAt: '2026-06-01T10:00:00.000Z' } } };
    await boot();
    await minutes(15);
    expect(requests()).toEqual([]);
  });
});

describe('the Chief of Staff switches', () => {
  it.each([
    ['paused', state => { state.paused = true; }, 'Chief of Staff is paused'],
    ['auto-run off', state => { state.config.domainAutonomy.cos = 'off'; }, 'automatic Chief of Staff work is off'],
    ['Improve off', state => { state.config.improvementEnabled = false; }, 'Improve is off'],
  ])('starts nothing while %s, and counts from the moment it is on again', async (_name, change, waitsFor) => {
    const on = structuredClone(f.state);
    await boot();
    change(f.state);
    await emit('config:changed');
    expect(armed()).toBe(false);
    expect(m.getQuietStartView(TYPE)).toEqual({ nextRunAt: null, waitsFor });
    await minutes(60);

    f.state = on;
    await emit('status:resumed');
    await minutes(14);
    expect(requests()).toEqual([]);
    await minutes(1);
    expect(requests()).toHaveLength(1);
  });

  it('has no timer while the daemon is stopped', async () => {
    f.running = false;
    await boot();
    expect(m.getQuietStartView(TYPE)).toEqual({ nextRunAt: null, waitsFor: 'Chief of Staff is stopped' });
    expect(armed()).toBe(false);
    f.running = true;
    await emit('status', { running: true });
    await minutes(15);
    expect(requests()).toHaveLength(1);
  });
});
