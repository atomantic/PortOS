import { describe, it, expect, vi, beforeEach } from 'vitest';

const ideas = [];
const projects = [];
const startAutonomousVideo = vi.fn();
const loadSchedule = vi.fn();
const developIdea = vi.fn();
const linked = { developed: new Set(), lookMade: [] };
vi.mock('../taskScheduleStore.js', () => ({ loadSchedule }));
vi.mock('../brain/brainStorage.js', () => ({ getIdeas: async () => ideas }));
vi.mock('../musicVideo/projects/projects.js', () => ({ listProjects: async () => projects }));
vi.mock('../musicVideo/autonomous/autonomousService.js', () => ({ startAutonomousVideo }));
vi.mock('../brain/developIdea.js', () => ({ developIdea }));
vi.mock('../brain/ideaProjects.js', () => ({
  ideaKey: (kind, id) => `${kind}:${id}`,
  developedIdeaKeys: async () => linked.developed,
  proposeIdeaMatches: async () => linked.lookMade,
}));

const { countPending, run } = await import('./musicVideoAutopilot.js');

const idea = (id, createdAt, extra = {}) => ({ id, title: `Idea ${id}`, oneLiner: `about ${id}`, status: 'active', createdAt, tags: [], ...extra });
const project = (name, status, ideaId, kind = 'schedule') => ({ name, autonomousRun: { status, brief: { origin: { kind, ideaId } } } });

beforeEach(() => {
  ideas.length = 0;
  projects.length = 0;
  startAutonomousVideo.mockReset();
  loadSchedule.mockReset();
  developIdea.mockReset();
  linked.developed = new Set();
  linked.lookMade = [];
  loadSchedule.mockResolvedValue({ tasks: {} });
  startAutonomousVideo.mockImplementation(async () => ({ project: { id: 'mv-made', name: 'Made' } }));
});

