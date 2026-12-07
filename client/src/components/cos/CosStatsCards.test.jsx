import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import CosStatsCards from './CosStatsCards';

// Sub-labels on tinted Queue/Agent controls must use text-port-text to clear WCAG AA 4.5:1 across all themes.
describe('CosStatsCards sidebar control labels', () => {
  it('uses text-port-text on running Queue and Agent sub-labels', () => {
    const cos = { status: { running: true, paused: false }, activeAgentCount: 0, pendingTaskCount: 0 };
    render(
      <MemoryRouter>
        <CosStatsCards cos={cos} variant="sidebar" />
      </MemoryRouter>
    );
    for (const name of ['Queue', 'Agent']) {
      const label = screen.getByText(name);
      expect(label.className).toContain('text-port-text');
      expect(label.className).not.toContain('text-port-text-muted');
      expect(label.className).not.toContain('text-gray-600');
    }
  });

  it('uses text-port-text on the stopped Agent sub-label', () => {
    const cos = { status: { running: false, paused: false }, activeAgentCount: 0, pendingTaskCount: 0 };
    render(
      <MemoryRouter>
        <CosStatsCards cos={cos} variant="sidebar" />
      </MemoryRouter>
    );
    const label = screen.getByText('Agent');
    expect(label.className).toContain('text-port-text');
    expect(label.className).not.toContain('text-port-success/80');
  });
});
