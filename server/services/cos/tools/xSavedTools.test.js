import { describe, expect, it, vi } from 'vitest';
import { xSavedAdapterHandlers } from './xSavedTools.js';

const saved = vi.hoisted(() => ({ runSavedPostAction: vi.fn(), queueSavedPostRender: vi.fn() }));
vi.mock('../../xSaved.js', () => saved);

const post = { accountId: '00000000-0000-4000-8000-000000000001', remoteId: '555' };

describe('Mind saved-X actions', () => {
  it.each(['study-video-style', 'research-software'])('does not spawn a worker for the %s hint', async action => {
    await expect(xSavedAdapterHandlers['x-saved.act'](null, { ...post, action }))
      .resolves.toMatchObject({ result: { status: 'skipped', reason: 'mind-direct-triage' } });
    expect(saved.runSavedPostAction).not.toHaveBeenCalled();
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
