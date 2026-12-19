import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import ActivityLog from './ActivityLog';

describe('ActivityLog', () => {
  it('announces each step status in text rather than only by icon and color', () => {
    render(<ActivityLog steps={[
      { step: 'git-pull', status: 'done' },
      { step: 'pm2-restart', status: 'error', message: 'boom' },
    ]} />);

    expect(screen.getByText('Done:')).toBeInTheDocument();
    expect(screen.getByText('Failed:')).toBeInTheDocument();
  });

  it('reports a step error as an alert', () => {
    render(<ActivityLog steps={[]} error="Update failed" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Update failed');
  });

  it('announces operation completion as a status update', () => {
    render(<ActivityLog steps={[{ step: 'git-pull', status: 'done' }]} completed />);
    expect(screen.getByRole('status')).toHaveTextContent('Operation complete');
  });
});
