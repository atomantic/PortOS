import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

import ImageGenPreview from './ImageGenPreview.jsx';

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

const renderPreview = (generation = {}) => render(
  <MemoryRouter initialEntries={['/media/image']}>
    <ImageGenPreview
      generation={{
        generating: false,
        statusMsg: '',
        progress: null,
        progressPct: null,
        stage: null,
        stageLabel: '',
        result: null,
        ...generation,
      }}
      onSendToVideo={vi.fn()}
    />
  </MemoryRouter>,
);

describe('ImageGenPreview — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders RenderPracticeOffer while generating and omits it when idle', async () => {
    const { rerender } = renderPreview({ generating: true, progressPct: 25 });
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: '/media/image' });
    // PostPromptShown reports from a passive useEffect, which can flush after the link commits to the DOM.
    await waitFor(() => expect(postMock.reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]));

    rerender(
      <MemoryRouter initialEntries={['/media/image']}>
        <ImageGenPreview
          generation={{ generating: false, statusMsg: '', progress: null, progressPct: null, stage: null, stageLabel: '', result: null }}
          onSendToVideo={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it.each([
    ['POST is disabled', () => postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] })],
    ['POST is already completed today', () => postMock.getPostStats.mockResolvedValue({ completedToday: true })],
    ['offer was dismissed today', () => localStorage.setItem('portos.post.renderOfferHidden', new Date().toDateString())],
  ])('omits RenderPracticeOffer while generating when %s', async (_label, arrange) => {
    arrange();
    renderPreview({ generating: true });
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('hides RenderPracticeOffer for the day when dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 25, 10) });
    renderPreview({ generating: true });
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(localStorage.getItem('portos.post.renderOfferHidden')).toBe(new Date(2026, 11, 25, 10).toDateString());
  });
});
