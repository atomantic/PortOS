import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';
import RenderStatusPanel, { RenderFailure } from './RenderStatusPanel.jsx';
import { FFMPEG_MISSING_MESSAGE } from '../../../../server/lib/ffmpeg/missing.js';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));

// The final's "Review export" button reads the export's reviews once; this suite has none.
vi.mock('../../services/apiExportReview.js', () => ({ listExportReviews: vi.fn(async () => []) }));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetInstanceFeatureCache();
  __resetRenderPracticeOfferCache();
  postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
  postMock.getPostStats.mockResolvedValue({ completedToday: false });
});
afterEach(cleanup);
it('keeps a persisted render failure visible after reload and isolates another project’s SSE failure', () => {
  const project = { id: 'mv-example', status: 'failed', renderError: 'Edit durationSec to a whole-frame duration and re-import.' };
  const { rerender } = render(<RenderFailure project={project} renderJob={{ failure: { projectId: 'other', message: 'Other failure' } }} />);
  expect(screen.getByRole('alert')).toHaveTextContent(project.renderError);
  expect(screen.queryByText('Other failure')).not.toBeInTheDocument();
  rerender(<RenderFailure project={project} renderJob={{ active: true, context: project.id }} />);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  rerender(<RenderFailure project={{ ...project, status: 'complete', renderError: null }} renderJob={{}} />);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('shows an amber out-of-date notice only when the final render is stale (#10143)', () => {
  const { rerender } = render(<RenderStatusPanel renderHistoryId="rh-1" stale />);
  expect(screen.getByRole('status')).toHaveTextContent('Final render is out of date — re-render');
  rerender(<RenderStatusPanel renderHistoryId="rh-1" />);
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

// Uniquely catches a refusal's one-tap fix acting on a shot it cannot fix, or a fix offered where none exists.
it('offers one tap that fixes the shots a render refusal names', async () => {
  const project = { id: 'mv-example', status: 'ready' };
  const onPatchShots = vi.fn(async () => {});
  const failure = { projectId: project.id, code: 'STALE_PERFORMANCE_TAKES', message: 'Shots 3 (no lip-sync record), 6 (re-timed): …',
    context: { stale: [{ sceneId: 'a', cutaway: true }, { sceneId: 'b', cutaway: false }, { sceneId: 'c', cutaway: true }] } };
  const { rerender } = render(<RenderFailure project={project} renderJob={{ failure }} onPatchShots={onPatchShots} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Switch these 2 to Cutaway' })); });
  expect(onPatchShots).toHaveBeenCalledWith(['a', 'c'], { shotMode: 'cutaway' }, 'Switched 2 shots to Cutaway');
  rerender(<RenderFailure project={project} renderJob={{ failure: { projectId: project.id, code: 'INSUFFICIENT_CLIP_COVERAGE', message: 'Shot 19 (0.58s short): …',
    context: { shortfalls: [{ sceneId: 'd', shortBySec: 0.58 }] } } }} onPatchShots={onPatchShots} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Hold the last frame on it' })); });
  expect(onPatchShots).toHaveBeenLastCalledWith(['d'], { holdLastFrame: true }, 'Holding the last frame on 1 shot');
  expect(onPatchShots).toHaveBeenCalledTimes(2);
  rerender(<RenderFailure project={project} renderJob={{ failure: { ...failure, code: 'MISSING_CLIPS' } }} onPatchShots={onPatchShots} />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('links each shot a refusal names to its card on the board', () => {
  const project = { id: 'mv-example', status: 'ready', scenes: [
    { sceneId: 'verse', startSec: 0, endSec: 4 }, { sceneId: 'chorus', startSec: 4, endSec: 8 }, { sceneId: 'outro', startSec: 8, endSec: 12 },
  ] };
  const failure = { projectId: project.id, code: 'MISSING_CLIPS', message: 'Shots 1, 2: the selected clip file are missing.', context: { sceneIds: ['verse', 'chorus'] } };
  render(<RenderFailure project={project} renderJob={{ failure }} />);
  const links = screen.getAllByRole('link');
  expect(links.map((link) => link.getAttribute('href'))).toEqual(['#scene-verse', '#scene-chorus']);
});

it('offers the previous final with its date and switches to it on request', async () => {
  const onUsePreviousFinal = vi.fn(async () => {});
  const { rerender } = render(<RenderStatusPanel renderHistoryId="rh-2" />);
  expect(screen.queryByRole('button', { name: 'Use previous final' })).not.toBeInTheDocument();
  rerender(<RenderStatusPanel renderHistoryId="rh-2" previousFinal={{ id: 'rh-1', createdAt: '2026-01-02T03:04:05Z' }} onUsePreviousFinal={onUsePreviousFinal} />);
  expect(screen.getByText(/^Previous final · /)).toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use previous final' })); });
  expect(onUsePreviousFinal).toHaveBeenCalledTimes(1);
});

it('links a render that failed for lack of ffmpeg to Settings → Software', () => {
  const project = { id: 'mv-example', status: 'failed', renderError: FFMPEG_MISSING_MESSAGE };
  render(<RenderFailure project={project} renderJob={{}} />, { wrapper: MemoryRouter });
  expect(screen.getByRole('link', { name: 'Open Settings → Software' })).toHaveAttribute('href', '/settings/software');
});

it('shows RenderPracticeOffer while rendering and hides it once idle', async () => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  try {
    const { rerender } = render(<RenderStatusPanel rendering progress={42} />, { wrapper: MemoryRouter });
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(link).toHaveAttribute('href', '/post/launcher?start=one&from=render');
    await waitFor(() => expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render'));

    rerender(<RenderStatusPanel rendering={false} renderHistoryId="rh-1" />);
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
