import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));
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

import ActiveAgentsBanner from './ActiveAgentsBanner.jsx';

describe('ActiveAgentsBanner — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders RenderPracticeOffer when one or more agents are running and hides it when idle', async () => {
    const view = render(
      <MemoryRouter initialEntries={['/creative-director/proj-1']}>
        <ActiveAgentsBanner agents={[]} />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();

    view.rerender(
      <MemoryRouter initialEntries={['/creative-director/proj-1']}>
        <ActiveAgentsBanner agents={[{ id: 'agent-1234567890', taskId: 'cd-proj-1-treatment-1' }]} />
      </MemoryRouter>,
    );
    const offerLink = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(offerLink.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      start: 'one',
      from: 'render',
    });
    expect(url.searchParams.has('returnTo')).toBe(false);
    expect(offerLink).toHaveAttribute('target', '_blank');
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    view.rerender(
      <MemoryRouter initialEntries={['/creative-director/proj-1']}>
        <ActiveAgentsBanner agents={[]} />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it('hides the offer for today when dismissed', async () => {
    render(
      <MemoryRouter initialEntries={['/creative-director/proj-1']}>
        <ActiveAgentsBanner agents={[{ id: 'agent-1', taskId: 'cd-proj-1-evaluate-1' }]} />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
