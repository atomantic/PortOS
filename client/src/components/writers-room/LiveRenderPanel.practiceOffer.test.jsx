import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';

const handlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, fn) => { handlers.set(event, fn); },
    off: (event, fn) => { if (handlers.get(event) === fn) handlers.delete(event); },
    emit: () => {},
  },
}));

const mocks = vi.hoisted(() => ({
  generateImage: vi.fn(),
  reserveWritersRoomRenderPreview: vi.fn(),
  attachWritersRoomSceneImage: vi.fn(),
  getWritersRoomAnalysis: vi.fn(),
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('../../services/apiImageVideo', () => ({
  generateImage: (...args) => mocks.generateImage(...args),
}));
vi.mock('../../services/apiWritersRoom', () => ({
  reserveWritersRoomRenderPreview: (...args) => mocks.reserveWritersRoomRenderPreview(...args),
  attachWritersRoomSceneImage: (...args) => mocks.attachWritersRoomSceneImage(...args),
  getWritersRoomAnalysis: (...args) => mocks.getWritersRoomAnalysis(...args),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => mocks.getInstanceFeatures(...args),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => mocks.getPostStats(...args),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => mocks.reportPostFunnelStep(...args),
}));
vi.mock('../ui/Toast');

import LiveRenderPanel from './LiveRenderPanel.jsx';

const BODY = '## Kitchen\nShe pours coffee.';
const RENDER_CONTEXT = {
  analysisId: 'a1',
  scenes: [{ id: 's1', heading: 'Kitchen', visualPrompt: 'a kitchen at dawn' }],
};

describe('LiveRenderPanel — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    mocks.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mocks.getPostStats.mockResolvedValue({ completedToday: false });
    mocks.reserveWritersRoomRenderPreview.mockResolvedValue({ renderUsage: { count: 1 } });
    mocks.generateImage.mockResolvedValue({ jobId: 'job-wr-1', status: 'queued' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows RenderPracticeOffer while reserving and rendering, and hides it when idle or finished', async () => {
    let resolveReserve;
    mocks.reserveWritersRoomRenderPreview.mockImplementationOnce(
      () => new Promise((resolve) => { resolveReserve = resolve; }),
    );

    render(
      <MemoryRouter initialEntries={['/writers-room/w1']}>
        <LiveRenderPanel
          workId="w1"
          liveMode={{ enabled: true, dailyRenderBudget: 5 }}
          getCursorOffset={() => 3}
          body={BODY}
          renderContext={RENDER_CONTEXT}
          registerQueue={() => {}}
          onSceneImageAttached={() => {}}
          workTitle="Example Work"
        />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(mocks.reportPostFunnelStep).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Render scene/ }));
    const offerWhileReserving = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(offerWhileReserving).toHaveAttribute('target', '_blank');
    expect(mocks.reportPostFunnelStep).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveReserve({ renderUsage: { count: 1 } });
    });
    expect(screen.getByRole('link', { name: 'One-minute drill' })).toBeInTheDocument();

    act(() => {
      handlers.get('image-gen:completed')?.({ generationId: 'job-wr-1' });
    });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
