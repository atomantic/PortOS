import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import RenderPracticeOffer, { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';
import GenerationOutputSection from './GenerationOutputSection';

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
vi.mock('../../hooks/useMediaAnnotations', () => ({
  useAnnotationMap: () => ({ annotations: {}, updateAnnotation: vi.fn() }),
}));
vi.mock('./CodeAnimationSoundtrack', () => ({
  default: () => <div data-testid="soundtrack-stub" />,
}));
vi.mock('./CodeAnimationPreview', () => ({
  default: () => <div data-testid="preview-stub" />,
}));

const baseDraft = {
  title: 'Test animation',
  concept: 'A glowing orb pulses in rhythm.',
  moodBoardChoice: 'none',
};

const makeOutput = (overrides = {}) => ({
  handleBuild: vi.fn(),
  canBuild: true,
  building: false,
  built: null,
  promptStale: false,
  selectedProviderId: 'provider-1',
  starting: false,
  generating: false,
  handleGenerate: vi.fn(),
  handleCancel: vi.fn(),
  canceling: false,
  job: null,
  jobResource: { error: null, refetch: vi.fn() },
  pastedHtml: '',
  setPastedHtml: vi.fn(),
  handlePreviewPasted: vi.fn(),
  preview: null,
  handleFork: vi.fn(),
  ...overrides,
});

const renderSection = (outputOverrides = {}, extraSibling = null) => render(
  <MemoryRouter>
    <GenerationOutputSection
      draft={baseDraft}
      options={null}
      boards={[]}
      output={makeOutput(outputOverrides)}
    />
    {extraSibling}
  </MemoryRouter>,
);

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
  postMock.reportPostFunnelStep.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GenerationOutputSection — RenderPracticeOffer', () => {
  it('shows RenderPracticeOffer beside Cancel generation while generating and hides it when idle or settled', async () => {
    const { rerender } = renderSection({ generating: false });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();

    rerender(
      <MemoryRouter>
        <GenerationOutputSection
          draft={baseDraft}
          options={null}
          boards={[]}
          output={makeOutput({ generating: true })}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Cancel generation' })).toBeInTheDocument();
    const offerLink = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(offerLink).toHaveAttribute('target', '_blank');
    expect(offerLink).toHaveAttribute('rel', 'noopener noreferrer');
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    rerender(
      <MemoryRouter>
        <GenerationOutputSection
          draft={baseDraft}
          options={null}
          boards={[]}
          output={makeOutput({ generating: false, job: { id: 'job-1', status: 'canceled' } })}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it('hides RenderPracticeOffer when dismissed for the day, when POST is disabled, or when completed today', async () => {
    const view = renderSection({ generating: true });
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    view.unmount();

    localStorage.clear();
    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] });
    const disabledView = renderSection({ generating: true });
    await screen.findByRole('button', { name: 'Cancel generation' });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    disabledView.unmount();

    __resetInstanceFeatureCache();
    __resetRenderPracticeOfferCache();
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: true });
    renderSection({ generating: true });
    await screen.findByRole('button', { name: 'Cancel generation' });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });

  it('renders at most one RenderPracticeOffer when mounted alongside another active render offer', async () => {
    renderSection(
      { generating: true },
      <div data-testid="concurrent-offer"><RenderPracticeOffer /></div>,
    );
    await screen.findByRole('link', { name: 'One-minute drill' });
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
  });
});
