import { describe, expect, it, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import StitchEvaluationReport from './StitchEvaluationReport';

afterEach(cleanup);
const decision = (id, selection, outcome, patch = {}) => ({
  workspaceId: 'workspace', loopId: 'loop', loopName: 'Code health', insightId: id, insightTitle: `Insight ${id}`,
  selection, outcome, recommendedAssessmentId: `rank-a-${id}`, recommendedTitle: `Recommended ${id}`,
  assessmentId: selection === 'skip' ? null : `chosen-${id}`, solutionTitle: `Chosen ${id}`,
  ...(selection === 'skip' ? {} : { chosenRank: selection === 'default' ? 1 : 2 }),
  rationale: `Reason ${id}`, ...patch,
});
const lastResult = { at: '2026-01-02T00:00:00Z', outcome: 'completed', message: 'Evaluation finished' };
const show = config => render(<MemoryRouter><StitchEvaluationReport config={config} appId="app-test" /></MemoryRouter>);

describe('Stitch evaluation report', () => {
  it('summarizes exact choices separately from delivery and displays only non-default decisions and exceptions initially', () => {
    const decisions = [decision('default', 'default', 'started'), decision('alternate', 'alternative', 'selected', { recommendedRisk: 'LOW', chosenRisk: 'HIGH' }),
      decision('skip', 'skip', 'skipped'), decision('held', 'default', 'held'), decision('uncertain', 'alternative', 'uncertain'),
      decision('dry', 'default', 'dry-run')];
    show({ lastResult: { ...lastResult, policy: 'long-term-correctness' }, lastDecisions: decisions });
    const choices = within(screen.getByLabelText('Evaluation choices'));
    expect(choices.getByText('3 default')).toBeInTheDocument();
    expect(choices.getByText('2 alternatives')).toBeInTheDocument();
    expect(choices.getByText('1 skipped')).toBeInTheDocument();
    const delivery = within(screen.getByLabelText('Evaluation delivery'));
    expect(delivery.getByText('1 Start confirmed')).toBeInTheDocument();
    expect(delivery.getByText('1 dry-run verified')).toBeInTheDocument();
    expect(delivery.getByText('1 not dispatched')).toBeInTheDocument();
    expect(delivery.getByText('2 held or uncertain')).toBeInTheDocument();
    expect(screen.getByText('Non-default decisions and exceptions (4)')).toBeInTheDocument();
    expect(screen.getByText('Recommended A: Recommended alternate (low engineering risk)')).toBeInTheDocument();
    expect(screen.getByText('high engineering risk chosen')).toBeInTheDocument();
    expect(screen.getByText('Policy: Long-term correctness')).toBeInTheDocument();
    expect(screen.getByText('Chosen B: Chosen alternate')).toBeInTheDocument();
    expect(screen.getByText('Reason: Reason alternate')).toBeInTheDocument();
    expect(screen.getByText('Reason: Reason skip')).toBeInTheDocument();
    const rawIds = screen.getByText('Workspace workspace · Loop loop · Insight alternate');
    const technicalDetails = rawIds.closest('details');
    expect(technicalDetails).not.toBeNull();
    expect(technicalDetails).not.toHaveAttribute('open');
    expect(within(technicalDetails).getByText('Technical details')).toBeInTheDocument();
    expect(screen.queryByText('Insight default')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View all decisions (6)' }));
    expect(screen.getByText('Insight default')).toBeInTheDocument();
    expect(screen.getAllByText('Insight alternate')).toHaveLength(1);
    expect(screen.getByText('Start confirmed')).toBeInTheDocument();
  });

  it('separates a deterministic held insight from one voluntary skip and displays rank C exactly', () => {
    show({ lastResult, lastDecisions: [
      decision('ineligible', 'held', 'held', { assessmentId: null, chosenRank: undefined, rationale: 'Native mode active' }),
      decision('skip', 'skip', 'skipped'),
      decision('third', 'alternative', 'dry-run', { chosenRank: 3 }),
    ] });
    const choices = within(screen.getByLabelText('Evaluation choices'));
    expect(choices.getByText('1 skipped')).toBeInTheDocument();
    expect(choices.getByText('1 held or invalid')).toBeInTheDocument();
    expect(choices.getByText('1 alternative')).toBeInTheDocument();
    expect(screen.getByText('Chosen C: Chosen third')).toBeInTheDocument();
    expect(screen.getByText('Reason: Native mode active')).toBeInTheDocument();
  });

  it('shows a held assessment’s delivery failure separately from the model rationale and unattempted peers', () => {
    show({ lastResult, lastDecisions: [
      decision('first', 'alternative', 'held', { deliveryReason: 'Browser navigation timed out.' }),
      decision('next', 'default', 'held', { deliveryReason: 'Not checked because a preceding assessment was held.' }),
    ] });
    expect(screen.getByText('Reason: Reason first')).toBeInTheDocument();
    expect(screen.getByText('Delivery: Browser navigation timed out.')).toBeInTheDocument();
    expect(screen.getByText('Delivery: Not checked because a preceding assessment was held.')).toBeInTheDocument();
  });
  it('shows an invalid latest report without attaching old decisions, with history accessible on deliberate selection', () => {
    const previous = { ...lastResult, policy: 'balanced', id: 'previous', decisions: [decision('legacy-alt', 'alternative', 'started')] };
    const invalid = { at: '2026-01-03T00:00:00Z', outcome: 'invalid', message: 'Invalid model output', policy: 'conservative' };
    show({ lastResult: invalid, lastDecisions: [], reports: [{ ...invalid, id: 'latest', decisions: [] }, previous] });
    expect(screen.getByText('Invalid evaluation: no validated decisions or Starts.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Automation' })).toHaveAttribute('href', '/apps/app-test/automation');
    expect(screen.queryByText('Insight legacy-alt')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Evaluation choices')).not.toBeInTheDocument();
    const select = screen.getByLabelText('Evaluation run');
    expect(within(select).getAllByRole('option')).toHaveLength(2);
    fireEvent.change(select, { target: { value: 'previous' } });
    expect(screen.getByText('Previous evaluation')).toBeInTheDocument();
    expect(screen.getByText('Policy: Balanced')).toBeInTheDocument();
    expect(screen.queryByText('Policy: Conservative')).not.toBeInTheDocument();
    expect(screen.getByText('Insight legacy-alt')).toBeInTheDocument();
    expect(screen.getByText('1 Start confirmed')).toBeInTheDocument();
    fireEvent.change(select, { target: { value: '' } });
    expect(screen.getByText('Invalid model output')).toBeInTheDocument();
    expect(screen.queryByText('Insight legacy-alt')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Chief of Staff task history' })).toHaveAttribute('href', '/cos/tasks');
  });

  it('never guesses a default rank or successful dispatch when prior report lacks classification', () => {
    show({ lastResult, lastDecisions: [decision('old', undefined, undefined, { chosenRank: undefined })] });
    expect(screen.getByText('1 rank unverified')).toBeInTheDocument();
    expect(screen.getByText('Delivery unverified')).toBeInTheDocument();
    expect(screen.getByText('0 Starts confirmed')).toBeInTheDocument();
  });

  it('displays human-readable outcome labels in the header and run selector and keeps raw IDs inside Technical details', () => {
    const reports = [
      { id: 'r-dry', at: '2026-01-01T00:00:00Z', outcome: 'dry-run', message: 'Dry run done', decisions: [] },
      { id: 'r-held', at: '2026-01-02T00:00:00Z', outcome: 'held', message: 'Held run', decisions: [] },
      { id: 'r-err', at: '2026-01-03T00:00:00Z', outcome: 'error', message: 'Errored run', decisions: [] },
      { id: 'r-inv', at: '2026-01-04T00:00:00Z', outcome: 'invalid', message: 'Invalid run', decisions: [] },
      { id: 'r-run', at: '2026-01-05T00:00:00Z', outcome: 'running', message: 'In progress', decisions: [] },
      { id: 'r-unc', at: '2026-01-06T00:00:00Z', outcome: 'uncertain', message: 'Uncertain run', decisions: [] },
    ];
    show({
      lastResult: { at: '2026-01-07T00:00:00Z', outcome: 'completed', message: 'All good' },
      lastDecisions: [decision('alt-1', 'alternative', 'started')],
      reports,
    });
    expect(screen.getByText(/^Completed ·/)).toBeInTheDocument();
    const select = screen.getByLabelText('Evaluation run');
    const optionTexts = within(select).getAllByRole('option').map(opt => opt.textContent);
    expect(optionTexts.some(text => text.includes('Dry run'))).toBe(true);
    expect(optionTexts.some(text => text.includes('Held'))).toBe(true);
    expect(optionTexts.some(text => text.includes('Error'))).toBe(true);
    expect(optionTexts.some(text => text.includes('Invalid'))).toBe(true);
    expect(optionTexts.some(text => text.includes('Running'))).toBe(true);
    expect(optionTexts.some(text => text.includes('Uncertain'))).toBe(true);
    expect(optionTexts.some(text => text.includes('dry-run'))).toBe(false);

    fireEvent.change(select, { target: { value: 'r-dry' } });
    expect(screen.getByText(/^Dry run ·/)).toBeInTheDocument();

    fireEvent.change(select, { target: { value: '' } });
    const rawLine = screen.getByText('Workspace workspace · Loop loop · Insight alt-1');
    const details = rawLine.closest('details');
    expect(details).not.toHaveAttribute('open');
    fireEvent.click(within(details).getByText('Technical details'));
    expect(details).toHaveAttribute('open');
  });
});
