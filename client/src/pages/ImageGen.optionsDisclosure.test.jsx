import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  imageGenModel,
  imageGenPeer,
  loadImageGenPage,
  renderImageGenPage,
  resetImageGenMockState,
  state,
} from '../test/imageGenPageMocks.jsx';

vi.doUnmock('../components/media/FilmShotFilingChip');
await loadImageGenPage();

describe('ImageGen desktop options disclosure', () => {
  beforeEach(() => {
    localStorage.clear();
    resetImageGenMockState();
    window.matchMedia = vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  });

  it('starts collapsed on desktop with a visible summary bar and persists manual toggle across reloads', async () => {
    const first = await renderImageGenPage();

    const summary = (await screen.findByText('Options')).closest('summary');
    const details = summary.closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(summary.className).not.toContain('lg:hidden');
    expect(summary.className).toContain('min-h-[44px]');
    expect(screen.getByTestId('media-options-summary')).toHaveTextContent('1024×1024 · Default style · Local');

    fireEvent.click(summary);
    await waitFor(() => expect(details).toHaveAttribute('open'));
    expect(localStorage.getItem('portos.mediaOptionsOpen.imageGen')).toBe('true');

    first.unmount();
    await renderImageGenPage();
    expect((await screen.findByText('Options')).closest('details')).toHaveAttribute('open');
  });

  it('shows active non-default overrides (style, remote peer, shot filing) on the collapsed summary bar', async () => {
    state.peers = [imageGenPeer({ id: 'peer-studio', name: 'Studio Mac' })];
    await renderImageGenPage('/media/image?film=w1&filmDraft=d1&filmShot=S07');

    const summaryBar = await screen.findByTestId('media-options-summary');
    expect(summaryBar).toHaveTextContent('Film shot S07');

    // Selecting a universe style and remote peer surfaces both on the summary bar.
    fireEvent.click(screen.getByRole('button', { name: 'Use universe style' }));
    fireEvent.change(await screen.findByRole('combobox', { name: /generation target/i }), { target: { value: 'peer-studio' } });

    await waitFor(() => {
      expect(summaryBar).toHaveTextContent('Peer: Studio Mac');
      expect(summaryBar).toHaveTextContent('Film shot S07');
    });
  });

  it('keeps active shot filing chip above the fold while hiding inactive filing controls inside Options', async () => {
    const first = await renderImageGenPage('/media/image');
    const details = (await screen.findByText('Options')).closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(screen.queryByText(/Rendering for Film shot/)).not.toBeInTheDocument();
    first.unmount();

    await renderImageGenPage('/media/image?film=w1&filmDraft=d1&filmShot=S09');
    const chip = await screen.findByText(/Rendering for Film shot/);
    const activeDetails = screen.getByText('Options').closest('details');
    expect(activeDetails).not.toHaveAttribute('open');
    expect(activeDetails).not.toContainElement(chip);
  });

  it('auto-expands Options when an edit-only model lacks a source image without overwriting saved preference', async () => {
    state.models = [imageGenModel('example-edit', { editOnly: true })];
    localStorage.setItem('portos.mediaOptionsOpen.imageGen', 'false');

    await renderImageGenPage();

    await waitFor(() => {
      expect(screen.getByText('Options').closest('details')).toHaveAttribute('open');
    });
    expect(localStorage.getItem('portos.mediaOptionsOpen.imageGen')).toBe('false');
  });
});
