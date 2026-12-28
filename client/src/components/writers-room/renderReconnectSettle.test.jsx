import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';

// #15167: a render that finishes while the socket is down never replays its
// image-gen:* event, so the card / live button stayed on "Rendering…". A socket
// `connect` must re-read the pending job and settle it.

const handlers = new Map();
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, fn) => { handlers.set(event, fn); },
    off: (event, fn) => { if (handlers.get(event) === fn) handlers.delete(event); },
    emit: () => {},
  },
}));
const getMediaJob = vi.fn();
vi.mock('../../services/apiMediaJobs', () => ({ getMediaJob: (...a) => getMediaJob(...a) }));
const generateImage = vi.fn();
vi.mock('../../services/apiImageVideo', () => ({ generateImage: (...a) => generateImage(...a) }));
const getWritersRoomAnalysis = vi.fn();
vi.mock('../../services/apiWritersRoom', () => ({
  getWritersRoomAnalysis: (...a) => getWritersRoomAnalysis(...a),
  reserveWritersRoomRenderPreview: vi.fn(async () => ({ renderUsage: { count: 1 } })),
  attachWritersRoomSceneImage: vi.fn(),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [] })),
}));

import SceneCard from './SceneCard';
import LiveRenderPanel from './LiveRenderPanel';

const reconnect = () => act(async () => { handlers.get('connect')?.(); });

beforeEach(() => {
  handlers.clear();
  getMediaJob.mockReset();
  generateImage.mockReset();
  getWritersRoomAnalysis.mockReset();
  generateImage.mockResolvedValue({ jobId: 'job-1', status: 'queued' });
});
afterEach(cleanup);

