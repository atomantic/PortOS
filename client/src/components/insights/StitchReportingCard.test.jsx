import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import {
  getStitchReporting, getStitchWorkspaces, saveCredential, saveStitchWorkspace, saveStitchReportingEnabled, sendStitchReport, startStitchLogin,
} from '../../services/apiSystem.js';
import StitchReportingCard from './StitchReportingCard.jsx';

vi.mock('../../services/apiSystem.js', () => ({
  getStitchReporting: vi.fn(),
  getStitchWorkspaces: vi.fn(),
  saveCredential: vi.fn(),
  saveStitchWorkspace: vi.fn(),
  saveStitchReportingEnabled: vi.fn(),
  sendStitchReport: vi.fn(),
  startStitchLogin: vi.fn(),
}));

const renderCard = () => render(<MemoryRouter><StitchReportingCard /></MemoryRouter>);
const status = (overrides = {}) => ({ enabled: true, reportingEnabled: false, workspaceId: null, lastSentAt: null, lastError: null, auth: { source: 'cli' }, ...overrides });

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

it('only points to Settings > Features while the feature is off', async () => {
  getStitchReporting.mockResolvedValue({ enabled: false });
  renderCard();
  expect(await screen.findByText(/Stitch is off on this install/)).toBeTruthy();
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
  expect(screen.queryByRole('button', { name: 'Send now' })).toBeNull();
  expect(getStitchWorkspaces).not.toHaveBeenCalled();

  fireEvent.focus(window);
  expect(await screen.findByText('Signed in to Stitch with Google.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Configure metrics reporting' }));
  const picker = await screen.findByLabelText('Stitch Loop workspace');
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  saveStitchWorkspace.mockResolvedValue(status({ workspaceId: 'ws-2' }));
  fireEvent.change(picker, { target: { value: 'ws-2' } });
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Save reporting workspace' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledWith('ws-2', { silent: true }));
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Enable daily metrics reporting' })).not.toBeDisabled());
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  expect(sendStitchReport).not.toHaveBeenCalled();
  saveStitchReportingEnabled.mockResolvedValue(status({ workspaceId: 'ws-2', reportingEnabled: true }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Enable daily metrics reporting' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled());
});

it('preselects a lone workspace but saves it only on an explicit choice, then shows a send failure in place', async () => {
  getStitchReporting.mockResolvedValue(status());
  getStitchWorkspaces.mockResolvedValue({ workspaces: [{ id: 'ws-1', label: 'PortOS' }] });
  saveStitchWorkspace.mockResolvedValue(status({ workspaceId: 'ws-1' }));
  sendStitchReport.mockRejectedValue(new Error('Stitch did not accept the sign-in.'));
  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  await waitFor(() => expect(screen.getByLabelText('Stitch Loop workspace')).toHaveValue('ws-1'));
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Save reporting workspace' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledTimes(1));
  expect(saveStitchWorkspace).toHaveBeenCalledWith('ws-1', { silent: true });
  saveStitchReportingEnabled.mockResolvedValue(status({ workspaceId: 'ws-1', reportingEnabled: true }));
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Enable daily metrics reporting' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('checkbox', { name: 'Enable daily metrics reporting' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('did not accept');
});

it('keeps the saved workspace selected and holds Send now while another pick is unsaved', async () => {
  getStitchReporting.mockResolvedValue(status({ workspaceId: 'ws-2', reportingEnabled: true }));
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
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  const field = await screen.findByLabelText('Stitch Loop workspace id');
  fireEvent.change(field, { target: { value: ' typed-1 ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledWith('typed-1', { silent: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear saved key' }));
  await waitFor(() => expect(saveCredential).toHaveBeenCalledWith('stitch', '', { silent: true }));
});

it('fresh authenticated generic Stitch mounts without workspace discovery or reporting', async () => {
  getStitchReporting.mockResolvedValue(status({ auth: { source: 'settings' } }));
  renderCard();
  expect(await screen.findByText('Using the Stitch API key saved here.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Configure metrics reporting' })).toBeInTheDocument();
  expect(getStitchWorkspaces).not.toHaveBeenCalled();
  expect(saveStitchReportingEnabled).not.toHaveBeenCalled();
  expect(sendStitchReport).not.toHaveBeenCalled();
});

