import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./brain/brainStorage.js', () => ({ brainEvents: { on: vi.fn(), off: vi.fn() }, getThreads: vi.fn(), updateWith: vi.fn() }));
vi.mock('./eventScheduler.js', () => ({ schedule: vi.fn(), cancel: vi.fn() }));
vi.mock('./notifications.js', () => ({
  addNotification: vi.fn(), getNotifications: vi.fn(), removeByMetadata: vi.fn(),
  NOTIFICATION_TYPES: { ACTION_DUE: 'action_due' },
}));

import {
  _fireHumanActionReminder as fireHumanActionReminder,
  _reconcileHumanActionReminders as reconcileHumanActionReminders,
  _stopHumanActionReminders as stopHumanActionReminders,
} from './humanActionReminders.js';

const NOW = Date.parse('2026-10-06T18:00:00.000Z');
const ME = 'instance-a';

// A thread store with updateWith's contract: writes to one record queue
// behind each other, fn sees the fresh record, its partial is merged in, and
// null leaves the record alone.
function fakeStore(threads) {
  const byId = new Map(threads.map((t) => [t.id, { ...t }]));
  let tail = Promise.resolve();
  const write = async (id, fn) => {
    const fresh = byId.get(id);
    if (!fresh) return null;
    const updates = await fn({ ...fresh });
    if (!updates) return null;
    byId.set(id, { ...fresh, ...updates });
    return byId.get(id);
  };
  return {
    byId,
    getThreads: vi.fn(async () => [...byId.values()]),
    updateWith: vi.fn((_type, id, fn) => {
      const result = tail.then(() => write(id, fn));
      tail = result.catch(() => {});
      return result;
    }),
  };
}

const step = (overrides = {}) => ({
  id: 'step-1', title: 'Post the clip', status: 'open', priority: 'high', nextAction: 'Open X',
  tags: ['human-action'], originInstanceId: ME, dueAt: '2026-10-06T19:00:00.000Z', ...overrides,
});

const dueNotification = (threadId, dueAt, type = 'action_due') => ({
  type, metadata: { threadId, dueAt },
});

const depsFor = (storage, notifications = []) => {
  const records = [...notifications];
  return {
    storage,
    scheduler: { schedule: vi.fn(), cancel: vi.fn() },
    addNotification: vi.fn(async () => ({})),
    getNotifications: vi.fn(async () => records),
    removeByMetadata: vi.fn(async (field, value, filter = () => true) => {
      const removed = records.filter(n => n.metadata?.[field] === value && filter(n));
      for (const notification of removed) records.splice(records.indexOf(notification), 1);
      return { success: true, removed: removed.length };
    }),
    notifications: records,
    now: () => NOW,
    instanceId: ME,
    requeue: vi.fn(),
  };
};

