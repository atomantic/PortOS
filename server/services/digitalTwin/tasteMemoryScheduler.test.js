import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ settings: {}, schedule: vi.fn(() => ({ nextRunAt: 1 })), cancel: vi.fn(), learn: vi.fn(), held: vi.fn(() => false) }));
vi.mock('../eventScheduler.js', () => ({ schedule: fake.schedule, cancel: fake.cancel, getEvent: vi.fn(), parseCronToPrevRun: vi.fn() }));
vi.mock('../settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { settingsEvents: new EventEmitter(), getSettings: async () => fake.settings, getSettingsWithStatus: async () => ({ settings: fake.settings }) };
});
vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => 'Europe/Berlin' }));
vi.mock('../../lib/maintenanceAdmission.js', () => ({ maintenance: { held: fake.held } }));
vi.mock('./tasteMemory.js', () => ({ learnOnSchedule: fake.learn }));

const { startTasteMemoryScheduler, stopTasteMemoryScheduler } = await import('./tasteMemoryScheduler.js');
const { settingsEvents } = await import('../settings.js');
const handler = () => fake.schedule.mock.calls.at(-1)[0].handler;

describe('taste memory scheduler', () => {
  beforeEach(() => { vi.clearAllMocks(); fake.settings = {}; });
  afterEach(() => stopTasteMemoryScheduler());

  it('schedules nothing until the user turns it on, then weekly in their timezone', async () => {
    await startTasteMemoryScheduler();
    expect(fake.schedule).not.toHaveBeenCalled();
    fake.settings = { tasteMemory: { enabled: true } };
    settingsEvents.emit('settings:updated', fake.settings);
    await vi.waitFor(() => expect(fake.schedule).toHaveBeenCalledTimes(1));
    expect(fake.schedule.mock.calls[0][0]).toMatchObject({ type: 'recurrence', recurrence: { frequency: 'weekly' }, timezone: 'Europe/Berlin' });
    expect(fake.learn).not.toHaveBeenCalled();
  });

  it('skips a run that was turned off since, or that would interrupt maintenance', async () => {
    fake.settings = { tasteMemory: { enabled: true } };
    await startTasteMemoryScheduler();
    fake.held.mockReturnValueOnce(true);
    expect(await handler()()).toMatchObject({ skipped: true });
    fake.settings = { tasteMemory: { enabled: false } };
    expect(await handler()()).toMatchObject({ skipped: true });
    expect(fake.learn).not.toHaveBeenCalled();
    fake.settings = { tasteMemory: { enabled: true } };
    fake.learn.mockResolvedValue({ status: 'too-few', newReactions: 2 });
    expect(await handler()()).toEqual({ skipped: true, reason: '2 new reactions' });
  });
});
