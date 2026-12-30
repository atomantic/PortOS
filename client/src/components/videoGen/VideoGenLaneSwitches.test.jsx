import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VideoGenBackendSwitch, VideoGenModeSwitch } from './VideoGenLaneSwitches.jsx';

describe('VideoGenBackendSwitch', () => {
  it('keeps whole labels on a scrollable row and keeps each provider selectable', () => {
    const onBackendChange = vi.fn();
    const laneEnabled = {
      grok: true,
      fal: true,
      reactor: true,
      runway: true,
      gemini: true,
      higgsfield: true,
      google: true,
    };
    render(<VideoGenBackendSwitch laneEnabled={laneEnabled} backend="local" onBackendChange={onBackendChange} />);

    const strip = screen.getByRole('group', { name: 'Video generation backend' });
    expect(strip).toHaveClass('overflow-x-auto');
    const buttons = within(strip).getAllByRole('button');
    expect(buttons).toHaveLength(8);
    for (const button of buttons) {
      expect(button.classList.contains('whitespace-nowrap')).toBe(true);
      expect(button).toHaveClass('max-sm:min-h-11', 'pointer-coarse:min-h-11');
    }
    expect(within(strip).getByRole('button', { name: /Gemini Omni/ })).toBeTruthy();
    expect(within(strip).getByRole('button', { name: 'Local', pressed: true })).toBeTruthy();
    fireEvent.click(within(strip).getByRole('button', { name: 'Google', pressed: false }));
    expect(onBackendChange).toHaveBeenCalledWith('google');
  });
});

describe('VideoGenModeSwitch', () => {
  const labels = (ltx2Available) => {
    const { unmount } = render(<VideoGenModeSwitch mode="text" ltx2Available={ltx2Available} onSelectMode={vi.fn()} />);
    const names = screen.getAllByRole('button').map((button) => button.textContent);
    unmount();
    return names;
  };

  it('drops the LTX-2.3 remix modes only when the server reports no ltx2 model', () => {
    // Unknown (loading, failed or older server) keeps every mode.
    expect(labels(undefined)).toEqual(labels(true));
    const all = labels(true);
    const reduced = labels(false);
    expect(all).toContain('Control');
    expect(reduced).not.toContain('Control');
    expect(reduced).not.toContain('Colorize');
    expect(reduced).toContain('LTX 2.5 References');
    expect(reduced).toContain('Audio');
  });
});
