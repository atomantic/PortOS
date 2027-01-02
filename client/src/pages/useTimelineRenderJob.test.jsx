import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import toast from '../components/ui/Toast';
import { cancelTimelineRender, renderTimelineProject } from '../services/apiImageVideo.js';
import { MockEventSource, lastEventSource } from '../test/mockEventSource';
import { useTimelineRenderJob } from './useTimelineRenderJob';

vi.mock('../services/apiImageVideo.js', () => ({ cancelTimelineRender: vi.fn(), renderTimelineProject: vi.fn() }));
vi.mock('../components/ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

beforeEach(() => {
  vi.resetAllMocks();
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
});

afterEach(() => vi.unstubAllGlobals());

function mountRenderJob(overrides = {}) {
  const options = { projectId: 'timeline-1', project: { id: 'timeline-1' }, hasSegments: true, flushForRender: vi.fn().mockResolvedValue(true), ...overrides };
  return { ...renderHook(() => useTimelineRenderJob(options)), ...options };
}

it('refuses an empty timeline and aborts submission when the save fails', async () => {
  const empty = mountRenderJob({ hasSegments: false });
  await act(() => empty.result.current.handleRender());
  expect(toast.error).toHaveBeenCalledWith('Add at least one clip before rendering');
  expect(empty.flushForRender).not.toHaveBeenCalled();
  const failedSave = mountRenderJob({ flushForRender: vi.fn().mockResolvedValue(false) });
  await act(() => failedSave.result.current.handleRender());
  expect(failedSave.flushForRender).toHaveBeenCalledOnce();
  expect(renderTimelineProject).not.toHaveBeenCalled();
  expect(MockEventSource.instances).toHaveLength(0);
});

it('names an effect the render played as a plain cut when it completes', async () => {
  renderTimelineProject.mockResolvedValueOnce({ jobId: 'job-n' });
  const { result } = mountRenderJob();
  await act(() => result.current.handleRender());
  act(() => lastEventSource().emit({ type: 'complete', result: { id: 'clip', notes: ['Clip 1: the beat toggle into clip 2 is preview-only, so it plays as a cut.'] } }));
  expect(toast).toHaveBeenCalledWith('Clip 1: the beat toggle into clip 2 is preview-only, so it plays as a cut.', { duration: 10000 });
});

it('tracks progress, offers the finished video, and accepts a second render after a terminal frame', async () => {
  renderTimelineProject.mockResolvedValueOnce({ jobId: 'job-1' }).mockResolvedValueOnce({ jobId: 'job-2' });
  const { result } = mountRenderJob();
  expect(result.current.lastRender).toBeNull();

  await act(() => result.current.handleRender());
  const first = lastEventSource();
  expect(first.url).toBe('/api/video-timeline/job-1/events');
  act(() => first.emit({ type: 'progress', progress: 0.42 }));
  expect(result.current.renderProgress).toBe(0.42);
  act(() => first.emit({ type: 'complete', result: { id: 'new-clip', filename: 'timeline-cut.mp4', sourceUpdatedAt: 'u1' } }));
  expect(first.closed).toBe(true);
  expect(result.current.renderJobId).toBeNull();
  expect(result.current.renderProgress).toBe(0);
  expect(result.current.lastRender).toEqual({ historyId: 'new-clip', filename: 'timeline-cut.mp4', sourceUpdatedAt: 'u1', at: expect.any(String) });

  await act(() => result.current.handleRender());
  expect(result.current.renderJobId).toBe('job-2');
  act(() => lastEventSource().fail());
  expect(result.current.renderJobId).toBeNull();
  expect(toast.error).toHaveBeenCalledWith('Lost connection to render — check Media History');
});

it('picks up the running render when the user returns, and the last one when it ended meanwhile', async () => {
  const lastRender = { historyId: 'earlier', at: '2026-01-01T00:00:00.000Z' };
  const returned = mountRenderJob({ project: { id: 'timeline-1', activeRenderJobId: 'running', lastRender } });
  expect(returned.result.current.renderJobId).toBe('running');
  expect(lastEventSource().url).toBe('/api/video-timeline/running/events');
  act(() => lastEventSource().emit({ type: 'progress', progress: 0.7 }));
  expect(returned.result.current.renderProgress).toBe(0.7);
  await act(() => returned.result.current.handleCancel());
  expect(cancelTimelineRender).toHaveBeenCalledWith('running', expect.anything());
  expect(renderTimelineProject).not.toHaveBeenCalled();

  MockEventSource.reset();
  const late = mountRenderJob({ project: { id: 'timeline-1', lastRender } });
  expect(late.result.current).toMatchObject({ renderJobId: null, lastRender });
  expect(MockEventSource.instances).toHaveLength(0);
});

it('asks before it renders an unchanged cut again', async () => {
  const lastRender = { historyId: 'done', at: '2026-01-01T00:00:00.000Z' };
  renderTimelineProject.mockRejectedValueOnce(Object.assign(new Error('Unchanged'), { code: 'RENDER_UNCHANGED', context: { lastRender } }))
    .mockResolvedValueOnce({ jobId: 'job-2' });
  const { result } = mountRenderJob();
  await act(() => result.current.handleRender());
  expect(result.current).toMatchObject({ unchanged: true, lastRender, renderJobId: null });
  expect(toast.error).not.toHaveBeenCalled();
  await act(() => result.current.handleRender({ again: true }));
  expect(renderTimelineProject.mock.calls.map(([, body]) => body)).toEqual([{ again: false }, { again: true }]);
  expect(result.current).toMatchObject({ unchanged: false, renderJobId: 'job-2' });
});

it('drops the question about an unchanged cut when an edit is saved', async () => {
  renderTimelineProject.mockRejectedValueOnce(Object.assign(new Error('Unchanged'), { code: 'RENDER_UNCHANGED', context: { lastRender: { historyId: 'done', at: '2026-01-01T00:00:00.000Z' } } }));
  const options = { projectId: 'timeline-1', project: { id: 'timeline-1', updatedAt: 'one' }, hasSegments: true, flushForRender: async () => true };
  const { result, rerender } = renderHook((props) => useTimelineRenderJob(props), { initialProps: options });
  await act(() => result.current.handleRender());
  expect(result.current.unchanged).toBe(true);
  rerender({ ...options, project: { id: 'timeline-1', updatedAt: 'two' } });
  expect(result.current.unchanged).toBe(false);
});

it('reattaches to an existing render and lets the stream settle a cancel race', async () => {
  renderTimelineProject.mockRejectedValue(Object.assign(new Error('Running'), {
    code: 'RENDER_IN_PROGRESS', context: { jobId: 'existing' },
  }));
  cancelTimelineRender.mockRejectedValue(Object.assign(new Error('Finished'), { code: 'ALREADY_TERMINAL' }));
  const { result } = mountRenderJob();
  await act(() => result.current.handleRender());
  expect(result.current.renderJobId).toBe('existing');

  await act(async () => {
    await result.current.handleCancel();
    await result.current.handleCancel();
  });
  expect(cancelTimelineRender).toHaveBeenCalledOnce();
  expect(result.current.canceling).toBe(true);
  expect(toast.error).not.toHaveBeenCalled();

  act(() => lastEventSource().emit({ type: 'canceled' }));
  expect(result.current.renderJobId).toBeNull();
  expect(result.current.canceling).toBe(false);
  expect(toast).toHaveBeenCalledWith('Render cancelled');
});

it('reports missing clips and assets without opening a stream', async () => {
  renderTimelineProject.mockRejectedValue(Object.assign(new Error('Cannot render'), {
    code: 'MISSING_CLIPS', context: { missingClipIds: ['clip-1'], missingAssets: ['score.mp3'] },
  }));
  const { result } = mountRenderJob();
  await act(() => result.current.handleRender());

  expect(toast.error).toHaveBeenCalledWith('Render failed — 2 missing sources');
  expect(MockEventSource.instances).toHaveLength(0);
});

it('a double click on Render posts exactly one render', async () => {
  let resolveFlush;
  const flushForRender = vi.fn(() => new Promise((resolve) => { resolveFlush = resolve; }));
  renderTimelineProject.mockResolvedValue({ jobId: 'job-1' });
  const { result } = mountRenderJob({ flushForRender });

  act(() => {
    result.current.handleRender();
    result.current.handleRender();
  });
  expect(result.current.starting).toBe(true);
  await act(async () => { resolveFlush(true); });

  expect(flushForRender).toHaveBeenCalledOnce();
  expect(renderTimelineProject).toHaveBeenCalledOnce();
  expect(result.current.starting).toBe(false);
  expect(result.current.renderJobId).toBe('job-1');
});
