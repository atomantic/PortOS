import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MediaOptionsDisclosure from './MediaOptionsDisclosure';
import useMediaOptionsDisclosure, { mediaOptionsStorageKey } from '../../hooks/useMediaOptionsDisclosure';
import { buildMediaOptionsSummary } from '../../lib/mediaOptionsSummary';

describe('buildMediaOptionsSummary', () => {
  it('returns empty list when no non-default overrides are active', () => {
    expect(buildMediaOptionsSummary()).toEqual([]);
  });

  it('formats concise plain-text labels for all active overrides', () => {
    expect(buildMediaOptionsSummary({
      model: 'FLUX.2',
      resolution: '1344×768',
      universeStyle: 'Neon Noir',
      stylePreset: 'Cinematic',
      loraCount: 2,
      remotePeer: 'Studio Mac',
      filmShot: { workId: 'w1', draftId: 'd1', shotId: 'S04' },
    })).toEqual([
      'FLUX.2',
      '1344×768',
      'Neon Noir',
      'Cinematic',
      '2 LoRAs',
      'Peer: Studio Mac',
      'Film shot S04',
    ]);
  });

  it('uses singular LoRA label and formats music video shot or project filing', () => {
    expect(buildMediaOptionsSummary({
      loraCount: 1,
      musicVideoShot: { projectId: 'mv1', sceneId: 'SC2' },
    })).toEqual(['1 LoRA', 'MV shot SC2']);

    expect(buildMediaOptionsSummary({
      musicVideoShot: { projectId: 'mv1', sceneId: null },
    })).toEqual(['Music video']);
  });
});

describe('useMediaOptionsDisclosure', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults closed and persists manual toggles independently per surface', () => {
    const image = renderHook(() => useMediaOptionsDisclosure('imageGen'));
    const video = renderHook(() => useMediaOptionsDisclosure('videoGen'));

    expect(image.result.current.open).toBe(false);
    expect(video.result.current.open).toBe(false);

    act(() => image.result.current.toggleOpen(true));
    expect(image.result.current.open).toBe(true);
    expect(localStorage.getItem(mediaOptionsStorageKey('imageGen'))).toBe('true');
    expect(localStorage.getItem(mediaOptionsStorageKey('videoGen'))).toBeNull();

    const reloadedImage = renderHook(() => useMediaOptionsDisclosure('imageGen'));
    const reloadedVideo = renderHook(() => useMediaOptionsDisclosure('videoGen'));
    expect(reloadedImage.result.current.open).toBe(true);
    expect(reloadedVideo.result.current.open).toBe(false);
  });

  it('auto-expands via expandOptions without overwriting saved collapsed preference', () => {
    localStorage.setItem(mediaOptionsStorageKey('imageGen'), 'false');
    const { result } = renderHook(() => useMediaOptionsDisclosure('imageGen'));
    expect(result.current.open).toBe(false);

    act(() => result.current.expandOptions());
    expect(result.current.open).toBe(true);
    expect(localStorage.getItem(mediaOptionsStorageKey('imageGen'))).toBe('false');
  });
});

describe('MediaOptionsDisclosure', () => {
  it('renders native details/summary with min 44px height and no lg:hidden', () => {
    const onToggle = vi.fn();
    render(
      <MediaOptionsDisclosure
        open={false}
        onToggle={onToggle}
        defaultSummary="1024×1024 · Default style · Local"
      >
        <div>Advanced panel</div>
      </MediaOptionsDisclosure>,
    );

    const summary = screen.getByText('Options').closest('summary');
    const details = summary.closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(summary.className).toContain('min-h-[44px]');
    expect(summary.className).not.toContain('lg:hidden');
    expect(screen.getByTestId('media-options-summary')).toHaveTextContent('1024×1024 · Default style · Local');

    fireEvent.click(summary);
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('displays active override labels instead of default summary when overrides exist', () => {
    render(
      <MediaOptionsDisclosure
        open={false}
        onToggle={vi.fn()}
        summaryItems={['Cinematic', '1344×768', '1 LoRA', 'Peer: Studio Mac']}
        defaultSummary="1024×1024 · Default style · Local"
      >
        <div>Advanced panel</div>
      </MediaOptionsDisclosure>,
    );

    expect(screen.getByTestId('media-options-summary')).toHaveTextContent(
      'Cinematic · 1344×768 · 1 LoRA · Peer: Studio Mac',
    );
  });
});