describe('human action reminders', () => {
  beforeEach(() => stopHumanActionReminders());

  it('un-stamps a step whose notification failed so a retry can deliver it', async () => {
    const storage = fakeStore([step({ dueAt: '2026-10-06T17:59:00.000Z' })]);
    const deps = depsFor(storage);
    deps.addNotification.mockRejectedValueOnce(new Error('disk full'));
    expect(await fireHumanActionReminder('step-1', deps)).toBe(false);
    expect(storage.byId.get('step-1').remindedFor).toBeNull();
    expect(await fireHumanActionReminder('step-1', deps)).toBe(true);
    expect(deps.addNotification).toHaveBeenCalledTimes(2);
  });

  it('arms future steps, catches up a due one once, and skips steps another machine created', async () => {
    const storage = fakeStore([
      step(),
      step({ id: 'due', title: 'Answer replies', dueAt: '2026-10-06T17:30:00.000Z', priority: 'normal' }),
      step({ id: 'peer', originInstanceId: 'instance-b', dueAt: '2026-10-06T17:30:00.000Z' }),
    ]);
    const deps = depsFor(storage);

    expect(await reconcileHumanActionReminders(deps)).toEqual({ armed: 1, fired: 1 });
    expect(deps.scheduler.schedule).toHaveBeenCalledWith(expect.objectContaining({ id: 'human-action-due:step-1', type: 'once', delayMs: 60 * 60 * 1000 }));
    expect(deps.addNotification).toHaveBeenCalledTimes(1);
    expect(deps.addNotification).toHaveBeenCalledWith(expect.objectContaining({
      type: 'action_due', title: 'Time to: Answer replies', priority: 'medium', link: '/brain/threads?thread=due',
    }));
    expect(storage.byId.get('due').remindedFor).toBe('2026-10-06T17:30:00.000Z');

    // A restart (or the write the stamp itself triggers) neither repeats the
    // reminder nor re-arms the unchanged timer.
    expect(await reconcileHumanActionReminders(deps)).toEqual({ armed: 1, fired: 0 });
    expect(deps.addNotification).toHaveBeenCalledTimes(1);
    expect(deps.scheduler.schedule).toHaveBeenCalledTimes(1);
  });

  it('disarms a step that was finished and re-arms one whose due time moved', async () => {
    const storage = fakeStore([step()]);
    const deps = depsFor(storage);
    await reconcileHumanActionReminders(deps);

    storage.byId.set('step-1', { ...storage.byId.get('step-1'), dueAt: '2026-10-06T20:00:00.000Z' });
    await reconcileHumanActionReminders(deps);
    expect(deps.scheduler.schedule).toHaveBeenLastCalledWith(expect.objectContaining({ delayMs: 2 * 60 * 60 * 1000 }));

    storage.byId.set('step-1', { ...storage.byId.get('step-1'), status: 'done' });
    await reconcileHumanActionReminders(deps);
    expect(deps.scheduler.cancel).toHaveBeenCalledWith('human-action-due:step-1');
  });

  it('withdraws reminders for closed, someday, missing, and rescheduled threads while keeping current reminders', async () => {
    const nextDueAt = '2026-10-06T19:00:00.000Z';
    const storage = fakeStore([
      step({ id: 'done', status: 'done', remindedFor: '2026-10-06T17:00:00.000Z' }),
      step({ id: 'someday', status: 'someday' }),
      step({ id: 'moved', dueAt: nextDueAt }),
      step({ id: 'open' }),
    ]);
    const deps = depsFor(storage, [
      dueNotification('done', '2026-10-06T17:00:00.000Z'),
      dueNotification('someday', '2026-10-06T19:00:00.000Z'),
      dueNotification('deleted', '2026-10-06T19:00:00.000Z'),
      dueNotification('moved', '2026-10-06T18:00:00.000Z'),
      dueNotification('moved', nextDueAt),
      dueNotification('open', '2026-10-06T19:00:00.000Z'),
      dueNotification('done', '2026-10-06T17:00:00.000Z', 'other'),
    ]);

    await reconcileHumanActionReminders(deps);

    expect(deps.notifications).toEqual([
      dueNotification('moved', nextDueAt),
      dueNotification('open', '2026-10-06T19:00:00.000Z'),
      dueNotification('done', '2026-10-06T17:00:00.000Z', 'other'),
    ]);
  });

  it('removes several pre-existing reminders for terminal threads during boot reconciliation', async () => {
    const storage = fakeStore([
      step({ id: 'done-a', status: 'done' }),
      step({ id: 'done-b', status: 'archived' }),
    ]);
    const deps = depsFor(storage, [
      dueNotification('done-a', '2026-10-06T19:00:00.000Z'),
      dueNotification('done-b', '2026-10-06T19:00:00.000Z'),
      dueNotification('done-b', '2026-10-06T20:00:00.000Z'),
    ]);

    await reconcileHumanActionReminders(deps);

    expect(deps.notifications).toEqual([]);
  });

  it('does not withdraw reminders when the thread list read fails', async () => {
    const storage = fakeStore([step({ status: 'done' })]);
    storage.getThreads.mockRejectedValueOnce(new Error('thread store unavailable'));
    const deps = depsFor(storage, [dueNotification('step-1', '2026-10-06T19:00:00.000Z')]);

    await expect(reconcileHumanActionReminders(deps)).rejects.toThrow('thread store unavailable');

    expect(deps.removeByMetadata).not.toHaveBeenCalled();
    expect(deps.notifications).toHaveLength(1);
  });

  it('fires a replacement reminder when the rescheduled due time arrives', async () => {
    const nextDueAt = '2026-10-06T19:00:00.000Z';
    const storage = fakeStore([step({ dueAt: nextDueAt })]);
    const deps = depsFor(storage, [dueNotification('step-1', '2026-10-06T18:00:00.000Z')]);
    await reconcileHumanActionReminders(deps);
    expect(deps.notifications).toEqual([]);

    deps.now = () => Date.parse(nextDueAt);
    await reconcileHumanActionReminders(deps);

    expect(deps.addNotification).toHaveBeenCalledTimes(1);
    expect(deps.addNotification).toHaveBeenCalledWith(expect.objectContaining({
      type: 'action_due', metadata: { threadId: 'step-1', dueAt: nextDueAt },
    }));
  });

  it('notifies once when the timer and a catch-up fire for the same step', async () => {
    const storage = fakeStore([step({ dueAt: '2026-10-06T17:59:00.000Z' })]);
    const deps = depsFor(storage);
    const fired = await Promise.all([fireHumanActionReminder('step-1', deps), fireHumanActionReminder('step-1', deps)]);
    expect(fired.filter(Boolean)).toHaveLength(1);
    expect(deps.addNotification).toHaveBeenCalledTimes(1);
  });

  it('re-arms a step whose timer woke before it was due instead of dropping it', async () => {
    const storage = fakeStore([step({ dueAt: '2026-10-06T19:00:00.000Z' })]);
    const deps = depsFor(storage);
    expect(await fireHumanActionReminder('step-1', deps)).toBe(false);
    expect(deps.addNotification).not.toHaveBeenCalled();
    expect(deps.requeue).toHaveBeenCalledTimes(1);
  });
});
