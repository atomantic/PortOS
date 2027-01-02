import { describe, expect, it, beforeEach, vi } from 'vitest';
import { fireEvent, render as renderBare, screen, waitFor } from '@testing-library/react';

import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { getSettings, installDocker, updateSettings } from '../../services/apiSystem.js';

const mock = vi.hoisted(() => ({ getDockerContainmentStatus: vi.fn(), pullDockerContainmentImage: vi.fn() }));
vi.mock('../../services/apiDockerContainment.js', () => ({
  getDockerContainmentStatus: mock.getDockerContainmentStatus,
  pullDockerContainmentImage: mock.pullDockerContainmentImage,
}));
vi.mock('../ui/Toast');
vi.mock('../../services/apiSystem.js', () => ({ getSettings: vi.fn(), updateSettings: vi.fn(), installDocker: vi.fn(async () => ({ started: true })) }));

import DockerContainmentCard from './DockerContainmentCard';

const render = () => renderBare(<RouterProvider router={createMemoryRouter([
  { path: '/', element: <DockerContainmentCard /> },
])} />);

const openSettings = () => fireEvent.click(screen.getByText('Containment settings'));
const edit = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const saveButton = () => screen.getByRole('button', { name: 'Save containment settings' });
const PIN = `registry.example/node@sha256:${'a'.repeat(64)}`;

const READY = {
  enabled: true, state: 'ready', ready: true, message: 'Docker Desktop 29.0.0 is ready (context desktop-linux).',
  engine: { kind: 'desktop', label: 'Docker Desktop', context: 'desktop-linux', serverVersion: '29.0.0' },
  images: [{ major: 24, ref: 'node:24@sha256:x', present: true }, { major: 26, ref: 'node:26@sha256:y', present: false }],
};

