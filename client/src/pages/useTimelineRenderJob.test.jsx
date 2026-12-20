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
  const options = { projectId: 'timeline-1', hasSegments: true, flushForRender: vi.fn().mockResolvedValue(true), navigate: vi.fn(), ...overrides };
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
  act(() => lastEventSource().emit({ type: 'complete', result: { id: 'clip', notes: ['Segment 1: the dissolve into segment 2 plays as a cut.'] } }));
  expect(toast).toHaveBeenCalledWith('Segment 1: the dissolve into segment 2 plays as a cut.', { duration: 10000 });
});

it('tracks progress, navigates on completion, and accepts a second render after a terminal frame', async () => {
  renderTimelineProject.mockResolvedValueOnce({ jobId: 'job-1' }).mockResolvedValueOnce({ jobId: 'job-2' });
  const { result, navigate } = mountRenderJob();

  await act(() => result.current.handleRender());
  const first = lastEventSource();
  expect(first.url).toBe('/api/video-timeline/job-1/events');
  act(() => first.emit({ type: 'progress', progress: 0.42 }));
  expect(result.current.renderProgress).toBe(0.42);
  act(() => first.emit({ type: 'complete', result: { id: 'new-clip' } }));
  expect(first.closed).toBe(true);
  expect(result.current.renderJobId).toBeNull();
  expect(result.current.renderProgress).toBe(0);
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/media/history?preview=' + encodeURIComponent('video:new-clip'));

  await act(() => result.current.handleRender());
  expect(result.current.renderJobId).toBe('job-2');
  expect(navigate).toHaveBeenCalledOnce();
  act(() => lastEventSource().fail());
  expect(result.current.renderJobId).toBeNull();
  expect(toast.error).toHaveBeenCalledWith('Lost connection to render — check Media History');
});

it('reattaches to an existing render and lets the stream settle a cancel race', async () => {
  renderTimelineProject.mockRejectedValue(Object.assign(new Error('Running'), {
    code: 'RENDER_IN_PROGRESS', context: { jobId: 'existing' },
  }));
  cancelTimelineRender.mockRejectedValue(Object.assign(new Error('Finished'), { code: 'ALREADY_TERMINAL' }));
  const { result, navigate } = mountRenderJob();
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
  expect(navigate).not.toHaveBeenCalled();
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
