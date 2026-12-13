/**
 * "Daily Briefing Ready" is announced only when a briefing with content exists
 * for today: a green agent run that saved nothing sends no notification.
 * Drives the real `agent:completed` listener registered by `init()`.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

vi.mock('./cosState.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ensureDirectories: vi.fn(async () => {}),
  isDaemonRunning: () => false,
  loadState: vi.fn(async () => ({ paused: true, running: false, agents: {}, config: { maxConcurrentAgents: 0 } })),
}));
vi.mock('../notifications.js', async (importOriginal) => ({
  ...(await importOriginal()),
  addNotification: vi.fn(async () => ({})),
}));
vi.mock('./cosJobScheduler.js', async (importOriginal) => ({
  ...(await importOriginal()),
  handleJobAgentCompleted: vi.fn(async () => {}),
}));
vi.mock('./cosReports.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTodaysBriefing: vi.fn(),
  getBriefingImageAttachments: vi.fn(async () => []),
}));

const { init } = await import('./cos.js');
const { cosEvents } = await import('./cosEvents.js');
const { addNotification } = await import('../notifications.js');
const { getTodaysBriefing } = await import('./cosReports.js');

const drain = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const briefingRun = (success = true) => ({ id: 'agent-brief', metadata: { jobId: 'job-daily-briefing', autonomousJob: true }, result: { success } });

describe('Daily Briefing ready notification', () => {
  beforeAll(async () => { await init(); await drain(); });
  beforeEach(() => { vi.mocked(addNotification).mockClear(); });

  it('sends nothing when the run saved no briefing', async () => {
    vi.mocked(getTodaysBriefing).mockResolvedValue(null);
    cosEvents.emit('agent:completed', briefingRun());
    await drain();
    expect(addNotification).not.toHaveBeenCalled();
  });

  it('announces the saved briefing under its own date', async () => {
    vi.mocked(getTodaysBriefing).mockResolvedValue({ date: '2026-12-13', content: '# Briefing' });
    cosEvents.emit('agent:completed', briefingRun());
    await drain();
    expect(addNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Daily Briefing Ready',
      link: '/cos/briefing',
      metadata: expect.objectContaining({ date: '2026-12-13', agentId: 'agent-brief' }),
    }));
  });

  it('does not check or announce for a failed run', async () => {
    vi.mocked(getTodaysBriefing).mockClear();
    cosEvents.emit('agent:completed', briefingRun(false));
    await drain();
    expect(getTodaysBriefing).not.toHaveBeenCalled();
    expect(addNotification).not.toHaveBeenCalled();
  });
});
