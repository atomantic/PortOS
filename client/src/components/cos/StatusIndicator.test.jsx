import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import StatusIndicator from './StatusIndicator';

describe('StatusIndicator', () => {
  it('renders the Stopped pill with high-contrast semantic tokens', () => {
    render(<StatusIndicator running={false} paused={false} />);
    const pill = screen.getByText('Stopped');
    expect(pill.className).toContain('bg-port-card');
    expect(pill.className).toContain('text-port-text');
    expect(pill.className).toContain('border');
    expect(pill.className).not.toContain('bg-gray-700');
    expect(pill.className).not.toContain('text-gray-400');

    const dot = pill.querySelector('span');
    expect(dot?.className).toContain('bg-port-text-muted');
    expect(dot?.className).not.toContain('bg-gray-500');
  });

  it('renders Running and Paused labels with their semantic status tones', () => {
    const { rerender } = render(<StatusIndicator running paused={false} />);
    expect(screen.getByText('Running').className).toContain('text-port-success');

    rerender(<StatusIndicator running paused />);
    expect(screen.getByText('Paused').className).toContain('text-port-warning');
  });
});
