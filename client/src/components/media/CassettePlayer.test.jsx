import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import CassettePlayer from './CassettePlayer';

describe('CassettePlayer', () => {
  it('shows the label, the time against the length and the details, and plays from the main button', () => {
    const onPlay = vi.fn();
    render(<CassettePlayer title="Example Film" subtitle="example-model" playing={false} elapsed={0} duration={150} details={[{ label: 'LEN', value: '150s' }]} onPlay={onPlay} onStop={vi.fn()} />);
    expect(screen.getByRole('region', { name: 'Cassette player: Example Film' })).toBeInTheDocument();
    expect(screen.getByLabelText('0:00 of 2:30')).toBeInTheDocument();
    expect(screen.getByText('150s')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it('pauses while playing when the source can pause, restarts from the tape, and stops when it can only restart', () => {
    const onPause = vi.fn();
    const onStop = vi.fn();
    const onRestart = vi.fn();
    const { rerender } = render(<CassettePlayer title="Song" playing elapsed={65} duration={130} onPlay={vi.fn()} onPause={onPause} onStop={onStop} onRestart={onRestart} />);
    expect(screen.getByLabelText('1:05 of 2:10')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Played' })).toHaveAttribute('aria-valuenow', '50');
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(onRestart).toHaveBeenCalledTimes(1);

    rerender(<CassettePlayer title="Film" playing elapsed={3} onPlay={vi.fn()} onStop={onStop} />);
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('0:03 of –:––')).toBeInTheDocument();
  });
});
