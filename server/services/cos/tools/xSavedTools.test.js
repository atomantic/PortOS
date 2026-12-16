import { describe, expect, it, vi } from 'vitest';
import { xSavedAdapterHandlers } from './xSavedTools.js';

const saved = vi.hoisted(() => ({ runSavedPostAction: vi.fn(), queueSavedPostRender: vi.fn() }));
vi.mock('../../xSaved.js', () => saved);

const addNotificationOnce = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../notifications.js', () => ({
  addNotificationOnce, NOTIFICATION_TYPES: { MIND_MOOD_BOARD_IMPORT: 'mind_mood_board_import' },
  PRIORITY_LEVELS: { MEDIUM: 'medium' },
}));

const post = { accountId: '00000000-0000-4000-8000-000000000001', remoteId: '555' };

describe('Mind saved-X actions', () => {
  it.each(['study-video-style', 'research-software'])('does not spawn a worker for the %s hint', async action => {
    await expect(xSavedAdapterHandlers['x-saved.act'](null, { ...post, action }))
      .resolves.toMatchObject({ result: { status: 'skipped', reason: 'mind-direct-triage' } });
    expect(saved.runSavedPostAction).not.toHaveBeenCalled();
  });

  it('opens the imported board from one private notification and does not notify for zero new pins', async () => {
    const call = xSavedAdapterHandlers['x-saved.act'];
    saved.runSavedPostAction.mockResolvedValueOnce({ result: { ref: { boardId: 'mb-x', added: 2 } } })
      .mockResolvedValueOnce({ result: { ref: { boardId: 'mb-x', added: 0 } } });
    await expect(call(null, { ...post, action: 'add-to-mood-board' })).resolves.toMatchObject({
      result: { link: '/mood-boards/mb-x' },
    });
    expect(saved.runSavedPostAction).toHaveBeenLastCalledWith(post.accountId, post.remoteId,
      { action: 'add-to-mood-board', boardName: 'X Inspiration' }, { actor: 'mind' });
    await call(null, { ...post, action: 'add-to-mood-board', boardId: 'mb-x' });
    expect(addNotificationOnce).toHaveBeenCalledExactlyOnceWith('sourceKey', `${post.accountId}:${post.remoteId}:mb-x`,
      expect.objectContaining({ link: '/mood-boards/mb-x', type: 'mind_mood_board_import' }));
  });

  it('forwards only bounded text and the desired medium to the direct renderer', async () => {
    const render = xSavedAdapterHandlers['x-saved.render'];
    await expect(render(null, { ...post, kind: 'video', prompt: 'A lantern on a foggy bridge', provider: 'paid' })).rejects.toThrow();
    expect(saved.queueSavedPostRender).not.toHaveBeenCalled();
    saved.queueSavedPostRender.mockResolvedValueOnce({ status: 'queued' });
    await expect(render(null, { ...post, kind: 'video', prompt: 'A lantern on a foggy bridge' })).resolves.toEqual({ status: 'queued' });
    expect(saved.queueSavedPostRender).toHaveBeenCalledExactlyOnceWith(post.accountId, post.remoteId, {
      kind: 'video', prompt: 'A lantern on a foggy bridge',
    });
  });
});
