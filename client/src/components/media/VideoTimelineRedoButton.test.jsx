import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import VideoTimelineRedoButton from './VideoTimelineRedoButton.jsx';

describe('VideoTimelineRedoButton', () => {
  it('names the next redo, and stays focusable when there is none', () => {
    const redo = vi.fn();
    const { rerender } = render(<VideoTimelineRedoButton history={{ redoCount: 1, redoLabel: 'split of clip', redo }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Redo split of clip' }));
    expect(redo).toHaveBeenCalledOnce();
    rerender(<VideoTimelineRedoButton history={{ redoCount: 0, redo }} />);
    const button = screen.getByRole('button', { name: 'Redo' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toBeEnabled();
  });
});