describe('music-video-autopilot scheduled handler', () => {
  it('starts one run from the oldest unused idea, carrying the task settings and the idea as origin', async () => {
    ideas.push(idea('new', '2026-02-01T00:00:00.000Z'), idea('old', '2026-01-01T00:00:00.000Z'));
    const out = await run({ params: { musicVideoAutopilot: { tools: ['code:render'], checkpoints: ['lyrics'], providerId: 'prov', model: 'm' } } });
    expect(out).toMatchObject({ dispatched: true });
    expect(startAutonomousVideo).toHaveBeenCalledTimes(1);
    expect(startAutonomousVideo.mock.calls[0][0]).toMatchObject({
      tools: ['code:render'], checkpoints: ['lyrics'], providerId: 'prov', model: 'm',
      prompt: expect.stringContaining('Idea old'), origin: { kind: 'schedule', ideaId: 'old', ideaTitle: 'Idea old' },
    });
  });

  const grant = { authorizedBy: { kind: 'session', sessionId: 'fixture-agent-session' }, authorizedAt: '2026-11-29T00:00:00.000Z' };
  const choices = { autoApprove: ['art', 'proof'], orchestrator: { providerId: 'fixture-reviewer', model: 'fixture-model' }, budgetUsd: 4 };
  const saveSettings = (settings) => loadSchedule.mockResolvedValue({
    tasks: { 'music-video-autopilot': { taskMetadata: { musicVideoAutopilot: settings } } },
  });

  it('starts with approvals from the persisted schedule and carries the authorizing identity into the run', async () => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z'));
    const saved = { ...choices, standingGrant: grant };
    saveSettings(saved);
    expect(await run({ params: { musicVideoAutopilot: saved } })).toMatchObject({ dispatched: true });
    expect(startAutonomousVideo).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...choices, orchestrator: { ...choices.orchestrator, effort: null } }),
      { autoApproveAuthorized: { kind: 'schedule', ...grant } },
    );
    expect(startAutonomousVideo.mock.calls[0][0]).not.toHaveProperty('standingGrant');
  });

  it.each([
    ['unsaved', choices],
    ['malformed', { ...choices, standingGrant: { ...grant, authorizedAt: 'invalid' } }],
    ['revoked', { autoApprove: [], budgetUsd: 4 }],
    ['different budget', { ...choices, budgetUsd: 2, standingGrant: grant }],
  ])('discards approval authority when the saved grant is %s', async (_label, saved) => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z'));
    saveSettings(saved);
    // Incoming params can carry a plausible-looking grant from a stale
    // schedule read or a maintenance override. Only the current stored one counts.
    expect(await run({ params: { musicVideoAutopilot: { ...choices, standingGrant: grant } } })).toMatchObject({ dispatched: true });
    expect(startAutonomousVideo).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ autoApprove: [], budgetUsd: 4 }),
      { autoApproveAuthorized: false },
    );
    expect(startAutonomousVideo.mock.calls[0][0]).not.toHaveProperty('orchestrator');
  });

  it('dispatches one video when cron and Run Now fire together', async () => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z'));
    const results = await Promise.all([run(), run()]);
    expect(results).toMatchObject([
      { dispatched: true },
      { dispatched: false, reason: expect.stringContaining('already starting') },
    ]);
    expect(startAutonomousVideo).toHaveBeenCalledOnce();
  });

  it('links the idea to the video it starts, and never picks an idea a thread or an unanswered match says is made', async () => {
    ideas.push(idea('linked', '2026-01-01T00:00:00.000Z'), idea('looks-made', '2026-01-02T00:00:00.000Z'), idea('free', '2026-01-03T00:00:00.000Z'));
    linked.developed.add('brain.idea:linked');
    linked.lookMade = [{ ideaId: 'looks-made' }];
    await run({ params: {} });
    expect(developIdea).toHaveBeenCalledExactlyOnceWith({ source: { kind: 'brain.idea', id: 'free' }, target: 'music-video', targetId: 'mv-made' });
  });

  it('skips ideas an earlier run is using or finished, even from before runs were linked', async () => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z'), idea('b', '2026-01-02T00:00:00.000Z'), idea('c', '2026-01-03T00:00:00.000Z'));
    projects.push(project('A', 'completed', 'a'), project('B', 'failed', 'b'));
    await run({ params: {} });
    expect(startAutonomousVideo.mock.calls[0][0].origin.ideaId).toBe('b');
  });

  it('declines while a scheduled run is still live, so videos never pile up', async () => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z'));
    projects.push(project('In flight', 'needs-human', 'zzz'));
    expect(await run({ params: {} })).toMatchObject({ dispatched: false, reason: expect.stringContaining('In flight') });
    expect(await countPending({ params: {} })).toMatchObject({ count: 0 });
    expect(startAutonomousVideo).not.toHaveBeenCalled();
  });

  it('ignores a soft-deleted live project when choosing whether to dispatch', async () => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z'));
    projects.push({ ...project('Gone', 'needs-human', 'zzz'), deleted: true });

    expect(await run({ params: {} })).toMatchObject({ dispatched: true });
    expect(await countPending({ params: {} })).toMatchObject({ count: 1 });
  });

  it('names the parked project, why it is waiting and where to clear it, so the Schedule card can show it', async () => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z'));
    projects.push({ id: 'mv-9', name: 'Parked video', autonomousRun: { status: 'awaiting-approval', awaiting: 'lyrics', stage: 'style', brief: { origin: { kind: 'schedule', ideaId: 'zzz' } } } });
    const out = await run({ params: {} });
    expect(out.reason).toContain('"Parked video" is waiting for your approval of lyrics');
    expect(out.blocking).toMatchObject({ projectId: 'mv-9', status: 'awaiting-approval', link: '/music-video/mv-9/setup#mv-auto-edit' });
    expect((await countPending({ params: {} })).detail).toContain('Parked video');
  });

  it('declines with a reason when no idea is eligible, honoring the tag filter', async () => {
    ideas.push(idea('a', '2026-01-01T00:00:00.000Z', { tags: ['poem'] }));
    expect(await run({ params: { musicVideoAutopilot: { ideaTags: ['song'] } } })).toMatchObject({ dispatched: false });
    expect(await countPending({ params: { musicVideoAutopilot: { ideaTags: ['poem'] } } })).toMatchObject({ count: 1 });
    expect(startAutonomousVideo).not.toHaveBeenCalled();
  });
});
