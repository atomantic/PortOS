import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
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

  it('connects invalid observation fields and save failures to their explanatory messages', async () => {
    const user = userEvent.setup();
    addXObservation.mockRejectedValueOnce(new Error('Observation already recorded'));
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [], recent: [], postLimit: 100 }} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    const time = screen.getByLabelText('Observed at (local time)');
    fireEvent.change(time, { target: { value: '2025-12-30T12:00:00' } });
    expect(time).toHaveAttribute('aria-invalid', 'true');
    expect(time).toHaveAccessibleDescription('Choose a time after publication and not in the future.');
    fireEvent.change(time, { target: { value: '2026-01-02T12:00:00' } });
    const impressions = screen.getByLabelText('Impressions');
    fireEvent.change(impressions, { target: { value: '-1' } });
    expect(impressions).toHaveAttribute('aria-invalid', 'true');
    expect(impressions).toHaveAccessibleDescription('Enter a whole count from 0 to 2,147,483,647.');
    expect(screen.getByRole('button', { name: 'Record observation' })).toBeDisabled();
    fireEvent.change(impressions, { target: { value: '1' } });
    await user.click(screen.getByRole('button', { name: 'Record observation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Observation already recorded');
    expect(screen.getByRole('button', { name: 'Record observation' }).closest('form')).toHaveAccessibleDescription('Observation already recorded');
    fireEvent.change(impressions, { target: { value: '2' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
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

  it('flags a future timestamp before selecting a post with accessible error details', async () => {
    const user = userEvent.setup();
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [], recent: [], postLimit: 100 }} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    const time = screen.getByLabelText('Observed at (local time)');
    fireEvent.change(time, { target: { value: '2099-01-01T12:00:00' } });
    expect(time).toHaveAttribute('aria-invalid', 'true');
    expect(time).toHaveAccessibleDescription('Choose a valid time not in the future.');
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a valid time not in the future.');
  });

  it('explains why Record observation is disabled and updates the hint as requirements are met', async () => {
    const user = userEvent.setup();
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [], recent: [], postLimit: 100 }} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    const submit = screen.getByRole('button', { name: 'Record observation' });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAccessibleDescription('To record an observation, select an original post, enter an observation time, and enter at least one metric count.');

    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    expect(submit).toHaveAccessibleDescription('To record an observation, enter an observation time and enter at least one metric count.');

    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    expect(submit).toHaveAccessibleDescription('To record an observation, enter at least one metric count.');

    await user.type(screen.getByLabelText('Impressions'), '15');
    expect(submit).toBeEnabled();
    expect(screen.queryByText(/To record an observation/)).not.toBeInTheDocument();
  });

  it('shows a refresh warning with a working Retry refresh button when post-save reload fails', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'Growth endpoint timed out' })
      .mockResolvedValueOnce({ ok: true });
    addXObservation.mockResolvedValueOnce(sample);
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [cohort], recent: [sample], postLimit: 100 }} onSaved={onSaved} />);

    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    await user.type(screen.getByLabelText('Impressions'), '100');
    await user.click(screen.getByRole('button', { name: 'Record observation' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Observation saved for .+, but growth metrics failed to refresh \(Growth endpoint timed out\)/);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry refresh' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Observation saved');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onSaved).toHaveBeenCalledTimes(2);
  });

  it('renders one compact empty state instead of six zero-count cohort cards when no observations exist', async () => {
    const user = userEvent.setup();
    const zeroCohorts = ['manual', 'browser'].flatMap(source => [1, 24, 48].map(targetHours => ({
      source,
      targetHours,
      toleranceHours: targetHours === 1 ? 0.5 : 4,
      sampleCount: 0,
      impressionsCount: 0,
      medianImpressions: null,
      rates: { bookmarks: { median: null, count: 0 }, replies: { median: null, count: 0 }, reposts: { median: null, count: 0 } },
      samples: [],
    })));
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: zeroCohorts, recent: [], postLimit: 100 }} onSaved={vi.fn()} />);

    expect(screen.getByText('No age-matched observations yet')).toBeInTheDocument();
    expect(screen.getByText(/1h, 24h, and 48h windows/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View samples' })).not.toBeInTheDocument();
    expect(screen.queryByText(/1h ± 0.5h/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Record first observation' }));
    expect(screen.getByLabelText('Original post')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record first observation' })).not.toBeInTheDocument();
  });

  it('ignores a late retry from an earlier observation after a newer observation refresh fails', async () => {
    const user = userEvent.setup();
    let resolveRetryA;
    const onSaved = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'Refresh A failed' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetryA = resolve; }))
      .mockResolvedValueOnce({ ok: false, error: 'Refresh B failed' });
    addXObservation
      .mockResolvedValueOnce({ ...sample, id: 'obs-a', observedAt: '2026-01-02T12:00:00Z' })
      .mockResolvedValueOnce({ ...sample, id: 'obs-b', observedAt: '2026-01-03T12:00:00Z' });
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [cohort], recent: [sample], postLimit: 100 }} onSaved={onSaved} />);

    // Save observation A (refresh fails).
    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    await user.type(screen.getByLabelText('Impressions'), '100');
    await user.click(screen.getByRole('button', { name: 'Record observation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Refresh A failed');

    // Start retrying A (stays pending).
    await user.click(screen.getByRole('button', { name: 'Retry refresh' }));
    expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeDisabled();

    // Save observation B while A's retry is still in flight; B's refresh fails.
    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-03T12:00:00' } });
    await user.type(screen.getByLabelText('Impressions'), '200');
    await user.click(screen.getByRole('button', { name: 'Record observation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Refresh B failed');
    expect(screen.getByRole('button', { name: 'Retry refresh' })).toBeEnabled();

    // Late resolution of A's retry must not clear B's warning.
    await act(async () => { resolveRetryA({ ok: true }); });
    expect(screen.getByRole('alert')).toHaveTextContent('Refresh B failed');
    expect(screen.getByRole('button', { name: 'Retry refresh' })).toBeEnabled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('treats a stale refresh result as unverified and keeps Retry refresh available', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn().mockResolvedValueOnce({ ok: false, stale: true, error: '' });
    addXObservation.mockResolvedValueOnce(sample);
    render(<XAgeGrowthPanel accountId="a" ageGrowth={{ posts, cohorts: [cohort], recent: [sample], postLimit: 100 }} onSaved={onSaved} />);

    await user.click(screen.getByRole('button', { name: 'Record analytics' }));
    await user.selectOptions(screen.getByLabelText('Original post'), '123');
    fireEvent.change(screen.getByLabelText('Observed at (local time)'), { target: { value: '2026-01-02T12:00:00' } });
    await user.type(screen.getByLabelText('Impressions'), '100');
    await user.click(screen.getByRole('button', { name: 'Record observation' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Could not verify refreshed growth metrics/);
    expect(screen.getByRole('button', { name: 'Retry refresh' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
