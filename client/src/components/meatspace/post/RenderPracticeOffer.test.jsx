import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../../hooks/useInstanceFeatures.js';

const mock = vi.hoisted(() => ({ getInstanceFeatures: vi.fn(), getPostStats: vi.fn(), reportPostFunnelStep: vi.fn() }));
vi.mock('../../../services/apiMeatspace.js', () => ({ getPostStats: mock.getPostStats }));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getInstanceFeatures: mock.getInstanceFeatures }));
vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: mock.reportPostFunnelStep }));

import RenderPracticeOffer from './RenderPracticeOffer';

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

  it('links to one drill that comes back to this page, and counts as shown', async () => {
    await show();
    const url = new URL(link().getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: PAGE });
    expect(mock.reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]);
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

  it('stays hidden for the day once hidden, on every shot and after a reload', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 4, 6, 9) });
    const { unmount } = await show();
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(link()).toBeNull();
    unmount();

    vi.setSystemTime(new Date(2026, 4, 6, 23, 59));
    const later = await show();
    expect(link()).toBeNull();
    later.unmount();

    vi.setSystemTime(new Date(2026, 4, 7, 9));
    await show();
    expect(link()).toBeInTheDocument();
  });
});
