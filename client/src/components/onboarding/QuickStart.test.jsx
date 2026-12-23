import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { safeRemoveStorage } from '../../lib/safeStorage.js';
import { getDailyLog } from '../../services/apiBrain.js';
import QuickStart from './QuickStart.jsx';

vi.mock('../../services/apiBrain.js', () => ({ getDailyLog: vi.fn() }));

const mount = recipes => render(<MemoryRouter><QuickStart recipes={recipes} /></MemoryRouter>);
beforeEach(() => {
  safeRemoveStorage('portos.setup.quick-start-goal');
  vi.clearAllMocks();
});

it('resumes the selected mission without calling a provider or changing readiness', () => {
  const recipes = [{ id: 'provider', state: 'check_unavailable', decision: 'not_interested' }];
  const { unmount } = mount(recipes);
  fireEvent.click(screen.getByRole('button', { name: /Delegate work/ }));
  expect(screen.getByText(/Could not verify provider readiness/i)).toBeInTheDocument();
  expect(screen.getByText(/provider skip is unchanged/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Try a local model' })).toHaveAttribute('href', '/local-llm/playground?quickstart=1');
  expect(screen.getByRole('link', { name: 'Open Delegate work' })).toHaveAttribute('href', '/cos/tasks');
  unmount();
  mount(recipes);
  expect(screen.getByRole('button', { name: /Delegate work/ })).toHaveAttribute('aria-pressed', 'true');
  expect(getDailyLog).not.toHaveBeenCalled();
});

it('distinguishes no entry, read failure, and a verified no-provider result', async () => {
  getDailyLog.mockResolvedValueOnce({ date: '2000-01-01', entry: null })
    .mockRejectedValueOnce(new Error('Check unavailable'))
    .mockResolvedValueOnce({ date: '2000-01-01', entry: { content: 'private note' } });
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Personal knowledge/ }));
  expect(getDailyLog).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Check today’s entry' }));
  expect(await screen.findByText(/No entry found/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check today’s entry' }));
  expect(await screen.findByText('Check unavailable')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check today’s entry' }));
  expect(await screen.findByText(/Read back an entry/)).toBeInTheDocument();
  expect(screen.queryByText('private note')).not.toBeInTheDocument();
});
