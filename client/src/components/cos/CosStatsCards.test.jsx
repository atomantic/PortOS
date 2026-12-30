import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import CosStatsCards, { CosDaemonControls } from './CosStatsCards';

// Sub-labels on tinted Queue/Agent controls must use text-port-text to clear WCAG AA 4.5:1 across all themes.
describe('CosDaemonControls labels and grouping', () => {
  it.each([
    { running: false, paused: false },
    { running: true, paused: false },
    { running: true, paused: true },
  ])('disables all displayed controls during another daemon action (%o)', (status) => {
    render(<CosDaemonControls cos={{ status, pendingAction: 'evaluate' }} />);
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled();
    }
  });

  it('uses text-port-text on running Queue and Agent sub-labels', () => {
    const cos = { status: { running: true, paused: false }, activeAgentCount: 0, pendingTaskCount: 0 };
    render(
      <MemoryRouter>
        <CosDaemonControls cos={cos} />
      </MemoryRouter>
    );
    const controls = within(screen.getByRole('group', { name: 'Chief of Staff controls' }));
    expect(controls.getAllByRole('button')).toHaveLength(2);
    for (const name of ['Queue', 'Agent']) {
      const label = controls.getByText(name);
      expect(label.className).toContain('text-port-text');
      expect(label.className).not.toContain('text-port-text-muted');
      expect(label.className).not.toContain('text-gray-600');
    }
  });

  it('uses text-port-text on the stopped Agent sub-label', () => {
    const cos = { status: { running: false, paused: false }, activeAgentCount: 0, pendingTaskCount: 0 };
    render(
      <MemoryRouter>
        <CosDaemonControls cos={cos} />
      </MemoryRouter>
    );
    const controls = within(screen.getByRole('group', { name: 'Chief of Staff controls' }));
    expect(controls.getAllByRole('button')).toEqual([controls.getByRole('button', { name: 'Start Chief of Staff agent' })]);
    const label = controls.getByText('Agent');
    expect(label.className).toContain('text-port-text');
    expect(label.className).not.toContain('text-port-success/80');
  });

  it('renders 44x44 icon buttons in compact mode and disables them when pendingAction is set', () => {
    const { rerender } = render(
      <CosDaemonControls cos={{ status: { running: false, paused: false }, pendingAction: null }} compact />
    );
    const start = screen.getByRole('button', { name: 'Start Chief of Staff agent' });
    expect(start).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    expect(start).not.toBeDisabled();

    rerender(
      <CosDaemonControls cos={{ status: { running: true, paused: false }, pendingAction: 'pause' }} compact />
    );
    const pause = screen.getByRole('button', { name: 'Pause Chief of Staff scheduling' });
    const stop = screen.getByRole('button', { name: 'Stop Chief of Staff agent' });
    expect(pause).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    expect(stop).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    expect(pause).toBeDisabled();
    expect(stop).toBeDisabled();
  });
});

describe('CosStatsCards', () => {
  it.each([[true, 12345, '12,345'], [false, undefined, '0']])('formats Done when running is %s', (running, tasksCompleted, formatted) => {
    const cos = { status: { running, stats: { tasksCompleted } }, activeAgentCount: 0, pendingTaskCount: 0 };
    render(<MemoryRouter><CosStatsCards cos={cos} variant="sidebar" /></MemoryRouter>);

    expect(screen.getByRole('group', { name: `Done: ${formatted}` })).toHaveTextContent(formatted);
    expect(screen.queryByRole('group', { name: 'Chief of Staff controls' })).not.toBeInTheDocument();
  });
});
