import { MemoryRouter } from '../../../lib/router/index.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetAutoFixMetrics } = vi.hoisted(() => ({ mockGetAutoFixMetrics: vi.fn() }));

vi.mock('../../../services/apiAgents.js', () => ({
  getAutoFixMetrics: (...args) => mockGetAutoFixMetrics(...args),
}));

import AutoFixMetricsWidget from './AutoFixMetricsWidget.jsx';

const METRICS = {
  total: 4,
  overall: { resolved: 3, successRate: 0.75 },
  byTier: [],
  timeToRecovery: null,
  trend: [],
};

// A tab returning to the foreground reconciles the resource.
const hideThenShowTab = () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  for (const state of ['hidden', 'visible']) {
    visibility.mockReturnValue(state);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }
  visibility.mockRestore();
};

const renderWidget = () => render(
  <MemoryRouter>
    <AutoFixMetricsWidget />
  </MemoryRouter>,
);

describe('AutoFixMetricsWidget read states (#24036)', () => {
  beforeEach(() => {
    mockGetAutoFixMetrics.mockReset();
  });

  it('shows loading rather than the empty state before the first read', () => {
    mockGetAutoFixMetrics.mockReturnValue(new Promise(() => {}));
    renderWidget();

    expect(screen.getByRole('status', { name: 'Loading auto-fix metrics' })).toBeInTheDocument();
    expect(screen.queryByText(/No auto-fix activity yet/)).not.toBeInTheDocument();
  });

  it('reports a failed first read as unavailable and recovers via Retry', async () => {
    mockGetAutoFixMetrics.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(METRICS);
    renderWidget();

    expect(await screen.findByText('Auto-fix telemetry unavailable')).toBeInTheDocument();
    expect(screen.queryByText(/No auto-fix activity yet/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('3/4 recovered')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('keeps metrics with a stale warning when a refresh fails', async () => {
    mockGetAutoFixMetrics
      .mockResolvedValueOnce(METRICS)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(METRICS);
    renderWidget();
    expect(await screen.findByText('3/4 recovered')).toBeInTheDocument();

    hideThenShowTab();
    expect(await screen.findByRole('status')).toHaveTextContent('Auto-fix telemetry is stale');
    expect(screen.getByText('3/4 recovered')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  });
});
