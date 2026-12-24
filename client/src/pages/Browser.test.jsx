import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BrowserPage from './Browser';
import * as systemApi from '../services/apiSystem.js';
import * as scaffoldApi from '../services/apiScaffold.js';
const api = { ...systemApi, ...scaffoldApi };
import toast from '../components/ui/Toast';

const handlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({ default: {
  emit: vi.fn(),
  on: vi.fn((event, handler) => {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(handler);
  }),
  off: vi.fn((event, handler) => handlers.get(event)?.delete(handler)),
} }));
import socket from '../services/socket';
vi.mock('../services/apiSystem.js', () => ({
  getBrowserStatus: vi.fn(),
  getBrowserConfig: vi.fn(),
  updateBrowserConfig: vi.fn(),
  getBrowserUpdatePreflight: vi.fn(),
  launchBrowser: vi.fn(),
  stopBrowser: vi.fn(),
  restartBrowser: vi.fn(),
  getBrowserLogs: vi.fn(),
  navigateBrowser: vi.fn(),
  browserDownloadUrl: vi.fn(),
  deleteBrowserDownload: vi.fn(),
}));
vi.mock('../services/apiScaffold.js', () => ({
  getDirectories: vi.fn(),
}));
vi.mock('../components/ui/Toast');

const disconnected = {
  connected: false, process: { status: 'online' }, pages: [],
  error: 'Health check returned 503', config: { headless: false }
};
const ticket = '00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  vi.clearAllMocks();
  for (const mock of Object.values(api)) mock.mockReset();
  api.getBrowserStatus.mockResolvedValue(disconnected);
  api.getBrowserUpdatePreflight.mockResolvedValue({ state: 'current', runningVersion: '156.0.8078.74', installedVersion: '156.0.8078.74', ticket });
  api.getBrowserLogs.mockResolvedValue({ stderr: 'Chrome binary not found' });
  api.getBrowserConfig.mockResolvedValue({ cdpPort: 5556, healthPort: 5557, cdpHost: '127.0.0.1', headless: false });
});

it.each([true, false])('reserves the Open URL card while checking connectivity (connected: %s)', async connected => {
  const status = Promise.withResolvers();
  api.getBrowserStatus.mockReturnValue(status.promise);
  render(<BrowserPage />);
  const heading = screen.getByText('Open URL');
  expect(heading.parentElement).toHaveClass('invisible');
  expect(heading.parentElement).toHaveAttribute('inert');

  await act(async () => status.resolve({ ...disconnected, connected }));
  if (connected) {
    expect(screen.getByRole('heading', { name: 'Open URL' })).toBe(heading);
    expect(screen.getByRole('textbox', { name: 'URL to open' })).toBeVisible();
  } else {
    expect(heading).not.toBeInTheDocument();
  }
});

it('shows an unreadable downloads folder as an error with Retry, then the capped list', async () => {
  const connected = { ...disconnected, connected: true };
  api.getBrowserStatus.mockResolvedValue({
    ...connected, downloads: { files: [], total: null, error: 'Cannot read the downloads folder (EPERM)' },
  });
  render(<BrowserPage />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Cannot read the downloads folder (EPERM)');
  expect(screen.queryByText('No downloads')).not.toBeInTheDocument();
  expect(screen.getByText('Unavailable')).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'URL to open' })).toBeInTheDocument();

  api.getBrowserStatus.mockResolvedValue({
    ...connected, downloads: { total: 250, files: [{ name: 'example.txt', size: 1, modified: '2026-01-01T00:00:00.000Z' }] },
  });
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Showing the newest 1 of 250 files.')).toBeInTheDocument();
  expect(api.getBrowserStatus).toHaveBeenLastCalledWith({ fresh: true, silent: true });
  expect(screen.getByText('250 files')).toBeInTheDocument();
});

