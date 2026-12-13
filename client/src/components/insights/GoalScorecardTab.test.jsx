import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  computeGoalScorecard,
  getGoalScorecard,
  getGoalScorecardRules,
  getGoalScorecardSettings,
  saveGoalScorecardRules,
  updateGoalScorecardSettings,
} from '../../services/apiSystem.js';
import { getProviders } from '../../services/apiProviders.js';
import GoalScorecardTab from './GoalScorecardTab.jsx';

vi.mock('../../services/apiSystem.js', () => ({
  getGoalScorecard: vi.fn().mockResolvedValue({ available: true }),
  getGoalScorecardSettings: vi.fn().mockResolvedValue({}),
  getGoalScorecardRules: vi.fn(),
  saveGoalScorecardRules: vi.fn(),
  computeGoalScorecard: vi.fn(),
  refreshGoalScorecardNarrative: vi.fn(),
  updateGoalScorecardSettings: vi.fn(),
}));

vi.mock('../../services/apiProviders.js', () => ({
  getProviders: vi.fn().mockResolvedValue([]),
}));

it('requires a successful mapping read and keeps edits after a failed save', async () => {
  const overrides = {
    writing: { keywords: ['draft'], personIds: ['person-1'], subcalendarIds: ['calendar-1'] },
    archived: { enabled: false, personIds: ['person-2'] },
  };
  getGoalScorecardRules
    .mockRejectedValueOnce(new Error('Read failed'))
    .mockResolvedValueOnce({
      rules: [{ id: 'writing', title: 'Writing', keywords: ['write'] }],
      overrides,
    });
  saveGoalScorecardRules.mockRejectedValueOnce(new Error('Write failed')).mockResolvedValueOnce({});

  render(<GoalScorecardTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Mapping' }));

  expect(screen.queryByRole('button', { name: 'Save keywords' })).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent('Read failed');
  expect(screen.queryByText('No active goals found.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save keywords' })).toBeNull();
  expect(saveGoalScorecardRules).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  const input = await screen.findByRole('textbox', { name: 'Extra keywords for Writing' });
  expect(input).toHaveValue('draft');
  fireEvent.change(input, { target: { value: 'draft, outline' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save keywords' }));

  const save = await screen.findByRole('button', { name: 'Save keywords' });
  expect(save).toBeEnabled();
  expect(input).toHaveValue('draft, outline');
  const expected = {
    ...overrides,
    writing: { ...overrides.writing, keywords: ['draft', 'outline'] },
  };
  expect(saveGoalScorecardRules).toHaveBeenNthCalledWith(1, expected);

  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Extra keywords for Writing' })).toBeNull());
  expect(saveGoalScorecardRules).toHaveBeenNthCalledWith(2, expected);
});

const scorecard = { available: true, weekStart: '2026-07-06', totals: { totalSeconds: 3600 }, goals: [], trend: [] };
const settings = { enabled: true, provider: 'example-api', model: null, feedBrainDigest: false, weekStartsOn: 1 };
const providers = [{ id: 'example-api', name: 'Example API', type: 'api', enabled: true, models: ['model-a', 'model-b'], defaultModel: 'model-a' }];

beforeEach(() => {
  vi.clearAllMocks();
  getGoalScorecard.mockResolvedValue(scorecard);
  getGoalScorecardSettings.mockResolvedValue(settings);
  getProviders.mockResolvedValue(providers);
  updateGoalScorecardSettings.mockImplementation(async (partial) => ({ ...settings, ...partial }));
  computeGoalScorecard.mockResolvedValue(scorecard);
});

it('saves the week start, Brain daily-log toggle and narrative model', async () => {
  render(<GoalScorecardTab />);
  fireEvent.change(await screen.findByLabelText('Week starts on'), { target: { value: '7' } });
  await waitFor(() => expect(updateGoalScorecardSettings).toHaveBeenLastCalledWith({ weekStartsOn: 7 }));

  fireEvent.click(screen.getByLabelText('Add weekly line to Brain daily log'));
  await waitFor(() => expect(updateGoalScorecardSettings).toHaveBeenLastCalledWith({ feedBrainDigest: true }));

  fireEvent.change(screen.getByLabelText('Narrative model'), { target: { value: 'model-b' } });
  await waitFor(() => expect(updateGoalScorecardSettings).toHaveBeenLastCalledWith({ model: 'model-b' }));
});

it('does not offer a composed provider route the narrative cannot resolve', async () => {
  render(<GoalScorecardTab />);
  await screen.findByLabelText('Narrative provider');
  expect(screen.queryByRole('option', { name: /custom combination/i })).toBeNull();
});

it('computes the previous and next week with an explicit weekStart', async () => {
  render(<GoalScorecardTab />);
  expect(await screen.findByText('Week of 2026-07-06 – 2026-07-12')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Previous week' }));
  await waitFor(() => expect(computeGoalScorecard).toHaveBeenLastCalledWith('2026-06-29'));

  computeGoalScorecard.mockResolvedValueOnce({ ...scorecard, weekStart: '2026-06-29' });
  fireEvent.click(screen.getByRole('button', { name: 'Previous week' }));
  await waitFor(() => expect(screen.getByText('Week of 2026-06-29 – 2026-07-05')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
  await waitFor(() => expect(computeGoalScorecard).toHaveBeenLastCalledWith('2026-07-06'));
});

it('shows a retryable error, not "narrative off", when the settings read fails', async () => {
  getGoalScorecardSettings.mockRejectedValueOnce(new Error('Settings unreadable'));
  render(<GoalScorecardTab />);
  expect(await screen.findByText(/Settings unreadable/)).toBeInTheDocument();
  expect(screen.queryByText(/narrative is off/i)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByLabelText('Week starts on')).toBeInTheDocument();
});

it('shows a retryable error when the provider list read fails', async () => {
  getProviders.mockRejectedValueOnce(new Error('Providers unreadable'));
  render(<GoalScorecardTab />);
  expect(await screen.findByText(/Providers unreadable/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByLabelText('Narrative provider')).toBeInTheDocument();
});
