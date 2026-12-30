import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
const addXObservation = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiX', () => ({ addXObservation }));
import XAgeGrowthPanel from './XAgeGrowthPanel';
const posts = [{ remoteId: '123', remoteCreatedAt: '2026-01-01T00:00:00Z', body: 'Example post', sourceUrl: 'https://x.com/example/status/123' }];
const sample = { id: 'obs', remoteId: '123', source: 'manual', ageHours: 1.1, observedAt: '2026-01-01T01:06:00Z', impressions: 100, bookmarks: 3, replies: 0, reposts: null };
const cohort = { source: 'manual', targetHours: 1, toleranceHours: 0.5, sampleCount: 1, impressionsCount: 1, medianImpressions: 100, rates: { bookmarks: { median: 3, count: 1 }, replies: { median: 0, count: 1 }, reposts: { median: null, count: 0 } }, samples: [sample] };

describe('X age growth panel', () => {
  it('shows sample age, provenance, known zero and missing ratios without conflating with unique reach', async () => {
    const user = userEvent.setup();
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [cohort], recent: [], postLimit: 100 }} onSaved={vi.fn()} />);
    expect(screen.getByText('1h ± 0.5h · Manual analytics')).toBeInTheDocument();
    expect(screen.getByText('Replies / impressions: 0% (n=1)')).toBeInTheDocument();
    expect(screen.getByText('Reposts / impressions: — (n=0)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View samples' }));
    expect(screen.getByText('66 min after posting')).toBeInTheDocument();
    expect(screen.getByText('Saves (bookmarks): 3')).toBeInTheDocument();
    expect(screen.getByText('Reposts: —')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open post' })).toHaveAttribute('href', posts[0].sourceUrl);
  });

  it('records a manual snapshot only when time and counts were provided, sending blanks as null and zero as zero', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    addXObservation.mockResolvedValue(sample);
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [], recent: [], postLimit: 100 }} onSaved={onSaved} />);
    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    const form = screen.getByRole('button', { name: 'Record observation' }).closest('form');
    await user.selectOptions(within(form).getByLabelText('Original post'), '123');
    expect(within(form).getByRole('button', { name: 'Record observation' })).toBeDisabled();
    // Use an unambiguous local date comfortably after the fixture publication.
    fireEvent.change(within(form).getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    await user.type(within(form).getByLabelText('Impressions'), '0');
    await user.type(within(form).getByLabelText('Saves (bookmarks)'), '2');
    await user.click(within(form).getByRole('button', { name: 'Record observation' }));
    await waitFor(() => expect(addXObservation).toHaveBeenCalledWith('a', { remoteId: '123', observedAt: new Date('2026-01-02T12:00:00').toISOString(), impressions: 0, bookmarks: 2, replies: null, reposts: null }, { silent: true }));
    expect(await screen.findByRole('status')).toHaveTextContent('Observation saved');
    expect(onSaved).toHaveBeenCalledOnce();
  });
});
