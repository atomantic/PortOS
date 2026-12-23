import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import {
  getStitchReporting, getStitchWorkspaces, saveCredential, saveStitchWorkspace, sendStitchReport, startStitchLogin,
} from '../../services/apiSystem.js';
import StitchReportingCard from './StitchReportingCard.jsx';

vi.mock('../../services/apiSystem.js', () => ({
  getStitchReporting: vi.fn(),
  getStitchWorkspaces: vi.fn(),
  saveCredential: vi.fn(),
  saveStitchWorkspace: vi.fn(),
  sendStitchReport: vi.fn(),
  startStitchLogin: vi.fn(),
}));

const renderCard = () => render(<MemoryRouter><StitchReportingCard /></MemoryRouter>);
const status = (overrides = {}) => ({ enabled: true, workspaceId: null, lastSentAt: null, lastError: null, auth: { source: 'cli' }, ...overrides });

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

it('only points to Settings > Features while the feature is off', async () => {
  getStitchReporting.mockResolvedValue({ enabled: false });
  renderCard();
  expect(await screen.findByText(/reporting is off on this install/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Features' }).getAttribute('href')).toBe('/settings/features');
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
});

it('opens the Google sign-in in a new tab and picks up the session on return', async () => {
  getStitchReporting.mockResolvedValueOnce(status({ auth: { source: 'none' } })).mockResolvedValue(status());
  getStitchWorkspaces.mockResolvedValue({ workspaces: [{ id: 'ws-1', label: 'PortOS' }, { id: 'ws-2', label: 'Other' }] });
  startStitchLogin.mockResolvedValue({ url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' });
  const tab = { location: { href: '' }, close: vi.fn() };
  vi.spyOn(window, 'open').mockReturnValue(tab);
  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
  await waitFor(() => expect(tab.location.href).toBe('https://accounts.google.com/o/oauth2/v2/auth?x=1'));
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  expect(getStitchWorkspaces).not.toHaveBeenCalled();

  fireEvent.focus(window);
  expect(await screen.findByText('Signed in to Stitch with Google.')).toBeTruthy();
  const picker = await screen.findByLabelText('Stitch Loop workspace');
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  saveStitchWorkspace.mockResolvedValue(status({ workspaceId: 'ws-2' }));
  fireEvent.change(picker, { target: { value: 'ws-2' } });
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Use for daily reports' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledWith('ws-2', { silent: true }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled());
});

it('preselects a lone workspace but saves it only on an explicit choice, then shows a send failure in place', async () => {
  getStitchReporting.mockResolvedValue(status());
  getStitchWorkspaces.mockResolvedValue({ workspaces: [{ id: 'ws-1', label: 'PortOS' }] });
  saveStitchWorkspace.mockResolvedValue(status({ workspaceId: 'ws-1' }));
  sendStitchReport.mockRejectedValue(new Error('Stitch did not accept the sign-in.'));
  renderCard();
  await waitFor(() => expect(screen.getByLabelText('Stitch Loop workspace')).toHaveValue('ws-1'));
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Use for daily reports' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledTimes(1));
  expect(saveStitchWorkspace).toHaveBeenCalledWith('ws-1', { silent: true });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('did not accept');
});

it('keeps the saved workspace selected and holds Send now while another pick is unsaved', async () => {
  getStitchReporting.mockResolvedValue(status({ workspaceId: 'ws-2' }));
  getStitchWorkspaces.mockResolvedValue({ workspaces: [{ id: 'ws-1', label: 'PortOS' }] });
  renderCard();
  const picker = await screen.findByLabelText('Stitch Loop workspace');
  expect(picker).toHaveValue('ws-2');
  expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled();
  fireEvent.change(picker, { target: { value: 'ws-1' } });
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
});

it('falls back to typing a workspace id when Stitch lists none, and can clear a saved key', async () => {
  getStitchReporting.mockResolvedValue(status({ auth: { source: 'settings' } }));
  getStitchWorkspaces.mockResolvedValue({ workspaces: [] });
  saveStitchWorkspace.mockResolvedValue(status({ workspaceId: 'typed-1', auth: { source: 'settings' } }));
  saveCredential.mockResolvedValue({ id: 'stitch', configured: false, source: 'none' });
  renderCard();
  const field = await screen.findByLabelText('Stitch Loop workspace id');
  fireEvent.change(field, { target: { value: ' typed-1 ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledWith('typed-1', { silent: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear saved key' }));
  await waitFor(() => expect(saveCredential).toHaveBeenCalledWith('stitch', '', { silent: true }));
});