it('turns reporting off without removing auth or the selected destination', async () => {
  getStitchReporting.mockResolvedValue(status({ workspaceId: 'ws-1', reportingEnabled: true, auth: { source: 'settings' }, lastSentAt: '2026-12-29T01:00:00Z' }));
  getStitchWorkspaces.mockResolvedValue({ workspaces: [{ id: 'ws-1', label: 'Example' }] });
  saveStitchReportingEnabled.mockResolvedValue(status({ workspaceId: 'ws-1', reportingEnabled: false, auth: { source: 'settings' }, lastSentAt: '2026-12-29T01:00:00Z' }));
  renderCard();
  const toggle = await screen.findByRole('checkbox', { name: 'Enable daily metrics reporting' });
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(saveStitchReportingEnabled).toHaveBeenCalledWith(false, 'ws-1', { silent: true });
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  expect(screen.getByText('Using the Stitch API key saved here.')).toBeInTheDocument();
  expect(sendStitchReport).not.toHaveBeenCalled();
});

it('prepares and verifies generic Stitch only on explicit request, without enabling or sending metrics', async () => {
  getStitchReporting.mockResolvedValue(status({ auth: { source: 'settings' } }));
  getStitchWorkspaces.mockResolvedValue({ workspaces: [{ id: 'existing', label: 'Example' }], complete: true });
  renderCard();
  const check = await screen.findByRole('button', { name: 'Prepare / check Stitch connection' });
  expect(getStitchWorkspaces).not.toHaveBeenCalled();
  fireEvent.click(check);
  expect(await screen.findByRole('status')).toHaveTextContent('Workspace request succeeded. Use loop discovery to verify access to an individual app.');
  expect(getStitchWorkspaces).toHaveBeenCalledExactlyOnceWith({ silent: true });
  expect(screen.queryByLabelText('Stitch Loop workspace')).toBeNull();
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  expect(saveStitchReportingEnabled).not.toHaveBeenCalled();
  expect(sendStitchReport).not.toHaveBeenCalled();
  expect(saveCredential).not.toHaveBeenCalled();
  expect(startStitchLogin).not.toHaveBeenCalled();
});

it('shows connection errors and permits retry without changing reporting or credentials', async () => {
  getStitchReporting.mockResolvedValue(status({ auth: { source: 'env' } }));
  getStitchWorkspaces.mockRejectedValueOnce(new Error('Stitch runtime could not be prepared')).mockResolvedValueOnce({ workspaces: [] });
  renderCard();
  const check = await screen.findByRole('button', { name: 'Prepare / check Stitch connection' });
  fireEvent.click(check);
  expect(await screen.findByRole('alert')).toHaveTextContent('Stitch runtime could not be prepared');
  expect(screen.queryByRole('status')).toBeNull();
  await waitFor(() => expect(check).not.toBeDisabled());
  fireEvent.click(check);
  expect(await screen.findByRole('status')).toHaveTextContent('Workspace request succeeded. Workspace list may be incomplete');
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
  expect(saveStitchReportingEnabled).not.toHaveBeenCalled();
  expect(sendStitchReport).not.toHaveBeenCalled();
});

it('retains the selected dropdown workspace when saving fails so the user can retry immediately', async () => {
  getStitchReporting.mockResolvedValue(status());
  getStitchWorkspaces.mockResolvedValue({ workspaces: [{ id: 'ws-1', label: 'PortOS' }, { id: 'ws-2', label: 'Other' }] });
  saveStitchWorkspace
    .mockRejectedValueOnce(new Error('Temporary save failure'))
    .mockResolvedValueOnce(status({ workspaceId: 'ws-2' }));
  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  const picker = await screen.findByLabelText('Stitch Loop workspace');
  fireEvent.change(picker, { target: { value: 'ws-2' } });
  const saveButton = screen.getByRole('button', { name: 'Save reporting workspace' });
  fireEvent.click(saveButton);
  expect(await screen.findByRole('alert')).toHaveTextContent('Temporary save failure');
  expect(picker).toHaveValue('ws-2');
  expect(saveButton).not.toBeDisabled();

  fireEvent.click(saveButton);
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledTimes(2));
  expect(saveStitchWorkspace).toHaveBeenLastCalledWith('ws-2', { silent: true });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(screen.getByRole('checkbox', { name: 'Enable daily metrics reporting' })).not.toBeDisabled();
});