describe('SceneCard debug menu', () => {
  it('runs the chosen action and leaves focus on the trigger', async () => {
    const onDebug = vi.fn();
    const scene = { id: 's1', heading: 'Kitchen', visualPrompt: 'a kitchen at dawn' };
    render(<SceneCard scene={scene} workId="w1" analysisId="a1" workTitle="Example Work" onDebug={onDebug} />);
    const trigger = screen.getByRole('button', { name: 'Debug this scene' });
    fireEvent.click(trigger);
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Why this image?' })); });
    expect(onDebug).toHaveBeenCalledWith({ kind: 'why-image', scene });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

describe('SceneCard reconnect settle', () => {
  const scene = { id: 's1', heading: 'Kitchen', visualPrompt: 'a kitchen at dawn' };
  const analysis = { id: 'a1', sceneImages: { s1: { filename: 'job-1.png', jobId: 'job-1' } } };

  async function startRender(props = {}) {
    render(<SceneCard scene={scene} workId="w1" analysisId="a1" workTitle="Example Work" {...props} />);
    const button = screen.getByTitle("Queue an image render using this scene's visual prompt");
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    return button;
  }

  it('leaves the running state and re-enables Render when the completed event was missed', async () => {
    getMediaJob.mockResolvedValue({ status: 'completed', result: { path: '/data/images/job-1.png' } });
    getWritersRoomAnalysis.mockResolvedValue(analysis);
    const onSceneImageAttached = vi.fn();
    const button = await startRender({ onSceneImageAttached });
    await reconnect();
    expect(button).not.toBeDisabled();
    expect(button).toHaveTextContent('↻');
    expect(document.querySelector('img[src="/data/images/job-1.png"]')).not.toBeNull();
    await waitFor(() => expect(onSceneImageAttached).toHaveBeenCalledWith(analysis));
  });

  it('clears a canceled render directly and ignores cancellation for other jobs', async () => {
    const button = await startRender();
    act(() => handlers.get('image-gen:canceled')({ generationId: 'other' }));
    expect(button).toBeDisabled();
    act(() => handlers.get('image-gen:canceled')({ generationId: 'job-1' }));
    expect(button).not.toBeDisabled();
    expect(getMediaJob).not.toHaveBeenCalled();
  });

  it('keeps rendering while the job is still running', async () => {
    getMediaJob.mockResolvedValue({ status: 'running' });
    const button = await startRender();
    await reconnect();
    expect(button).toBeDisabled();
  });

  it('shows the failure and re-enables Render when the failed event was missed', async () => {
    getMediaJob.mockResolvedValue({ status: 'failed', error: 'GPU out of memory' });
    const button = await startRender();
    await reconnect();
    expect(button).not.toBeDisabled();
    expect(screen.getByText('GPU out of memory')).toBeInTheDocument();
  });
});

describe('LiveRenderPanel reconnect settle', () => {
  const body = '## Kitchen\nShe pours coffee.';
  const renderContext = {
    analysisId: 'a1',
    scenes: [{ id: 's1', heading: 'Kitchen', visualPrompt: 'a kitchen at dawn' }],
  };

  async function startRender(onSceneImageAttached = vi.fn()) {
    render(
      <LiveRenderPanel
        workId="w1"
        liveMode={{ enabled: true, dailyRenderBudget: 5 }}
        getCursorOffset={() => 3}
        body={body}
        renderContext={renderContext}
        registerQueue={() => {}}
        onSceneImageAttached={onSceneImageAttached}
        workTitle="Example Work"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Render scene/ }));
    await screen.findByRole('button', { name: /Rendering…/ });
    return onSceneImageAttached;
  }

  it('unblocks the Render button and refreshes the analysis when the completed event was missed', async () => {
    getMediaJob.mockResolvedValue({ status: 'completed', result: { path: '/data/images/job-1.png' } });
    const analysis = { id: 'a1', sceneImages: { s1: { filename: 'job-1.png' } } };
    getWritersRoomAnalysis.mockResolvedValue(analysis);
    const onAttached = await startRender();
    await reconnect();
    expect(await screen.findByRole('button', { name: /Render scene/ })).not.toBeDisabled();
    expect(getWritersRoomAnalysis).toHaveBeenCalledWith('w1', 'a1', { silent: true });
    await waitFor(() => expect(onAttached).toHaveBeenCalledWith(analysis));
  });

  it('stays rendering while the job is still running', async () => {
    getMediaJob.mockResolvedValue({ status: 'running' });
    await startRender();
    await reconnect();
    expect(screen.getByRole('button', { name: /Rendering…/ })).toBeDisabled();
  });
});

describe('SceneCard failed re-render keeps the earlier picture', () => {
  const scene = { id: 's1', heading: 'Kitchen', visualPrompt: 'a kitchen at dawn' };
  const initialImage = { filename: 'old.png', jobId: 'job-0', prompt: 'old prompt' };
  const renderButton = () => screen.getByTitle("Queue an image render using this scene's visual prompt");

  async function rerender(props = {}) {
    render(<SceneCard scene={scene} workId="w1" analysisId="a1" workTitle="Example Work" initialImage={initialImage} {...props} />);
    await act(async () => { fireEvent.click(renderButton()); });
  }

  it('shows the earlier picture and the error together when the re-render fails', async () => {
    await rerender();
    act(() => handlers.get('image-gen:failed')({ generationId: 'job-1', error: 'GPU out of memory' }));
    expect(document.querySelector('img[src="/data/images/old.png"]')).not.toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('GPU out of memory');
    expect(renderButton()).not.toBeDisabled();
  });

  it('retries the render from the Retry button on the failed card', async () => {
    await rerender();
    act(() => handlers.get('image-gen:failed')({ generationId: 'job-1', error: 'boom' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(generateImage).toHaveBeenCalledTimes(2);
  });

  it('restores the earlier picture when the render request is refused', async () => {
    generateImage.mockRejectedValueOnce(new Error('insufficient balance'));
    await rerender();
    expect(document.querySelector('img[src="/data/images/old.png"]')).not.toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('insufficient balance');
  });

  it('replaces the earlier picture with the new one when the re-render succeeds', async () => {
    await rerender();
    act(() => handlers.get('image-gen:completed')({ generationId: 'job-1', path: '/data/images/new.png' }));
    expect(document.querySelector('img[src="/data/images/new.png"]')).not.toBeNull();
    expect(document.querySelector('img[src="/data/images/old.png"]')).toBeNull();
  });

  it('shows only the error when the first render of a scene fails', async () => {
    render(<SceneCard scene={scene} workId="w1" analysisId="a1" workTitle="Example Work" />);
    await act(async () => { fireEvent.click(renderButton()); });
    act(() => handlers.get('image-gen:failed')({ generationId: 'job-1', error: 'GPU out of memory' }));
    expect(screen.getByRole('alert')).toHaveTextContent('GPU out of memory');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(document.querySelector('img')).toBeNull();
  });
});

// #25012: a render that fails at once can emit image-gen:failed before the
// kickoff response hands the card its job id.
describe('terminal event that beats the kickoff response', () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  it('SceneCard shows the failure of a job that failed before its id was known', async () => {
    const kickoff = deferred();
    generateImage.mockReturnValueOnce(kickoff.promise);
    const scene = { id: 's1', heading: 'Kitchen', visualPrompt: 'a kitchen at dawn' };
    render(<SceneCard scene={scene} workId="w1" analysisId="a1" workTitle="Example Work" />);
    const button = screen.getByTitle("Queue an image render using this scene's visual prompt");
    await act(async () => { fireEvent.click(button); });
    act(() => handlers.get('image-gen:failed')({ generationId: 'job-1', error: 'provider refused' }));
    act(() => handlers.get('image-gen:failed')({ generationId: 'other', error: 'someone else' }));
    await act(async () => { kickoff.resolve({ jobId: 'job-1', status: 'queued' }); });
    expect(screen.getByRole('alert')).toHaveTextContent('provider refused');
    expect(screen.queryByText('someone else')).toBeNull();
    expect(button).not.toBeDisabled();
  });

  it('LiveRenderPanel leaves Rendering… for a job that failed before its id was known', async () => {
    const kickoff = deferred();
    generateImage.mockReturnValueOnce(kickoff.promise);
    render(
      <LiveRenderPanel
        workId="w1"
        liveMode={{ enabled: true, dailyRenderBudget: 5 }}
        getCursorOffset={() => 3}
        body={'## Kitchen\nShe pours coffee.'}
        renderContext={{ analysisId: 'a1', scenes: [{ id: 's1', heading: 'Kitchen', visualPrompt: 'a kitchen at dawn' }] }}
        registerQueue={() => {}}
        onSceneImageAttached={vi.fn()}
        workTitle="Example Work"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Render scene/ }));
    await screen.findByRole('button', { name: /Rendering…/ });
    act(() => handlers.get('image-gen:failed')({ generationId: 'job-1', error: 'provider refused' }));
    await act(async () => { kickoff.resolve({ jobId: 'job-1', status: 'queued' }); });
    expect(await screen.findByRole('button', { name: /Render scene/ })).not.toBeDisabled();
  });
});
