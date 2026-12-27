import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';

const mock = vi.hoisted(() => ({ getInstanceFeatures: vi.fn(), getPostStats: vi.fn(), reportPostFunnelStep: vi.fn() }));
vi.mock('../../../services/apiMeatspace.js', () => ({ getPostStats: mock.getPostStats }));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getInstanceFeatures: mock.getInstanceFeatures }));
vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: mock.reportPostFunnelStep }));

import RenderPracticeOffer, { __resetRenderPracticeOfferCache } from './RenderPracticeOffer';

const PAGE = '/music-video/example/shots?shot=3';
const show = async () => {
  const view = render(<MemoryRouter initialEntries={[PAGE]}><RenderPracticeOffer /></MemoryRouter>);
  await act(async () => {});
  return view;
};
const link = () => screen.queryByRole('link', { name: 'One-minute drill' });

describe('RenderPracticeOffer', () => {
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
    mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mock.getPostStats.mockResolvedValue({ completedToday: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('opens one drill in a new tab with returnTo and counts as shown', async () => {
    await show();
    const offerLink = link();
    const url = new URL(offerLink.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: PAGE });
    expect(offerLink).toHaveAttribute('target', '_blank');
    expect(offerLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(mock.reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]);
  });

  it('caches daily POST completion status across repeated mounts without extra getPostStats requests', async () => {
    const first = await show();
    expect(link()).toBeInTheDocument();
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);
    first.unmount();

    // Second mount renders synchronously from cache without waiting on another stats call.
    render(<MemoryRouter initialEntries={[PAGE]}><RenderPracticeOffer /></MemoryRouter>);
    expect(link()).toBeInTheDocument();
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['POST is off', () => mock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] })],
    ['the feature list cannot be read', () => mock.getInstanceFeatures.mockRejectedValue(new Error('offline'))],
    ['POST is done today', () => mock.getPostStats.mockResolvedValue({ completedToday: true })],
    ['the POST read fails', () => mock.getPostStats.mockRejectedValue(new Error('offline'))],
  ])('shows nothing when %s', async (_why, arrange) => {
    arrange();
    const { container } = await show();
    expect(container).toBeEmptyDOMElement();
    expect(mock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('hides all mounted offers immediately and stays hidden until the next local day', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 4, 6, 9) });
    const view = render(
      <MemoryRouter initialEntries={[PAGE]}>
        <RenderPracticeOffer />
        <RenderPracticeOffer />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(2);
    expect(mock.getPostStats).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getAllByRole('button', { name: 'Hide the one-minute drill for today' })[0]);
    expect(screen.queryAllByRole('link', { name: 'One-minute drill' })).toHaveLength(0);
    view.unmount();

    vi.setSystemTime(new Date(2026, 4, 6, 23, 59));
    const later = await show();
    expect(link()).toBeNull();
    later.unmount();

    vi.setSystemTime(new Date(2026, 4, 7, 9));
    await show();
    expect(link()).toBeInTheDocument();
  });
});
