import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmShotJobs from './useFilmShotJobs.js';

const socketListeners = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, handler) => socketListeners.set(event, [...(socketListeners.get(event) || []), handler]),
    off: (event, handler) => socketListeners.set(event, (socketListeners.get(event) || []).filter((item) => item !== handler)),
    emit: vi.fn(), connected: false,
  },
}));
vi.mock('../../services/apiWritersRoom', () => ({
  listFilmStills: vi.fn(async () => ({ jobs: [], failed: [] })),
  listFilmClips: vi.fn(async () => ({ jobs: [], failed: [] })),
}));

const emit = (event, payload) => act(() => { (socketListeners.get(event) || []).forEach((handler) => handler(payload)); });
const queued = { jobId: 'job-1', shotId: 'pier' };

afterEach(() => { vi.useRealTimers(); socketListeners.clear(); });

// #25012: a still that fails at once can emit its failure before the queue response reaches `add`.
describe('useFilmShotJobs terminal event before the job is added', () => {
  async function mount() {
    const hook = renderHook(() => useFilmShotJobs('example', 'still', [{ id: 'one' }], 'one'));
    await waitFor(() => expect(hook.result.current.loadError).toBeNull());
    await act(async () => {});
    return hook;
  }

  it('files a job that failed first under failed, not rendering', async () => {
    const { result } = await mount();
    emit('image-gen:failed', { generationId: 'job-1', error: 'provider refused' });
    act(() => result.current.add([queued]));
    expect(result.current.rendering.has('pier')).toBe(false);
    expect(result.current.failed.get('pier')).toMatchObject({ jobId: 'job-1', status: 'failed', error: 'provider refused' });
  });

  it('never shows a job that completed first as rendering', async () => {
    const { result } = await mount();
    emit('image-gen:completed', { generationId: 'job-1' });
    act(() => result.current.add([queued]));
    expect(result.current.rendering.has('pier')).toBe(false);
    expect(result.current.failed.size).toBe(0);
  });

  it('leaves another job\'s failure off the card and drops stale events', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { result } = await mount();
    emit('image-gen:failed', { generationId: 'other', error: 'someone else' });
    emit('image-gen:failed', { generationId: 'job-1', error: 'late' });
    vi.advanceTimersByTime(16000);
    act(() => result.current.add([queued]));
    expect(result.current.rendering.has('pier')).toBe(true);
    expect(result.current.failed.size).toBe(0);
  });
});
