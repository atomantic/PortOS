import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import SceneRenderProgress from './SceneRenderProgress.jsx';

describe('SceneRenderProgress — Run next', () => {
  it('offers Run next on a queued clip and not once it is running', async () => {
    const onRunNext = vi.fn();
    const { rerender } = render(<SceneRenderProgress kind="Video" generating progress={null} onRunNext={onRunNext} />);
    await userEvent.click(screen.getByRole('button', { name: 'Run video render next' }));
    expect(onRunNext).toHaveBeenCalledTimes(1);

    rerender(<SceneRenderProgress kind="Video" generating progress={{ progress: 0.4 }} onRunNext={onRunNext} />);
    expect(screen.queryByRole('button', { name: /next/i })).not.toBeInTheDocument();
  });
});
