import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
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

import RenderStatusCard from './RenderStatusCard';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetInstanceFeatureCache();
  postMock.getInstanceFeatures.mockImplementation(() => new Promise(() => {}));
  postMock.getPostStats.mockResolvedValue({ completedToday: false });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RenderStatusCard', () => {
  it('names the step a silent render is on instead of showing a bare percentage', () => {
    render(<RenderStatusCard generating progressPct={0} statusMsg="Loading the FastVideo pipeline · 2m45s elapsed" />);

    expect(screen.getByText('Loading the FastVideo pipeline · 2m45s elapsed')).toBeInTheDocument();
    expect(screen.getByTestId('render-step-load')).toHaveAttribute('data-state', 'active');
    expect(screen.getByTestId('render-step-render')).toHaveAttribute('data-state', 'pending');
  });

  it('advances the step list from the runner phase', () => {
    render(<RenderStatusCard generating phase="sampling" progressPct={40} />);

    expect(screen.getByTestId('render-step-load')).toHaveAttribute('data-state', 'done');
    expect(screen.getByTestId('render-step-render')).toHaveAttribute('data-state', 'active');
    expect(screen.getByRole('progressbar', { name: 'Render progress' }))
      .toHaveAttribute('aria-valuenow', '40');
  });

  it('shows elapsed wall clock so a silent phase reads as work, not a hang', () => {
    render(<RenderStatusCard generating startedAt={Date.now() - 165_000} />);
    expect(screen.getByText('2m 45s')).toBeInTheDocument();
  });

  // The display going dark unannounced is what made users wake it — and waking
  // it is what risks the GPU-watchdog panic the sleep is there to prevent.
  it('explains the dark screen while an MLX render is running', () => {
    render(<RenderStatusCard generating phase="sampling" sleepsDisplay />);
    expect(screen.getByText(/put to sleep on purpose/i)).toBeInTheDocument();
  });

  it('does not claim the display is asleep while the job is still queued', () => {
    render(<RenderStatusCard generating phase="queued" sleepsDisplay />);
    expect(screen.queryByText(/put to sleep on purpose/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('render-step-queued')).toHaveAttribute('data-state', 'active');
  });

  // reactor.inc / Grok / fal.ai render on the provider's hardware, so the local
  // ladder's weight-download and model-load steps describe work that never
  // happens here — and with no local STAGE: markers to advance it, the card sat
  // on "Loading model" for the whole render and then jumped straight to done.
  it('shows the provider round trip, not the local weight/model steps, for a cloud render', () => {
    render(<RenderStatusCard generating remote statusMsg="Reactor session rendering…" phase="render" />);

    expect(screen.queryByTestId('render-step-download')).not.toBeInTheDocument();
    expect(screen.queryByTestId('render-step-load')).not.toBeInTheDocument();
    expect(screen.getByTestId('render-step-submit')).toHaveAttribute('data-state', 'done');
    expect(screen.getByTestId('render-step-render')).toHaveAttribute('data-state', 'active');
    expect(screen.getByTestId('render-step-fetch')).toHaveAttribute('data-state', 'pending');
  });

  it('shows the error instead of the step list when a render fails', () => {
    render(<RenderStatusCard generating={false} error="Runner exited with code 1" />);
    expect(screen.getByText('Runner exited with code 1')).toBeInTheDocument();
    expect(screen.queryByTestId('render-step-render')).not.toBeInTheDocument();
  });

  it('rests quietly when nothing is rendering', () => {
    render(<RenderStatusCard />);
    expect(screen.getByText('No render in progress.')).toBeInTheDocument();
  });
});

describe('RenderStatusCard — RenderPracticeOffer', () => {
  beforeEach(() => {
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

  it('shows RenderPracticeOffer while generating and hides it when idle', async () => {
    const { rerender } = render(
      <MemoryRouter initialEntries={['/media/video']}>
        <RenderStatusCard generating phase="sampling" progressPct={30} />
      </MemoryRouter>,
    );
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: '/media/video' });
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    rerender(
      <MemoryRouter initialEntries={['/media/video']}>
        <RenderStatusCard generating={false} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it('hides RenderPracticeOffer for the day when dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 23, 10) });
    const { unmount } = render(
      <MemoryRouter initialEntries={['/media/video']}>
        <RenderStatusCard generating phase="sampling" />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(localStorage.getItem('portos.post.renderOfferHidden')).toBe(new Date(2026, 11, 23, 10).toDateString());
    unmount();

    render(
      <MemoryRouter initialEntries={['/media/video']}>
        <RenderStatusCard generating phase="sampling" />
      </MemoryRouter>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
