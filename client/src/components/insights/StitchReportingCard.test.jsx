import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { getStitchReporting, saveCredential, saveStitchWorkspace, sendStitchReport } from '../../services/apiSystem.js';
import StitchReportingCard from './StitchReportingCard.jsx';

vi.mock('../../services/apiSystem.js', () => ({
  getStitchReporting: vi.fn(),
  saveCredential: vi.fn(),
  saveStitchWorkspace: vi.fn(),
  sendStitchReport: vi.fn(),
}));

const renderCard = () => render(<MemoryRouter><StitchReportingCard /></MemoryRouter>);

beforeEach(() => vi.clearAllMocks());

it('only points to Settings > Features while the feature is off', async () => {
  getStitchReporting.mockResolvedValue({ enabled: false });
  renderCard();
  expect(await screen.findByText(/reporting is off on this install/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Features' }).getAttribute('href')).toBe('/settings/features');
  expect(screen.queryByLabelText('Stitch Loop workspace id')).toBeNull();
});

it('saves a workspace before sending and shows a send failure in place', async () => {
  getStitchReporting.mockResolvedValue({ enabled: true, workspaceId: null, lastSentAt: null, lastError: null, auth: { source: 'cli' } });
  saveStitchWorkspace.mockResolvedValue({ enabled: true, workspaceId: 'ws-1', lastSentAt: null, lastError: null, auth: { source: 'cli' } });
  sendStitchReport.mockRejectedValue(new Error('Stitch is not signed in on this machine.'));
  renderCard();
  const input = await screen.findByLabelText('Stitch Loop workspace id');
  const send = screen.getByRole('button', { name: 'Send now' });
  expect(send).toBeDisabled();
  fireEvent.change(input, { target: { value: ' ws-1 ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledWith('ws-1', { silent: true }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('not signed in');
});

it('saves an API key in place and shows which sign-in the CLI will use', async () => {
  getStitchReporting
    .mockResolvedValueOnce({ enabled: true, workspaceId: 'ws-1', lastSentAt: null, lastError: null, auth: { source: 'none' } })
    .mockResolvedValueOnce({ enabled: true, workspaceId: 'ws-1', lastSentAt: null, lastError: null, auth: { source: 'settings' } });
  saveCredential.mockResolvedValue({ id: 'stitch', configured: true, source: 'settings' });
  renderCard();
  expect(await screen.findByText(/Not signed in/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Stitch API key'), { target: { value: ' key-1 ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
  await waitFor(() => expect(saveCredential).toHaveBeenCalledWith('stitch', 'key-1', { silent: true }));
  expect(await screen.findByText(/API key saved here/)).toBeTruthy();
  expect(screen.getByLabelText('Stitch API key')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled();
  expect(screen.getByRole('button', { name: 'Clear key' })).toBeTruthy();
});