it('retains the manually typed workspace id when saving fails and clears it after retry succeeds', async () => {
  getStitchReporting.mockResolvedValue(status());
  getStitchWorkspaces.mockResolvedValue({ workspaces: [] });
  saveStitchWorkspace
    .mockRejectedValueOnce(new Error('Could not save workspace id'))
    .mockResolvedValueOnce(status({ workspaceId: 'typed-99' }));
  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  const field = await screen.findByLabelText('Stitch Loop workspace id');
  fireEvent.change(field, { target: { value: ' typed-99 ' } });
  const saveButton = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(saveButton);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save workspace id');
  expect(field).toHaveValue(' typed-99 ');
  expect(saveButton).not.toBeDisabled();

  fireEvent.click(saveButton);
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledTimes(2));
  expect(saveStitchWorkspace).toHaveBeenLastCalledWith('typed-99', { silent: true });
  await waitFor(() => expect(field).toHaveValue(''));
});

it('renders a retryable ListLoadError and Features link when status cannot be read, ignoring duplicate retry clicks', async () => {
  let resolveRetry;
  getStitchReporting
    .mockRejectedValueOnce(new Error('Backend unavailable'))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
  renderCard();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Could not load Stitch status — Backend unavailable');
  expect(screen.getByRole('link', { name: 'Features' }).getAttribute('href')).toBe('/settings/features');

  const retryButton = screen.getByRole('button', { name: 'Retry' });
  fireEvent.click(retryButton);
  expect(screen.getByRole('button', { name: 'Retrying…' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Retrying…' })).toHaveAttribute('aria-busy', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Retrying…' }));
  expect(getStitchReporting).toHaveBeenCalledTimes(2);

  resolveRetry(status());
  expect(await screen.findByText('Signed in to Stitch with Google.')).toBeInTheDocument();
});