describe('DockerContainmentCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getDockerContainmentStatus.mockResolvedValue(READY);
    mock.pullDockerContainmentImage.mockResolvedValue({ ok: true });
    getSettings.mockResolvedValue({});
    updateSettings.mockResolvedValue({});
  });

  it('shows the selected engine and pulls a missing image only on request', async () => {
    render();
    expect(await screen.findByText('Ready')).toBeTruthy();
    expect(screen.getByText('Docker Desktop 29.0.0')).toBeTruthy();
    expect(screen.getByText('desktop-linux')).toBeTruthy();
    expect(mock.pullDockerContainmentImage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pull image' }));
    await waitFor(() => expect(mock.pullDockerContainmentImage).toHaveBeenCalledWith(26, { silent: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Pull image' })).toBeNull());
    expect(screen.getAllByText('pulled')).toHaveLength(2);
  });

  it('installs a missing Docker, and shows the install instead of the button while it runs', async () => {
    const missing = { ...READY, state: 'docker-missing', ready: false, message: 'Docker is not installed.', engine: null };
    mock.getDockerContainmentStatus.mockResolvedValue(missing);
    render();
    mock.getDockerContainmentStatus.mockResolvedValue({ ...missing, installActivity: 'PortOS is installing Docker.' });
    fireEvent.click(await screen.findByRole('button', { name: 'Install Docker' }));
    expect(installDocker).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Recheck Docker' }));
    expect(await screen.findByText('PortOS is installing Docker.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Install Docker' })).toBeNull();
  });

  it('names why Docker is unavailable and offers no pull', async () => {
    mock.getDockerContainmentStatus.mockResolvedValue({ ...READY, state: 'docker-stopped', ready: false, message: 'Docker is installed but no local engine answered.', engine: null });
    render();
    expect(await screen.findByText('Docker is not running')).toBeTruthy();
    expect(screen.getByText('Docker is installed but no local engine answered.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pull image' })).toBeNull();
  });

  it('loads settings independently of Docker status and keeps Save disabled until edited', async () => {
    let resolveSettings;
    getSettings.mockReturnValueOnce(new Promise((resolve) => { resolveSettings = resolve; }));
    mock.getDockerContainmentStatus.mockRejectedValueOnce(new Error('Docker check failed'));
    render();
    openSettings();
    expect(screen.getByText('Loading containment settings')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save containment settings' })).toBeNull();
    resolveSettings({
      dockerContainment: {
        limits: { cpus: 3.5, memoryMb: 8192, pids: 2048, wallTimeoutMinutes: 55 },
        extraEgressHosts: ['registry.example'],
        imageOverrides: { 25: PIN },
      },
    });
    expect(await screen.findByText('Docker check failed')).toBeInTheDocument();
    expect(await screen.findByLabelText('CPUs')).toHaveValue('3.5');
    expect(screen.getByLabelText('Memory (MB)')).toHaveValue('8192');
    expect(screen.getByLabelText('Process limit')).toHaveValue('2048');
    expect(screen.getByLabelText('Wall timeout (minutes)')).toHaveValue('55');
    expect(screen.getByLabelText('Extra egress hosts')).toHaveValue('registry.example');
    expect(screen.getByLabelText('Image overrides')).toHaveValue(`25=${PIN}`);
    expect(saveButton()).toBeDisabled();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it.each([
    ['CPUs', '0.49'], ['CPUs', '64.1'], ['Memory (MB)', '512.5'], ['Memory (MB)', '65537'],
    ['Process limit', '63'], ['Wall timeout (minutes)', '241'],
    ['Extra egress hosts', 'https://registry.example'], ['Extra egress hosts', '127.0.0.1'],
    ['Extra egress hosts', Array(51).fill('registry.example').join('\n')],
    ['Image overrides', '25=node:25'], ['Image overrides', `latest=${PIN}`],
    ['Image overrides', `25=${PIN}\n25=${PIN}`],
  ])('blocks invalid %s', async (label, value) => {
    render();
    openSettings();
    await screen.findByLabelText(label);
    edit(label, value);
    expect(screen.getByLabelText(label)).toHaveAttribute('aria-invalid', 'true');
    expect(saveButton()).toBeDisabled();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('saves only the containment slice, adopts normalized values and refreshes image availability', async () => {
    const saved = {
      limits: { cpus: 0.5, memoryMb: 512, pids: 32768, wallTimeoutMinutes: 240 },
      extraEgressHosts: ['registry.example', 'packages.example'],
      imageOverrides: { 25: PIN },
    };
    let resolveSave;
    updateSettings.mockReturnValueOnce(new Promise((resolve) => { resolveSave = resolve; }));
    mock.getDockerContainmentStatus.mockResolvedValueOnce(READY).mockResolvedValueOnce({
      ...READY, images: [{ major: 25, ref: PIN, present: false }],
    });
    render();
    openSettings();
    await screen.findByLabelText('CPUs');
    edit('CPUs', '0.5');
    edit('Memory (MB)', '512');
    edit('Process limit', '32768');
    edit('Wall timeout (minutes)', '240');
    edit('Extra egress hosts', ' REGISTRY.Example  \n\npackages.example');
    edit('Image overrides', `25 = ${PIN}`);
    expect(screen.getByRole('button', { name: 'Pull image' })).toBeDisabled();
    fireEvent.click(saveButton());
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ dockerContainment: saved }, { silent: true });
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    resolveSave({ timezone: 'UTC', dockerContainment: saved });
    expect(await screen.findByText('Node 25')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pull image' })).toBeEnabled();
    expect(screen.getByLabelText('Extra egress hosts')).toHaveValue('registry.example\npackages.example');
    expect(saveButton()).toBeDisabled();
    expect(mock.pullDockerContainmentImage).not.toHaveBeenCalled();
  });

  it('retries a failed load and clears overrides without resending untouched limits', async () => {
    const limits = { cpus: 2 };
    getSettings.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      dockerContainment: { limits, extraEgressHosts: ['registry.example'], imageOverrides: { 25: PIN } },
    });
    updateSettings.mockRejectedValueOnce(new Error('save failed')).mockResolvedValueOnce({
      dockerContainment: { limits, extraEgressHosts: [], imageOverrides: {} },
    });
    render();
    openSettings();
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByLabelText('CPUs');
    edit('Extra egress hosts', '');
    edit('Image overrides', '');
    fireEvent.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('save failed');
    expect(screen.getByLabelText('Image overrides')).toHaveValue('');
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(updateSettings).toHaveBeenLastCalledWith({
      dockerContainment: { extraEgressHosts: [], imageOverrides: {} },
    }, { silent: true });
    expect(screen.getByLabelText('CPUs')).toHaveValue('2');
  });
});
