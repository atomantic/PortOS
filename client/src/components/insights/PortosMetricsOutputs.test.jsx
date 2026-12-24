import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PortosMetricsOutputs from './PortosMetricsOutputs';

const window = { produced: 4, rated: 0, approvalRatePct: null, medianFeedbackHours: null };

describe('PortosMetricsOutputs', () => {
  it('shows nothing-to-measure as a dash and keeps failed and disabled sources distinct from zero', () => {
    render(<PortosMetricsOutputs outputs={{
      cosAgentRuns: { status: 'ok', last7: { produced: 4, succeeded: 0 }, last30: { produced: 9, succeeded: 7 } },
      mediaGen: { status: 'ok', last7: window, last30: { produced: 9, rated: 3, approvalRatePct: 67, medianFeedbackHours: 5.2 } },
      creativeDirector: { status: 'unavailable', reason: 'creativeDirector-read-failed' },
      persistentMind: { status: 'disabled' },
    }} />);
    const runs = screen.getByText('Agent Ops agent runs').closest('li');
    expect(within(runs).getByRole('row', { name: '30 days 9 7' })).toBeTruthy();
    expect(within(runs).queryByText('Rated')).toBeNull();
    const card = screen.getByText('Media Gen renders').closest('li');
    expect(within(card).getByRole('row', { name: '7 days 4 0 — —' })).toBeTruthy();
    expect(within(card).getByRole('row', { name: '30 days 9 3 67% 5h' })).toBeTruthy();
    expect(within(screen.getByText('Creative Director cuts').closest('li')).getByText(/could not be read/i)).toBeTruthy();
    expect(within(screen.getByText('Persistent Mind').closest('li')).getByText(/turned off/i)).toBeTruthy();
  });
});
