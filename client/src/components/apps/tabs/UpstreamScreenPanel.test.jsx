import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UpstreamScreenPanel from './UpstreamScreenPanel';
import { allowUpstreamFindings, checkUpstreamScreen, getUpstreamScreen } from '../../../services/apiApps.js';

vi.mock('../../../services/apiApps.js', () => ({ allowUpstreamFindings: vi.fn(), checkUpstreamScreen: vi.fn(), getUpstreamScreen: vi.fn() }));

const hold = (key, allowed = false) => ({ key, severity: 'hold', allowed, path: `src/${key}.js`, detail: 'Decodes hidden data and runs it.' });
const note = { key: 'n', severity: 'note', path: 'package.json', detail: 'Runs on install: husky' };
const result = (findings, held) => ({ result: { sha: 'a'.repeat(40), checkedAt: '2026-10-01T12:00:00Z', held, findings } });

beforeEach(() => {
  vi.resetAllMocks();
  getUpstreamScreen.mockResolvedValue({ result: null });
});

it('checks on request and allows only the findings still waiting', async () => {
  const user = userEvent.setup();
  checkUpstreamScreen.mockResolvedValue(result([hold('new'), hold('old', true), note], true));
  allowUpstreamFindings.mockResolvedValue(result([hold('new', true), hold('old', true), note], false));
  render(<UpstreamScreenPanel appId="app-1" />);
  expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Check repository' }));
  expect(await screen.findByText(/Agents wait until you allow/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Allow these and let agents run' }));
  expect(allowUpstreamFindings).toHaveBeenCalledWith('app-1', ['new']);
  expect(await screen.findByText(/Nothing is stopping agents/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull();
});

it('shows a failed check as a failure, never as a clean result', async () => {
  checkUpstreamScreen.mockRejectedValue(new Error('Could not reach the repository'));
  render(<UpstreamScreenPanel appId="app-1" />);
  await userEvent.click(screen.getByRole('button', { name: 'Check repository' }));
  expect(await screen.findByText('Could not reach the repository')).toBeInTheDocument();
  expect(screen.queryByText(/Nothing found/)).toBeNull();
});
