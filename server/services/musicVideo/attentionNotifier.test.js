import { describe, it, expect, vi, beforeEach } from 'vitest';

let stored = [];
const listProjectIds = vi.fn();
vi.mock('./projects/projects.js', () => ({ listProjectIds }));
const addNotification = vi.fn(async (field, value, note) => {
  stored = stored.filter(n => n.type !== note.type || n.metadata[field] !== value);
  stored.push(note);
});
vi.mock('../notifications.js', () => ({
  getNotifications: async ({ type }) => stored.filter(note => note.type === type),
  replaceByMetadata: addNotification,
  removeByMetadata: async (field, value, filter) => {
    stored = stored.filter(n => n.metadata[field] !== value || !filter(n));
  },
  NOTIFICATION_TYPES: { MUSIC_VIDEO_ATTENTION: 'music_video_attention' },
}));

const { musicVideoEvents } = await import('./events.js');
const { initMusicVideoAttentionNotifier, __resetAttentionNotifierForTests } = await import('./attentionNotifier.js');

await initMusicVideoAttentionNotifier();
initMusicVideoAttentionNotifier(); // idempotent: a second call must not double-subscribe

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const emit = async (event, payload) => { musicVideoEvents.emit(event, payload); await settle(); };
const project = (extra = {}) => ({ id: 'mv-1', name: 'Example Video', ...extra });

beforeEach(() => {
  stored = [];
  addNotification.mockClear();
  __resetAttentionNotifierForTests();
});

describe('startup cleanup of music video attention notifications', () => {
  it.each([false, true])('preserves live alerts and only purges orphaned alerts after a successful list read (failed: %s)', async failed => {
    const live = { type: 'music_video_attention', metadata: { projectId: 'mv-live' } };
    const orphan = { type: 'music_video_attention', metadata: { projectId: 'mv-deleted' } };
    const unrelated = { type: 'code_review', metadata: { projectId: 'mv-deleted' } };
    stored = [live, orphan, unrelated];
    if (failed) listProjectIds.mockRejectedValueOnce(new Error('Project list unavailable'));
    else listProjectIds.mockResolvedValueOnce(['mv-live']);

    vi.resetModules();
    const { initMusicVideoAttentionNotifier: start } = await import('./attentionNotifier.js');
    if (failed) await expect(start()).rejects.toThrow('Project list unavailable');
    else await start();
    expect(stored).toEqual(failed ? [live, orphan, unrelated] : [live, unrelated]);
  });
});

describe('music video attention notifications (#10156)', () => {
  it('raises one deep-linked notification when a scheduled run parks at an approval, however often it re-emits', async () => {
    const run = { id: 'run-1', status: 'awaiting-approval', awaiting: 'lyrics', stage: 'style' };
    for (let i = 0; i < 3; i += 1) await emit('autonomous', { projectId: 'mv-1', run, project: project() });
    expect(addNotification).toHaveBeenCalledTimes(1);
    expect(addNotification.mock.calls[0][2]).toMatchObject({
      type: 'music_video_attention',
      link: '/music-video/mv-1/setup#mv-auto-edit',
      description: expect.stringContaining('Example Video'),
      metadata: { projectId: 'mv-1', runId: 'run-1', status: 'awaiting-approval' },
    });
  });

  it('notifies for needs-human, failed and completed but not for a running run', async () => {
    await emit('autonomous', { projectId: 'mv-1', run: { id: 'r', status: 'running', stage: 'produce' }, project: project() });
    expect(addNotification).not.toHaveBeenCalled();
    for (const status of ['needs-human', 'failed', 'completed']) {
      await emit('autonomous', { projectId: 'mv-1', run: { id: 'r', status, stage: 'produce', error: 'boom' }, project: project() });
    }
    expect(addNotification.mock.calls.map(([, , n]) => n.metadata.status)).toEqual(['needs-human', 'failed', 'completed']);
    expect(stored).toEqual([expect.objectContaining({ title: 'Music video finished', link: '/music-video/mv-1/review' })]);
  });

  it('notifies when production or a board auto-review stops on a limit', async () => {
    await emit('production', { projectId: 'mv-1', run: { id: 'p-1', status: 'limit-reached', stopReason: 'budget spent' }, project: project() });
    await emit('auto-review', { projectId: 'mv-1', run: { id: 'a-1', status: 'needs-human', stopReason: 'could not verify' }, project: project() });
    expect(addNotification.mock.calls.map(([, , n]) => n.link)).toEqual(['/music-video/mv-1/produce', '/music-video/mv-1/review']);
  });

  it('keeps the latest production alert and withdraws it on resume, restart and deletion', async () => {
    const send = (id, status, stopReason, action) => emit('production', {
      projectId: 'mv-1', run: { id, status, stopReason }, project: project(), action,
    });
    const otherType = { type: 'code_review', metadata: { projectId: 'mv-1' } };
    stored.push(otherType);
    await send('p-1', 'blocked', 'first reason');
    await send('p-1', 'running');
    expect(stored).toEqual([otherType]);
    await send('p-1', 'blocked', 'first reason');
    await send('p-1', 'blocked', 'latest reason');
    expect(addNotification).toHaveBeenCalledTimes(3);
    expect(stored).toEqual([otherType, expect.objectContaining({ description: expect.stringContaining('latest reason') })]);

    await send('different-run', 'running');
    expect(stored).toHaveLength(2);
    await send('p-2', 'running', null, { type: 'started' });
    expect(stored).toEqual([otherType]);
    await send('p-2', 'needs-human', 'needs direction');
    await send('p-1', 'blocked', 'latest reason');
    expect(stored).toEqual([otherType, expect.objectContaining({ metadata: expect.objectContaining({ runId: 'p-2' }) })]);
    await emit('project-deleted', { projectId: 'mv-1' });
    expect(stored).toEqual([otherType]);
  });

  it('stays silent where another notification already covers the stop', async () => {
    // Production owned by an autonomous run: the run's own needs-human notification covers it.
    await emit('production', { projectId: 'mv-1', run: { id: 'p-1', status: 'needs-human' }, project: project({ autonomousRun: { output: { productionRunId: 'p-1' } } }) });
    // Auto-review owned by a production run, a user pause and a passing review.
    await emit('auto-review', { projectId: 'mv-1', run: { id: 'a-1', status: 'limit-reached', productionRunId: 'p-1' }, project: project() });
    await emit('auto-review', { projectId: 'mv-1', run: { id: 'a-2', status: 'stopped' }, project: project() });
    await emit('auto-review', { projectId: 'mv-1', run: { id: 'a-3', status: 'passed' }, project: project() });
    expect(addNotification).not.toHaveBeenCalled();
  });
});
