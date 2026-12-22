import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SceneClipTiming from './SceneClipTiming.jsx';

describe('SceneClipTiming', () => {
  it('offers Mirror on a shot the render flips, and hides it where the film never reads the flip', () => {
    const scene = { sceneId: 's1', videoHistoryId: 'clip-a', mirror: true };
    const { unmount } = render(<SceneClipTiming fieldId={(name) => `f-${name}`} scene={scene} onChange={vi.fn()} />);
    expect(screen.getByLabelText(/Mirror/)).toBeChecked();
    unmount();
    render(<SceneClipTiming fieldId={(name) => `f-${name}`} scene={scene} mirrorAvailable={false} onChange={vi.fn()} />);
    expect(screen.queryByLabelText(/Mirror/)).toBeNull();
    expect(screen.getByLabelText(/Reverse/)).toBeInTheDocument();
  });

  it('sets the Offset from the clip player playhead', () => {
    const onChange = vi.fn();
    const scene = { sceneId: 's1', videoHistoryId: 'clip-a', offsetFrames: 4 };
    render(<SceneClipTiming fieldId={(name) => `f-${name}`} scene={scene} playheadOffset={() => 37} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /At playhead/ }));
    expect(onChange).toHaveBeenCalledWith({ offsetFrames: 37 });
  });

  it('offers no playhead button without a clip player', () => {
    render(<SceneClipTiming fieldId={(name) => `f-${name}`} scene={{ sceneId: 's1', videoHistoryId: 'clip-a' }} onChange={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /At playhead/ })).toBeNull();
  });

  it('renders the shared visual cut-window scrubber when clip and shot lengths are known', () => {
    const onChange = vi.fn();
    render(
      <SceneClipTiming
        fieldId={(name) => `f-${name}`}
        scene={{ sceneId: 's1', videoHistoryId: 'clip-a', offsetFrames: 24 }}
        clipSec={8}
        shotSec={4}
        onChange={onChange}
      />,
    );
    expect(screen.getByTestId('clip-window-scrubber')).toBeInTheDocument();
    expect(screen.getByText('Source 8s (192 fr)')).toBeInTheDocument();
    expect(screen.getByText('Cut 1s → 5s')).toBeInTheDocument();
  });
});
