import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockVisibleIntersection } from '../../test/mockVisibleIntersection.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...a) => postMock.getInstanceFeatures(...a),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...a) => postMock.getPostStats(...a),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...a) => postMock.reportPostFunnelStep(...a),
}));

import MusicGenerationStatus from './MusicGenerationStatus.jsx';

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

const renderStatus = (props = {}) => render(
  <MemoryRouter initialEntries={['/music']}>
    <MusicGenerationStatus
      activeJob={{ status: 'running' }}
      activeJobId="music-job-1"
      generationEngine={{ id: 'ace-step', name: 'ACE-Step' }}
      elapsedSec={12}
      onCancel={vi.fn()}
      {...props}
    />
  </MemoryRouter>,
);

describe('MusicGenerationStatus — RenderPracticeOffer', () => {
  beforeEach(() => {
    mockVisibleIntersection();
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('shows RenderPracticeOffer and reports shown once when POST is enabled and incomplete', async () => {
    renderStatus();
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: '/music' });
    // PostPromptShown reports once the marker receives the viewport notification.
    await waitFor(() => expect(postMock.reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]));
  });

  it.each([
    ['POST is disabled', () => postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] })],
    ['POST is already completed today', () => postMock.getPostStats.mockResolvedValue({ completedToday: true })],
    ['offer was dismissed today', () => localStorage.setItem('portos.post.renderOfferHidden', new Date().toDateString())],
  ])('omits RenderPracticeOffer when %s', async (_label, arrange) => {
    arrange();
    renderStatus();
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('hides RenderPracticeOffer for the day when dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 25, 10) });
    renderStatus();
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(localStorage.getItem('portos.post.renderOfferHidden')).toBe(new Date(2026, 11, 25, 10).toDateString());
  });
});