describe('Downloads delete confirmation', () => {
  const files = [
    { name: 'alpha.pdf', size: 10, modified: '2026-01-01T00:00:00.000Z' },
    { name: 'beta-with-a-very-long-file-name-that-would-overflow-a-phone-width-container.zip', size: 20, modified: '2026-01-02T00:00:00.000Z' },
    { name: 'gamma.txt', size: 30, modified: '2026-01-03T00:00:00.000Z' },
  ];
  // Scope to one row by its file name link, which stays visible while that row asks.
  const rowOf = (name) => screen.getByText(name, { selector: '.text-sm' }).closest('.p-3');
  const binOf = (name) => screen.getByRole('button', { name: `Delete ${name}` });

  beforeEach(() => {
    api.getBrowserStatus.mockResolvedValue({ ...disconnected, connected: true, downloads: { total: files.length, files } });
  });

  it('asks before deleting: the first click sends no request and names the file', async () => {
    const user = userEvent.setup();
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: 'Delete beta-with-a-very-long-file-name-that-would-overflow-a-phone-width-container.zip' }));
    const row = rowOf(files[1].name);
    expect(api.deleteBrowserDownload).not.toHaveBeenCalled();
    expect(within(row).getByRole('group', { name: new RegExp(files[1].name) })).toBeInTheDocument();
    expect(within(row).getByText('This cannot be undone.', { exact: false })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  it('deletes only the confirmed file and keeps focus off the page body', async () => {
    const user = userEvent.setup();
    api.deleteBrowserDownload.mockResolvedValue({});
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: `Delete ${files[0].name}` }));
    await user.click(within(rowOf(files[0].name)).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText(files[0].name)).not.toBeInTheDocument());
    expect(api.deleteBrowserDownload).toHaveBeenCalledTimes(1);
    expect(api.deleteBrowserDownload).toHaveBeenCalledWith(files[0].name, { silent: true });
    expect(screen.getByText(files[2].name)).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps the file and its row when the delete fails', async () => {
    const user = userEvent.setup();
    api.deleteBrowserDownload.mockRejectedValue(new Error('EBUSY'));
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: `Delete ${files[2].name}` }));
    await user.click(within(rowOf(files[2].name)).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to delete: EBUSY'));
    expect(within(rowOf(files[2].name)).getByRole('group', { name: new RegExp(files[2].name) })).toBeInTheDocument();
  });

  it.each([
    ['Cancel', async (user) => user.click(within(rowOf(files[1].name)).getByRole('button', { name: 'Cancel' }))],
    ['Escape', async (user) => user.keyboard('{Escape}')],
  ])('%s keeps the file, sends nothing and returns focus to that row bin', async (_label, dismiss) => {
    const user = userEvent.setup();
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: `Delete ${files[1].name}` }));
    await dismiss(user);
    expect(api.deleteBrowserDownload).not.toHaveBeenCalled();
    expect(rowOf(files[1].name)).toBeInTheDocument();
    expect(binOf(files[1].name)).toHaveFocus();
  });

  it('leaves the question another row opened while a delete was in flight', async () => {
    const user = userEvent.setup();
    const deleting = Promise.withResolvers();
    api.deleteBrowserDownload.mockReturnValue(deleting.promise);
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: `Delete ${files[0].name}` }));
    await user.click(within(rowOf(files[0].name)).getByRole('button', { name: 'Delete' }));
    await user.click(binOf(files[2].name));
    await act(async () => { deleting.resolve({}); });
    expect(screen.queryByText(files[0].name)).not.toBeInTheDocument();
    expect(within(rowOf(files[2].name)).getByRole('group', { name: new RegExp(files[2].name) })).toHaveFocus();
  });

  it('shows one question at a time across rows', async () => {
    const user = userEvent.setup();
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: `Delete ${files[0].name}` }));
    await user.click(binOf(files[2].name));
    expect(screen.getAllByText('This cannot be undone.', { exact: false })).toHaveLength(1);
    expect(within(rowOf(files[2].name)).getByRole('group', { name: new RegExp(files[2].name) })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: new RegExp(files[0].name) })).not.toBeInTheDocument();
    expect(binOf(files[0].name)).toBeInTheDocument();
  });
});

