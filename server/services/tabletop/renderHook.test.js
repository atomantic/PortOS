import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const attachComponentRender = vi.fn(async () => ({ primaryImageRef: 'job-1.png' }));
const markComponentRenderTerminal = vi.fn(async () => null);
vi.mock('./records.js', () => ({ attachComponentRender, markComponentRenderTerminal }));

const { mediaJobEvents } = await import('../mediaJobQueue/index.js');
const hook = await import('./renderHook.js');

async function waitFor(predicate, { timeoutMs = 1000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor: predicate never became true');
}
const tick = () => new Promise((r) => setTimeout(r, 20));

const job = (params, { id = 'job-1', filename = 'job-1.png', queuedAt = '2026-01-01T00:00:00.000Z' } = {}) => ({
  id, kind: 'image', params, queuedAt, result: { filename },
});
const tag = { gameId: 'tabletop-1', componentId: 'cmp-1' };

describe('tabletop render hook', () => {
  beforeEach(() => {
    hook.__testing.reset();
    hook.initTabletopRenderHook();
    attachComponentRender.mockClear();
    markComponentRenderTerminal.mockClear();
  });
  afterEach(() => hook.__testing.reset());

  it('files a matching tabletopComponent image and ignores other tags', async () => {
    mediaJobEvents.emit('completed', job({ prompt: 'x' }));
    mediaJobEvents.emit('completed', job({ tabletopComponent: { gameId: '../secrets', componentId: 'cmp-1' } }));
    mediaJobEvents.emit('completed', job({ tabletopComponent: { gameId: 'tabletop-1', componentId: 'cmp/../x' } }));
    mediaJobEvents.emit('completed', job({ tabletopComponent: tag }));
    await waitFor(() => attachComponentRender.mock.calls.length > 0);
    expect(attachComponentRender).toHaveBeenCalledTimes(1);
    expect(attachComponentRender).toHaveBeenCalledWith(expect.objectContaining({
      gameId: 'tabletop-1', componentId: 'cmp-1', filename: 'job-1.png', jobId: 'job-1',
    }));
  });

  it('drops an older render that finishes after a newer one for the same component', async () => {
    mediaJobEvents.emit('completed', job({ tabletopComponent: tag }, { id: 'new', filename: 'new.png', queuedAt: '2026-01-02T00:00:00.000Z' }));
    await waitFor(() => attachComponentRender.mock.calls.length === 1);
    mediaJobEvents.emit('completed', job({ tabletopComponent: tag }, { id: 'old', filename: 'old.png', queuedAt: '2026-01-01T00:00:00.000Z' }));
    await tick();
    expect(attachComponentRender).toHaveBeenCalledTimes(1);
    expect(attachComponentRender.mock.calls[0][0].filename).toBe('new.png');
  });

  it('records a failed job only for a well-formed tag', async () => {
    mediaJobEvents.emit('failed', { ...job({ tabletopComponent: { gameId: 'not-a-game', componentId: 'cmp-1' } }), error: 'nope' });
    mediaJobEvents.emit('failed', { ...job({ tabletopComponent: tag }), error: 'boom' });
    await waitFor(() => markComponentRenderTerminal.mock.calls.length === 1);
    expect(markComponentRenderTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ gameId: 'tabletop-1', componentId: 'cmp-1', jobId: 'job-1' }),
      'failed',
      'boom',
    );
  });
});
