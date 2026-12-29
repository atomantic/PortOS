import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const { getPostSessions, getPostConfig } = vi.hoisted(() => ({ getPostSessions: vi.fn(), getPostConfig: vi.fn() }));
vi.mock('../../../services/apiMeatspace.js', () => ({
  getPostConfig,
  getPostRecommendations: () => Promise.resolve({ recommendations: [] }),
  getPostSessions,
  getPostStats: () => Promise.resolve(null),
}));
vi.mock('../../../services/apiPostFunnel.js', () => ({ reportPostFunnelStep: vi.fn() }));
vi.mock('../post/PostSessionLauncher', () => ({
  default: ({ recentSessions, config }) => <div data-testid="launcher">{recentSessions.length} sessions {config?.marker}</div>,
}));
vi.mock('../post/PostDrillConfig', () => ({
  default: ({ config }) => <div data-testid="drill-config">{config.marker}</div>,
}));
vi.mock('../post/PracticePlan', () => ({
  default: ({ config }) => <div data-testid="practice-plan">{config.marker}</div>,
}));

vi.mock('../post/RhetoricTrainer', () => ({
  default: ({ config, onPracticeStart }) => (
    <div data-testid="rhetoric">
      {config?.marker}
      <button type="button" onClick={() => onPracticeStart?.()}>start rhetoric</button>
    </div>
  ),
}));
vi.mock('../post/WordplayTrainer', () => ({
  default: ({ config, onPracticeStart }) => (
    <div data-testid="wordplay">
      {config?.marker}
      <button type="button" onClick={() => onPracticeStart?.()}>start wordplay</button>
    </div>
  ),
}));

import PostTab from './PostTab';
import { reportPostFunnelStep } from '../../../services/apiPostFunnel.js';

beforeEach(() => {
  reportPostFunnelStep.mockClear();
  getPostConfig.mockResolvedValue({ marker: 'saved' });
  getPostSessions.mockResolvedValue([]);
});
afterEach(cleanup);

describe('PostTab recent sessions load', () => {
  it('raises a retryable notice when the sessions read fails instead of passing an empty list silently', async () => {
    getPostSessions.mockRejectedValueOnce(new Error('boom'));
    render(<MemoryRouter><PostTab tab="launcher" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load recent sessions');
    expect(getPostSessions).toHaveBeenCalledWith(undefined, undefined, { silent: true, summary: true });

    getPostSessions.mockResolvedValue([{ id: 's1', date: '2026-03-01' }]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('launcher')).toHaveTextContent('1 sessions');
  });
});

describe('PostTab config load', () => {
  it.each([
    ['launcher', 'launcher', /Loading configuration/],
    ['config', 'drill-config', /Loading configuration/],
    ['plan', 'practice-plan', /Loading practice plan/],
  ])('shows a retryable error on /post/%s instead of the loading sentence, then renders after retry', async (tab, testId, loadingText) => {
    getPostConfig.mockRejectedValueOnce(new Error('config down'));
    render(<MemoryRouter><PostTab tab={tab} /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Brain Training configuration');
    expect(getPostConfig).toHaveBeenCalledWith({ silent: true });
    expect(screen.queryByText(loadingText)).toBeNull();
    expect(screen.queryByTestId(testId)).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId(testId)).toHaveTextContent(/saved/);
  });

  it('keeps the sessions alert separate when only sessions fail', async () => {
    getPostSessions.mockRejectedValueOnce(new Error('boom'));
    render(<MemoryRouter><PostTab tab="plan" /></MemoryRouter>);
    expect(await screen.findByTestId('practice-plan')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

it.each([
  ['rhetoric', 'meter'], ['rhetoric', 'diacope'], ['rhetoric', 'chiasmus'],
  ['rhetoric', 'progressia'], ['rhetoric', 'brainstorm'],
  ['wordplay', undefined], ['wordplay', 'compound-chain'], ['wordplay', 'bridge-word'],
  ['wordplay', 'double-meaning'], ['wordplay', 'idiom-twist'],
])('shows a retryable configuration error for %s mode %s', async (tab, subtab) => {
  getPostConfig.mockRejectedValueOnce(new Error('config down'));
  render(<MemoryRouter><PostTab tab={tab} subtab={subtab} /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Brain Training configuration — config down');
  expect(getPostConfig).toHaveBeenLastCalledWith({ silent: true });
  // The trainer never opened, so its run did not start.
  expect(reportPostFunnelStep).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByTestId(tab)).toHaveTextContent('saved');
  // Mounting the trainer after retry still does not emit started before user input.
  expect(reportPostFunnelStep).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: `start ${tab}` }));
  expect(reportPostFunnelStep.mock.calls).toEqual([['started']]);
});