describe('Browser recovery', () => {
  it('warns if a restart would load an older installed browser', async () => {
    api.getBrowserUpdatePreflight.mockResolvedValue({ state: 'downgrade-risk', runningVersion: '156.0.8078.74', installedVersion: '156.0.8078.4', ticket });
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser to reconnect' }));
    expect(await screen.findByText(/Running Chrome 156.0.8078.74; installed 156.0.8078.4/)).toBeInTheDocument();
    expect(screen.getByText(/Installed Chrome is older/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart with older Chrome' })).toBeInTheDocument();
    expect(api.restartBrowser).not.toHaveBeenCalled();
  });

  it('exposes diagnostics and config and restores navigation after a successful restart', async () => {
    const user = userEvent.setup();
    render(<BrowserPage />);
    expect(await screen.findByText('Chrome is not reachable')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Browser' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit configuration' })).toBeInTheDocument();
    expect(screen.getByText('Health check returned 503')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show logs' }));
    expect(await screen.findByText('Chrome binary not found')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit configuration' }));
    expect(await screen.findByRole('checkbox', { name: 'Headless mode' })).toBeInTheDocument();
    api.restartBrowser.mockResolvedValue({ connected: true });
    api.getBrowserStatus.mockResolvedValue({ ...disconnected, connected: true });
    await user.click(screen.getByRole('button', { name: 'Restart browser to reconnect' }));
    expect(api.restartBrowser).not.toHaveBeenCalled();
    expect(screen.getByText(/interrupts downloads and agent connections/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.restartBrowser).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Restart browser to reconnect' }));
    await user.click(await screen.findByRole('button', { name: 'Restart browser now' }));
    expect(await screen.findByRole('textbox', { name: 'URL to open' })).toBeInTheDocument();
    expect(screen.queryByText('Chrome is not reachable')).not.toBeInTheDocument();
    expect(api.restartBrowser).toHaveBeenCalledWith({ silent: true, ticket });
  });

  it('picks a browser executable, derives its bundle, and saves cleared defaults', async () => {
    const user = userEvent.setup();
    const chromePath = '/Applications/Chromium.app/Contents/MacOS/Chromium';
    api.getDirectories.mockResolvedValue({
      currentPath: '/Applications/Chromium.app/Contents/MacOS',
      parentPath: '/Applications/Chromium.app/Contents',
      directories: [], files: [{ name: 'Chromium', path: chromePath }],
    });
    api.updateBrowserConfig.mockImplementation(async config => config);
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit configuration' }));
    await user.click(await screen.findByRole('button', { name: 'Browse Chrome binary' }));
    await user.click(await screen.findByRole('button', { name: 'Chromium' }));
    expect(screen.getByLabelText(/Chrome binary path/)).toHaveValue(chromePath);
    expect(screen.getByRole('textbox', { name: /macOS app bundle/ })).toHaveValue('/Applications/Chromium.app');
    expect(api.getDirectories).toHaveBeenCalledWith(null, { includeFiles: true, silent: true });
    await user.click(screen.getByRole('button', { name: 'Save Config' }));
    expect(api.updateBrowserConfig).toHaveBeenLastCalledWith(expect.objectContaining({ chromePath, macAppBundle: '/Applications/Chromium.app' }), { silent: true });
    await user.clear(screen.getByLabelText(/Chrome binary path/));
    await user.click(screen.getByRole('button', { name: 'Save Config' }));
    expect(api.updateBrowserConfig).toHaveBeenLastCalledWith(expect.objectContaining({ chromePath: '', macAppBundle: null }), { silent: true });
  });

  it('keeps recovery available and avoids a success toast when restarting does not connect', async () => {
    api.restartBrowser.mockResolvedValue({ connected: false });
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser to reconnect' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser now' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('not connected yet')));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByText('Chrome is not reachable')).toBeInTheDocument();
  });

  it('reports when a restarted browser cannot be checked against the reviewed version', async () => {
    api.restartBrowser.mockResolvedValue({ connected: true, updateVerification: { state: 'unverified' } });
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser to reconnect' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser now' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('could not be verified')));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('requires explicit acknowledgement when the fresh version check fails', async () => {
    api.getBrowserUpdatePreflight.mockRejectedValue(new Error('Unavailable'));
    api.restartBrowser.mockResolvedValue({ connected: true });
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser to reconnect' }));
    expect(await screen.findByText(/browser version could not be verified/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Restart without version verification' }));
    expect(api.restartBrowser).toHaveBeenCalledWith({ silent: true });
  });

  it('ignores a preflight result after cancellation', async () => {
    let finish;
    api.getBrowserUpdatePreflight.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser to reconnect' }));
    expect(screen.getByRole('button', { name: 'Checking browser…' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => finish({ state: 'current', ticket }));
    expect(screen.queryByRole('button', { name: 'Restart browser now' })).not.toBeInTheDocument();
    expect(api.restartBrowser).not.toHaveBeenCalled();
  });

  it('does not offer a fallback restart after host control is refused', async () => {
    api.getBrowserUpdatePreflight.mockRejectedValue(Object.assign(new Error('Host control requires an operator session.'), { code: 'HOST_CONTROL_FORBIDDEN' }));
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Restart browser to reconnect' }));
    expect(await screen.findByText('Host control requires an operator session.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart unavailable' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Restart without version verification' })).not.toBeInTheDocument();
  });

  it('shows the sidecar ports read-only on a shared install and editable on an isolated server', async () => {
    const user = userEvent.setup();
    api.getBrowserConfig.mockResolvedValue({ cdpPort: 6100, healthPort: 6101, cdpHost: '127.0.0.1', headless: false, autoConnect: true });
    const view = render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit configuration' }));
    const cdpPort = await screen.findByLabelText('CDP Port');
    expect(cdpPort).toHaveAttribute('readonly');
    expect(cdpPort).toHaveValue('5556');
    expect(screen.getByLabelText('Health Port')).toHaveValue('5557');
    expect(screen.getByLabelText('CDP Host')).toHaveAttribute('readonly');
    expect(screen.queryByText(/Auto-connect/)).not.toBeInTheDocument();
    view.unmount();

    api.getBrowserStatus.mockResolvedValue({ ...disconnected, process: { status: 'isolated' } });
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Config' }));
    expect(await screen.findByLabelText('CDP Port')).not.toHaveAttribute('readonly');
    expect(screen.getByLabelText('CDP Port')).toHaveValue(6100);
    expect(screen.getByLabelText('CDP Host')).not.toHaveAttribute('readonly');
  });

  it('shows the server message with Retry when logs or config fail to load', async () => {
    const user = userEvent.setup();
    api.getBrowserLogs.mockRejectedValueOnce(new Error('PM2 unavailable'));
    api.getBrowserConfig.mockRejectedValueOnce(new Error('Config unreadable'));
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: 'Show logs' }));
    expect(await screen.findByText(/Could not load browser logs — PM2 unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('Loading logs')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Chrome binary not found')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit configuration' }));
    expect(await screen.findByText(/Could not load browser config — Config unreadable/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('checkbox', { name: 'Headless mode' })).toBeInTheDocument();
  });

  it('retries a failed config read exactly once', async () => {
    const user = userEvent.setup();
    api.getBrowserConfig.mockRejectedValueOnce(new Error('Config unreadable'));
    render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: 'Edit configuration' }));
    await screen.findByText(/Config unreadable/);
    expect(api.getBrowserConfig).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('checkbox', { name: 'Headless mode' })).toBeInTheDocument();
    expect(api.getBrowserConfig).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Config unreadable/)).not.toBeInTheDocument();
  });

  it('shows the reason a logs read answered with, retryable unless the server is isolated', async () => {
    const user = userEvent.setup();
    api.getBrowserLogs.mockResolvedValueOnce({ stdout: '', stderr: '', reason: 'Could not read browser logs: pm2 down' });
    const view = render(<BrowserPage />);
    await user.click(await screen.findByRole('button', { name: 'Show logs' }));
    expect(await screen.findByText(/pm2 down/)).toBeInTheDocument();
    expect(screen.queryByText('(no logs)')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Chrome binary not found')).toBeInTheDocument();
    view.unmount();

    api.getBrowserStatus.mockResolvedValue({ ...disconnected, process: { status: 'isolated' } });
    api.getBrowserLogs.mockResolvedValueOnce({ stdout: '', stderr: '', reason: 'No sidecars on an isolated server' });
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Logs' }));
    expect(await screen.findByText(/No sidecars on an isolated server/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('opens a quick link through the same path as the URL form', async () => {
    api.getBrowserStatus.mockResolvedValue({ ...disconnected, connected: true });
    api.navigateBrowser.mockResolvedValue({ id: 'tab-1', url: 'https://outlook.office.com/mail/', title: 'Mail' });
    render(<BrowserPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Outlook' }));
    expect(api.navigateBrowser).toHaveBeenCalledWith('https://outlook.office.com/mail/', { silent: true });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Opened https://outlook.office.com/mail/'));
  });

  it('allows a failed initial status request to be retried without offering a blind launch', async () => {
    api.getBrowserStatus.mockRejectedValueOnce(new Error('Offline'));
    render(<BrowserPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    expect(screen.getByRole('button', { name: 'Launch' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Chrome is not reachable')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

afterEach(() => { cleanup(); handlers.clear(); vi.useRealTimers(); });

it('renders socket changes without recurring reads, preserves data on failure, and reconciles reconnect/tab show', async () => {
  vi.useFakeTimers();
  const emit = event => { for (const handler of handlers.get(event) || []) handler({}); };
  const view = render(<BrowserPage />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText('Chrome is not reachable')).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(api.getBrowserStatus).toHaveBeenCalledTimes(1);
  api.getBrowserStatus.mockResolvedValue({ ...disconnected, connected: true });
  await act(async () => emit('browser:changed'));
  expect(screen.getByRole('textbox', { name: 'URL to open' })).toBeInTheDocument();
  api.getBrowserStatus.mockRejectedValueOnce(new Error('Temporary failure'));
  await act(async () => emit('browser:changed'));
  expect(screen.getByRole('textbox', { name: 'URL to open' })).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('Temporary failure');
  await act(async () => emit('connect'));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(socket.emit).toHaveBeenCalledWith('browser:subscribe');
  const reads = api.getBrowserStatus.mock.calls.length;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(api.getBrowserStatus).toHaveBeenCalledTimes(reads + 1);
  view.unmount();
  expect(socket.emit).toHaveBeenCalledWith('browser:unsubscribe');
  await act(async () => { emit('browser:changed'); await vi.advanceTimersByTimeAsync(30_000); });
  expect(api.getBrowserStatus).toHaveBeenCalledTimes(reads + 1);
});
