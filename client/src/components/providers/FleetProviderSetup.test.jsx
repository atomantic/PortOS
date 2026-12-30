import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import FleetProviderSetup from './FleetProviderSetup';

const api = vi.hoisted(() => ({
  revealFleetPeerHostKey: vi.fn(),
  getFleetPeerHosts: vi.fn(),
  getFleetLlmHost: vi.fn().mockResolvedValue({}),
  revealFleetLlmHostKey: vi.fn().mockResolvedValue({ apiKey: 'k' }),
}));
vi.mock('../../services/apiProviders', () => api);

const existingProviders = [
  { id: 'opencode-1', name: 'My OpenCode', type: 'tui', command: 'opencode', envVars: { OTHER_VAR: '1' }, models: ['old-model'] },
  { id: 'claude-tui-1', name: 'My Claude Code', type: 'tui', command: 'claude' },
];

const peers = [
  { id: 'peer-1', name: 'Workstation GPU', host: 'workstation.tailnet.ts.net', enabled: true },
  { id: 'peer-2', name: 'MacBook', address: '192.168.1.50', enabled: true },
];

beforeEach(() => {
  vi.clearAllMocks();
  api.getFleetPeerHosts.mockResolvedValue({ hosts: [] });
});

describe('FleetProviderSetup', () => {
  it('pre-selects peer from URL search params on client tab', async () => {
    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1']}>
        <FleetProviderSetup peers={peers} onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    const peerSelect = await screen.findByLabelText('Known PortOS peer');
    expect(peerSelect.value).toBe('peer-1');

    const endpointInput = screen.getByLabelText('GPU host endpoint');
    expect(endpointInput.value).toBe('http://workstation.tailnet.ts.net:18022/v1');
  });

  it('auto-fetches the API key as soon as a peer is selected from the URL, with no extra click', async () => {
    api.revealFleetPeerHostKey.mockResolvedValue({ apiKey: 'auto-fetched-key-123456789012' });

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1']}>
        <FleetProviderSetup peers={peers} onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(api.revealFleetPeerHostKey).toHaveBeenCalledWith('peer-1', { silent: true });
    });
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Enter host API key').value).toBe('auto-fetched-key-123456789012');
    });
  });

  it('auto-fetches the API key when a peer is chosen from the dropdown, not just from the URL', async () => {
    api.revealFleetPeerHostKey.mockResolvedValue({ apiKey: 'dropdown-fetched-key-12345678' });

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client']}>
        <FleetProviderSetup peers={peers} onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    fireEvent.change(screen.getByLabelText('Known PortOS peer'), { target: { value: 'peer-2' } });

    await waitFor(() => {
      expect(api.revealFleetPeerHostKey).toHaveBeenCalledWith('peer-2', { silent: true });
    });
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Enter host API key').value).toBe('dropdown-fetched-key-12345678');
    });
  });

  it('fetches API key from host when clicked', async () => {
    api.revealFleetPeerHostKey.mockResolvedValue({ apiKey: 'host-secret-key-123456789012' });

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1']}>
        <FleetProviderSetup peers={peers} onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    const fetchBtn = await screen.findByRole('button', { name: 'Fetch API key from host' });
    fireEvent.click(fetchBtn);

    await waitFor(() => {
      expect(api.revealFleetPeerHostKey).toHaveBeenCalledWith('peer-1', { silent: true });
    });

    const apiKeyInput = screen.getByPlaceholderText('Enter host API key');
    expect(apiKeyInput.value).toBe('host-secret-key-123456789012');
  });

  it('creates a Pi provider by default, with the endpoint on the record and no built-in provider pin', async () => {
    const onCreate = vi.fn().mockResolvedValue({});
    const onClose = vi.fn();

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1']}>
        <FleetProviderSetup peers={peers} onClose={onClose} onCreate={onCreate} />
      </MemoryRouter>
    );

    const apiKeyInput = await screen.findByPlaceholderText('Enter host API key');
    fireEvent.change(apiKeyInput, { target: { value: 'my-secret-key-at-least-24-characters' } });

    const submitBtn = screen.getByRole('button', { name: 'Create fleet provider' });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Fleet GPU · Pi',
          endpoint: 'http://workstation.tailnet.ts.net:18022/v1',
          apiKey: 'my-secret-key-at-least-24-characters',
          defaultModel: 'qwen3.8-27b',
          type: 'tui',
          command: 'pi',
          args: [],
          vllmBacked: true,
        })
      );
    });
  });

  it('keeps OpenCode TUI available, preselected from the URL', async () => {
    const onCreate = vi.fn().mockResolvedValue({});
    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1&harness=opencode']}>
        <FleetProviderSetup peers={peers} onClose={() => {}} onCreate={onCreate} />
      </MemoryRouter>
    );
    expect(await screen.findByDisplayValue('Fleet GPU · OpenCode TUI')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Enter host API key'), { target: { value: 'my-secret-key-at-least-24-characters' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create fleet provider' }));
    await waitFor(() => {
      const created = onCreate.mock.calls[0][0];
      expect(created).toMatchObject({ name: 'Fleet GPU · OpenCode TUI', command: 'opencode', type: 'tui' });
      expect(JSON.parse(created.envVars.OPENCODE_CONFIG_CONTENT).provider.vllm.options.baseURL).toBe('http://workstation.tailnet.ts.net:18022/v1');
    });
  });

  it('prefills this machine\'s own loopback endpoint and key in self-host mode', async () => {
    api.getFleetLlmHost.mockResolvedValue({ hasApiKey: true, model: 'qwen3.8-27b' });
    api.revealFleetLlmHostKey.mockResolvedValue({ apiKey: 'self-host-key-1234567890123456' });

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&selfHost=1']}>
        <FleetProviderSetup onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByLabelText('GPU host endpoint').value).toBe('http://127.0.0.1:18022/v1');
    });
    expect(screen.getByPlaceholderText('Enter host API key').value).toBe('self-host-key-1234567890123456');
  });

  it('still validates the endpoint in self-host mode if the user edits it away from loopback', async () => {
    api.getFleetLlmHost.mockResolvedValue({ hasApiKey: true, model: 'qwen3.8-27b' });
    api.revealFleetLlmHostKey.mockResolvedValue({ apiKey: 'self-host-key-1234567890123456' });
    const onCreate = vi.fn();

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&selfHost=1']}>
        <FleetProviderSetup onClose={() => {}} onCreate={onCreate} />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByLabelText('GPU host endpoint').value).toBe('http://127.0.0.1:18022/v1');
    });
    // The self-host bypass exists only for the prefilled loopback value — an
    // edited-away public endpoint must still fail the private-network check.
    fireEvent.change(screen.getByLabelText('GPU host endpoint'), { target: { value: 'http://example.com:18022/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create fleet provider' }));

    expect(await screen.findByText(/private LAN, MagicDNS, or Tailscale endpoint/)).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('surfaces an error in self-host mode when the host has not been set up yet', async () => {
    api.getFleetLlmHost.mockResolvedValue({ hasApiKey: false });

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&selfHost=1']}>
        <FleetProviderSetup onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    expect(await screen.findByText(/Complete Model host setup/)).toBeInTheDocument();
  });

  it('shows a retryable error, not "set up first", when the self-host status read fails', async () => {
    api.getFleetLlmHost.mockRejectedValueOnce(new Error('status read failed'));
    api.getFleetLlmHost.mockResolvedValue({ hasApiKey: true, model: 'qwen3.8-27b' });

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&selfHost=1']}>
        <FleetProviderSetup onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    expect(await screen.findByText(/Could not read this machine's model host status/)).toBeInTheDocument();
    expect(screen.queryByText(/Complete Model host setup/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByLabelText('GPU host endpoint')).toHaveValue('http://127.0.0.1:18022/v1'));
    expect(screen.queryByText(/Could not read this machine's model host status/)).not.toBeInTheDocument();
  });

  it('drops the status-read error once an endpoint is typed by hand', async () => {
    api.getFleetLlmHost.mockRejectedValueOnce(new Error('status read failed'));

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&selfHost=1']}>
        <FleetProviderSetup onClose={() => {}} onCreate={vi.fn()} />
      </MemoryRouter>
    );

    await screen.findByText(/Could not read this machine's model host status/);
    fireEvent.change(screen.getByLabelText('GPU host endpoint'), { target: { value: 'http://192.0.2.10:18022/v1' } });
    expect(screen.queryByText(/Could not read this machine's model host status/)).not.toBeInTheDocument();
  });

  it('updates an existing provider in place instead of creating a new one when repointing', async () => {
    const onUpdate = vi.fn().mockResolvedValue({});
    const onCreate = vi.fn();
    const onClose = vi.fn();

    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1']}>
        <FleetProviderSetup peers={peers} providers={existingProviders} onClose={onClose} onCreate={onCreate} onUpdate={onUpdate} />
      </MemoryRouter>
    );

    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'opencode-1' } });
    fireEvent.change(screen.getByPlaceholderText('Enter host API key'), { target: { value: 'repoint-key-at-least-24-characters' } });

    fireEvent.click(screen.getByRole('button', { name: 'Update provider' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith(
        'opencode-1',
        expect.objectContaining({
          name: 'My OpenCode',
          apiKey: 'repoint-key-at-least-24-characters',
          type: 'tui',
          // The provider's other env var and previously-served model survive
          // the repoint instead of being clobbered by the fleet defaults.
          envVars: expect.objectContaining({ OTHER_VAR: '1' }),
          models: expect.arrayContaining(['old-model', 'qwen3.8-27b']),
        })
      );
    });
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('does not offer a non-OpenCode TUI provider as a repoint target', async () => {
    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1']}>
        <FleetProviderSetup peers={peers} providers={existingProviders} onClose={() => {}} onCreate={vi.fn()} onUpdate={vi.fn()} />
      </MemoryRouter>
    );

    const providerSelect = await screen.findByLabelText('Provider');
    // buildFleetProvider always overwrites command/args/envVars with the
    // OpenCode wiring — repointing a Claude Code TUI provider here would
    // silently convert it into an OpenCode one out from under the user.
    expect(within(providerSelect).queryByText(/My Claude Code/)).not.toBeInTheDocument();
    expect(within(providerSelect).getByText(/My OpenCode/)).toBeInTheDocument();
  });

  it('resets name/model/harness back to defaults when switching from a selected target back to "create a new provider"', async () => {
    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client&peerId=peer-1']}>
        <FleetProviderSetup peers={peers} providers={existingProviders} onClose={() => {}} onCreate={vi.fn()} onUpdate={vi.fn()} />
      </MemoryRouter>
    );

    const providerSelect = await screen.findByLabelText('Provider');
    fireEvent.change(providerSelect, { target: { value: 'opencode-1' } });
    expect(screen.getByDisplayValue('My OpenCode')).toBeInTheDocument();

    fireEvent.change(providerSelect, { target: { value: '' } });
    expect(screen.getByDisplayValue('Fleet GPU · Pi')).toBeInTheDocument();
    expect(screen.getByDisplayValue('qwen3.8-27b')).toBeInTheDocument();
  });

  it('renders ListLoadError when peers fail to load and recovers on retry', async () => {
    const onRetryPeers = vi.fn();
    const { rerender } = render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client']}>
        <FleetProviderSetup
          peers={[]}
          peersState="error"
          peersError={new Error('fleet offline')}
          onRetryPeers={onRetryPeers}
          onClose={() => {}}
          onCreate={vi.fn()}
        />
      </MemoryRouter>
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load fleet peers — fleet offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryPeers).toHaveBeenCalled();

    await act(async () => rerender(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client']}>
        <FleetProviderSetup
          peers={peers}
          peersState="ready"
          peersError={null}
          onRetryPeers={onRetryPeers}
          onClose={() => {}}
          onCreate={vi.fn()}
        />
      </MemoryRouter>
    ));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Known PortOS peer')).toBeInTheDocument();
  });

  it('renders empty copy when peers list is ready but empty', async () => {
    render(
      <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client']}>
        <FleetProviderSetup
          peers={[]}
          peersState="ready"
          onClose={() => {}}
          onCreate={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(await screen.findByText('No known PortOS peers discovered on your network.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

it('reports incomplete host discovery in Fleet and lets the user retry without disabling manual setup', async () => {
  api.getFleetPeerHosts.mockResolvedValue({ hosts: [], unavailable: 1 });
  render(
    <MemoryRouter initialEntries={['/ai/fleet?fleetStep=client']}>
      <FleetProviderSetup peers={peers} onClose={() => {}} onCreate={vi.fn()} />
    </MemoryRouter>
  );

  await screen.findByText(/Some peer model hosts could not be checked/);
  expect(screen.getByLabelText('Known PortOS peer')).toBeEnabled();
  const endpoint = screen.getByLabelText('GPU host endpoint');
  fireEvent.change(endpoint, { target: { value: 'http://gpu-host.tailnet.ts.net:18022/v1' } });
  api.getFleetPeerHosts.mockResolvedValue({ hosts: [] });
  fireEvent.click(screen.getByRole('button', { name: 'Retry host discovery' }));
  await waitFor(() => expect(screen.queryByText(/Some peer model hosts could not be checked/)).not.toBeInTheDocument());
  expect(endpoint).toHaveValue('http://gpu-host.tailnet.ts.net:18022/v1');
});

describe('FleetProviderSetup Escape', () => {
  const renderSetup = (path = '/ai/fleet?fleetStep=client') => {
    const onClose = vi.fn();
    render(
      <MemoryRouter initialEntries={[path]}>
        <FleetProviderSetup onClose={onClose} onCreate={vi.fn()} />
      </MemoryRouter>
    );
    return onClose;
  };
  const pressEscape = async () => {
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await act(async () => {});
  };

  it('closes an untouched drawer', async () => {
    const onClose = renderSetup('/ai/fleet');
    await pressEscape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('stays open while this machine is still being read', async () => {
    api.getFleetLlmHost.mockReturnValueOnce(new Promise(() => {}));
    const onClose = renderSetup('/ai/fleet?fleetStep=client&selfHost=1');
    await pressEscape();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks before dropping typed input, and a second Escape keeps editing', async () => {
    const onClose = renderSetup();
    const endpoint = screen.getByLabelText('GPU host endpoint');
    endpoint.focus();
    fireEvent.change(endpoint, { target: { value: 'gpu-host.example.ts.net' } });

    await pressEscape();
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Discard unsaved fleet provider changes' }));
    await pressEscape();
    expect(screen.queryByRole('group', { name: 'Discard unsaved fleet provider changes' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(endpoint);
    expect(onClose).not.toHaveBeenCalled();

    await pressEscape();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
