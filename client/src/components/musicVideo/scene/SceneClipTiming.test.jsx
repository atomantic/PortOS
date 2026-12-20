import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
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
});