it('renders ListLoadError when workspace fetch fails and recovers via Retry without showing the empty-list fallback', async () => {
  getStitchReporting.mockResolvedValue(status());
  getStitchWorkspaces
    .mockRejectedValueOnce(new Error('Workspace service timed out'))
    .mockResolvedValueOnce({ workspaces: [{ id: 'ws-1', label: 'PortOS' }] });
  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Stitch workspaces — Workspace service timed out');
  expect(screen.queryByLabelText('Stitch Loop workspace id')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  const picker = await screen.findByLabelText('Stitch Loop workspace');
  expect(picker).toHaveValue('ws-1');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
});

it('recovers from an earlier workspace fetch failure when Prepare / check Stitch connection succeeds', async () => {
  getStitchReporting.mockResolvedValue(status());
  getStitchWorkspaces
    .mockRejectedValueOnce(new Error('Initial workspace fetch failed'))
    .mockResolvedValueOnce({ workspaces: [{ id: 'ws-1', label: 'PortOS' }], complete: true });
  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Stitch workspaces — Initial workspace fetch failed');

  fireEvent.click(screen.getByRole('button', { name: 'Prepare / check Stitch connection' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Workspace request succeeded');
  expect(await screen.findByLabelText('Stitch Loop workspace')).toHaveValue('ws-1');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('explains sign-in is required when configuring reporting while signed out, while still allowing disabling enabled reporting', async () => {
  getStitchReporting.mockResolvedValue(status({ auth: { source: 'none' } }));
  const { unmount } = renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  expect(screen.getByText(/Sign in to Stitch above to choose a workspace, enable daily reporting, or send a report/)).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Enable daily metrics reporting' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  expect(getStitchWorkspaces).not.toHaveBeenCalled();
  unmount();

  getStitchReporting.mockResolvedValue(status({ auth: { source: 'none' }, workspaceId: 'ws-1', reportingEnabled: true }));
  saveStitchReportingEnabled.mockResolvedValue(status({ auth: { source: 'none' }, workspaceId: 'ws-1', reportingEnabled: false }));
  renderCard();
  const toggle = await screen.findByRole('checkbox', { name: 'Enable daily metrics reporting' });
  expect(screen.getByText(/Sign in to Stitch above to choose a workspace, enable daily reporting, or send a report/)).toBeInTheDocument();
  expect(toggle).not.toBeDisabled();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();
  fireEvent.click(toggle);
  await waitFor(() => expect(saveStitchReportingEnabled).toHaveBeenCalledWith(false, 'ws-1', { silent: true }));
  await waitFor(() => expect(toggle).not.toBeChecked());
});

it('reconciles a stale unsaved workspace selection when Prepare / check refreshes the list, while preserving valid failed-save selections', async () => {
  getStitchReporting.mockResolvedValue(status());
  getStitchWorkspaces
    .mockResolvedValueOnce({ workspaces: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    .mockResolvedValueOnce({ workspaces: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], complete: true })
    .mockResolvedValueOnce({ workspaces: [{ id: 'a', label: 'A' }], complete: true })
    .mockResolvedValueOnce({ workspaces: [{ id: 'a', label: 'A' }, { id: 'c', label: 'C' }], complete: true });
  saveStitchWorkspace
    .mockRejectedValueOnce(new Error('Transient failure'))
    .mockResolvedValueOnce(status({ workspaceId: 'a' }));

  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  const picker = await screen.findByLabelText('Stitch Loop workspace');
  fireEvent.change(picker, { target: { value: 'b' } });

  // Failed save retains 'b', and a refresh that still includes 'b' keeps it selected.
  fireEvent.click(screen.getByRole('button', { name: 'Save reporting workspace' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Transient failure');
  fireEvent.click(screen.getByRole('button', { name: 'Prepare / check Stitch connection' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Workspace request succeeded');
  expect(picker).toHaveValue('b');

  // A refresh that drops 'b' reconciles the picker to the lone remaining option 'a' and never saves 'b'.
  fireEvent.click(screen.getByRole('button', { name: 'Prepare / check Stitch connection' }));
  await waitFor(() => expect(picker).toHaveValue('a'));
  expect(screen.queryByRole('option', { name: 'B' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save reporting workspace' }));
  await waitFor(() => expect(saveStitchWorkspace).toHaveBeenCalledTimes(2));
  expect(saveStitchWorkspace).toHaveBeenLastCalledWith('a', { silent: true });

  // When a later refresh returns multiple options without the prior unsaved choice, picker resets and disables Save.
  fireEvent.click(screen.getByRole('button', { name: 'Prepare / check Stitch connection' }));
  await waitFor(() => expect(screen.getByRole('option', { name: 'C' })).toBeInTheDocument());
  expect(picker).toHaveValue('a');
  expect(screen.getByRole('button', { name: 'Save reporting workspace' })).toBeDisabled();
});

it('reloads workspaces and clears stale unsaved choice when clearing a saved settings key falls back to CLI auth', async () => {
  getStitchReporting
    .mockResolvedValueOnce(status({ auth: { source: 'settings' } }))
    .mockResolvedValueOnce(status({ auth: { source: 'cli' } }));
  getStitchWorkspaces
    .mockResolvedValueOnce({ workspaces: [{ id: 'key-a', label: 'Key A' }, { id: 'key-b', label: 'Key B' }] })
    .mockResolvedValueOnce({ workspaces: [{ id: 'cli-a', label: 'CLI A' }, { id: 'cli-b', label: 'CLI B' }] });
  saveCredential.mockResolvedValue({ id: 'stitch', configured: false, source: 'cli' });

  renderCard();
  fireEvent.click(await screen.findByRole('button', { name: 'Configure metrics reporting' }));
  const picker = await screen.findByLabelText('Stitch Loop workspace');
  fireEvent.change(picker, { target: { value: 'key-b' } });
  expect(picker).toHaveValue('key-b');
  expect(screen.getByRole('button', { name: 'Save reporting workspace' })).not.toBeDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'Clear saved key' }));
  expect(await screen.findByText('Signed in to Stitch with Google.')).toBeInTheDocument();
  await waitFor(() => expect(getStitchWorkspaces).toHaveBeenCalledTimes(2));
  const refreshedPicker = await screen.findByLabelText('Stitch Loop workspace');
  expect(screen.queryByRole('option', { name: 'Key B' })).toBeNull();
  expect(screen.getByRole('option', { name: 'CLI A' })).toBeInTheDocument();
  expect(refreshedPicker).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Save reporting workspace' })).toBeDisabled();
  expect(saveStitchWorkspace).not.toHaveBeenCalled();
});
