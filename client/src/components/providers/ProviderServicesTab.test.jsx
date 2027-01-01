import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from '../../lib/router/index.js';
import useProviderCatalog, { __resetProviderCatalogCache } from '../../hooks/useProviderCatalog';

/**
 * AI Providers → Services (#7567). What only this boundary pins: the list
 * contacts no provider on mount (catalog refresh is the one explicit outbound
 * action), a toggle and an edit go through the revision-gated PATCH and
 * re-read the composition catalog, the add drawer walks definition → plan →
 * credential/endpoint and lands on the new card, and a service with presets
 * on it offers no delete.
 */

const api = vi.hoisted(() => ({
  getProviderCatalog: vi.fn(),
  createProviderPreset: vi.fn(),
  getProviderServices: vi.fn(),
  getProviderServiceDefinitions: vi.fn(),
  createProviderService: vi.fn(),
  updateProviderService: vi.fn(),
  deleteProviderService: vi.fn(),
  refreshProviderServiceCatalog: vi.fn(),
  getServiceCredentialPool: vi.fn(),
  updateServiceCredentialPool: vi.fn(),
  addServiceCredentialPoolKey: vi.fn(),
  updateServiceCredentialPoolKey: vi.fn(),
  removeServiceCredentialPoolKey: vi.fn(),
  resetServiceCredentialPoolCooldowns: vi.fn(),
}));
vi.mock('../../services/apiProviders.js', () => ({
  getProviderCatalog: api.getProviderCatalog,
  createProviderPreset: api.createProviderPreset,
  getProviderServices: api.getProviderServices,
  getProviderServiceDefinitions: api.getProviderServiceDefinitions,
  createProviderService: api.createProviderService,
  updateProviderService: api.updateProviderService,
  deleteProviderService: api.deleteProviderService,
  refreshProviderServiceCatalog: api.refreshProviderServiceCatalog,
  getServiceCredentialPool: api.getServiceCredentialPool,
  updateServiceCredentialPool: api.updateServiceCredentialPool,
  addServiceCredentialPoolKey: api.addServiceCredentialPoolKey,
  updateServiceCredentialPoolKey: api.updateServiceCredentialPoolKey,
  removeServiceCredentialPoolKey: api.removeServiceCredentialPoolKey,
  resetServiceCredentialPoolCooldowns: api.resetServiceCredentialPoolCooldowns,
}));

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));

import ProviderServicesTab from './ProviderServicesTab';

const nvidia = {
  id: 'uuid-nvidia', revision: 3, kind: 'gateway:nvidia-nim', label: 'NVIDIA NIM', slug: 'nvidia-nim', definitionId: 'nvidia-nim',
  plan: 'free', enabled: true, credentialVia: 'stored', hasCredentials: false, credentialSource: 'none', bindingCount: 0,
  readiness: 'needs-credential',
  transports: { openai: { baseUrl: 'https://integrate.api.nvidia.com/v1' } },
  catalog: { state: 'unknown', models: [] },
  definition: { id: 'nvidia-nim', label: 'NVIDIA NIM', family: 'api-key', plans: ['free', 'paid'], catalogStrategy: 'probe', harnessOnly: null, keyUrl: 'https://build.nvidia.com', envVars: ['NVIDIA_API_KEY'] },
};
const ollama = {
  id: 'uuid-ollama', revision: 1, kind: 'ollama', label: 'Ollama', slug: 'ollama', definitionId: 'ollama',
  plan: 'local', enabled: true, credentialVia: 'stored', hasCredentials: false, credentialSource: 'none', bindingCount: 2,
  readiness: 'ready',
  transports: { openai: { baseUrl: 'http://localhost:11434/v1' } },
  catalog: { state: 'known', models: ['qwen3:8b', 'llama3:8b'] },
  definition: { id: 'ollama', label: 'Ollama', family: 'local', plans: ['local'], catalogStrategy: 'daemon', harnessOnly: null, keyUrl: null, envVars: [] },
};

const PRESETS = [
  { id: 'claude-ollama', name: 'Claude Ollama', serviceId: 'ollama' },
  { id: 'opencode-ollama', name: 'OpenCode Ollama', serviceId: 'ollama' },
];

const Probe = () => <pre data-testid="location">{useLocation().pathname}</pre>;
// A stand-in for any open picker: mounted beside the tab, it must re-read the
// composition catalog after a service write without being told.
const PickerProbe = () => { useProviderCatalog(); return null; };

function Host({ presets = PRESETS, readiness = {}, onChanged = vi.fn(), onCreatePreset }) {
  const { serviceSlug } = useParams();
  const { pathname } = useLocation();
  return (
    <>
      <ProviderServicesTab
        selectedServiceSlug={serviceSlug || null}
        creating={pathname.endsWith('/new')}
        presets={presets}
        readiness={readiness}
        readinessActions={{}}
        onChanged={onChanged}
        onCreatePreset={onCreatePreset}
      />
      <Probe />
      <PickerProbe />
    </>
  );
}

const renderTab = (path = '/ai/services', props = {}) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/ai/services" element={<Host {...props} />} />
      <Route path="/ai/services/new" element={<Host {...props} />} />
      <Route path="/ai/services/:serviceSlug" element={<Host {...props} />} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  __resetProviderCatalogCache();
  api.getProviderCatalog.mockResolvedValue({ harnesses: [], services: [], bootstraps: [], compatibility: {}, effortLevels: {}, effortLevelsByModel: {}, presets: [] });
  api.getProviderServices.mockResolvedValue({ services: [nvidia, ollama] });
  api.getServiceCredentialPool.mockResolvedValue(poolOf([]));
});

// The display-safe pool DTO the server answers with (#17384).
const poolEntry = (overrides) => ({
  label: 'Primary key', source: 'stored', envVar: null, auto: false, enabled: true, boundOrigin: null, withheld: null,
  dead: false, cooldown: null, cooledModels: [], uses: 0, lastUsedAt: null, ...overrides,
});
const PRIMARY_ENTRY = poolEntry({ id: 'primary', priority: 0, fingerprint: 'nvapi-…0001' });
const poolOf = (extra, overrides = {}) => ({
  service: 'nvidia-nim', revision: 3, strategy: 'fill_first', active: extra.length > 0, entries: [PRIMARY_ENTRY, ...extra], ...overrides,
});

describe('ProviderServicesTab', () => {
  it('lists every instance with plan, readiness and catalog state, and contacts no provider on mount', async () => {
    renderTab();
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    expect(card).toHaveTextContent('free');
    expect(card).toHaveTextContent('Needs a credential');
    expect(card).toHaveTextContent('Not refreshed yet');
    expect(screen.getByRole('article', { name: /Ollama/ })).toHaveTextContent('2 models');
    expect(api.refreshProviderServiceCatalog).not.toHaveBeenCalled();
  });

  it.each([
    ['no probe result', {}, 'Configured'],
    ['a passing probe', { 'claude-ollama': { checks: [{ id: 'server', ok: true }] } }, 'Ready'],
    ['a failing probe', { 'claude-ollama': { checks: [{ id: 'server', ok: false }] } }, 'Not running'],
  ])('badges a closed local card from the daemon, with %s', async (_name, readiness, label) => {
    api.getProviderServices.mockResolvedValue({ services: [{ ...nvidia, readiness: 'ready' }, ollama] });
    renderTab('/ai/services', { readiness });
    const card = await screen.findByRole('article', { name: /Ollama/ });
    expect(within(card).getByText(label)).toBeInTheDocument();
    if (label !== 'Ready') expect(card).not.toHaveTextContent('Ready');
    expect(screen.getByRole('article', { name: /NVIDIA NIM/ })).toHaveTextContent('Ready');
  });

  it('opens the card the URL names, links a key source, and lists the presets on it', async () => {
    renderTab('/ai/services/ollama');
    const card = await screen.findByRole('article', { name: /Ollama/ });
    expect(within(card).getByRole('button', { name: /^Ollama/ })).toHaveAttribute('aria-expanded', 'true');
    expect(within(card).getByRole('link', { name: 'Claude Ollama' })).toHaveAttribute('href', '/ai/presets/claude-ollama');
    // Presets still name this service, so it cannot be deleted.
    expect(within(card).queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();
    // The keyed vendor with no key offers where to get one.
    fireEvent.click(within(screen.getByRole('article', { name: /NVIDIA NIM/ })).getByRole('button', { name: /^NVIDIA NIM/ }));
    expect(await screen.findByRole('link', { name: /Get a key/ })).toHaveAttribute('href', 'https://build.nvidia.com');
  });

  it('keeps headings outside the disclosure buttons, at consecutive levels, with a panel only while open', async () => {
    api.getProviderServices.mockResolvedValue({ services: [{ ...nvidia, credentialVia: 'stored', credentialSource: 'settings', hasCredentials: true }, ollama] });
    renderTab('/ai/services/nvidia-nim');
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    await within(card).findByRole('heading', { name: /Credential pool/ });
    expect(within(card).getAllByRole('heading').map((h) => h.tagName)).toEqual(['H2', 'H3', 'H3']);
    for (const button of screen.getAllByRole('button')) expect(button.querySelector('h1,h2,h3,h4,h5,h6,p')).toBeNull();
    const toggle = within(card).getByRole('button', { name: /^NVIDIA NIM/ });
    expect(document.getElementById(toggle.getAttribute('aria-controls'))).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: /Ollama/ })).getByRole('button', { name: /^Ollama/ })).not.toHaveAttribute('aria-controls');
  });

  it('refreshes a catalog only on the explicit click, re-derives presets and re-reads the composition catalog', async () => {
    const onChanged = vi.fn();
    api.refreshProviderServiceCatalog.mockResolvedValue({ service: { ...ollama, revision: 2, catalog: { state: 'known', models: ['qwen3:8b', 'llama3:8b', 'phi4'] } } });
    renderTab('/ai/services/ollama', { onChanged });
    fireEvent.click(await screen.findByRole('button', { name: /Refresh catalog/ }));
    await waitFor(() => expect(api.refreshProviderServiceCatalog).toHaveBeenCalledWith('ollama', { silent: true }));
    expect(await screen.findByText(/3 models/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    // The picker probe re-read the catalog: one fetch on mount, one after the write.
    await waitFor(() => expect(api.getProviderCatalog).toHaveBeenCalledTimes(2));
  });

  it('keeps the previous catalog and says so when a refresh fails', async () => {
    api.refreshProviderServiceCatalog.mockResolvedValue({ service: { ...ollama, catalog: { state: 'failed', models: ollama.catalog.models, error: 'daemon not running' } } });
    renderTab('/ai/services/ollama');
    fireEvent.click(await screen.findByRole('button', { name: /Refresh catalog/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('daemon not running'));
    expect(screen.getByRole('article', { name: /Ollama/ })).toHaveTextContent('Last refresh failed — showing 2 previously known models');
  });

  it('toggles an instance through the revision-gated PATCH', async () => {
    api.updateProviderService.mockResolvedValue({ service: { ...nvidia, revision: 4, enabled: false, readiness: 'disabled' } });
    renderTab();
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    const toggle = within(card).getByRole('switch', { name: 'Enable NVIDIA NIM' });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(api.updateProviderService).toHaveBeenCalledWith('nvidia-nim', { expectedRevision: 3, enabled: false }, { silent: true }));
    await waitFor(() => expect(card).toHaveTextContent('Switched off'));
    expect(within(card).getByRole('switch', { name: 'Enable NVIDIA NIM' })).not.toBeChecked();
  });

  it('saves label, endpoint and a new key together, never echoing a stored key', async () => {
    api.updateProviderService.mockResolvedValue({ service: { ...nvidia, revision: 4, label: 'NVIDIA (free)', hasCredentials: true, credentialSource: 'settings', readiness: 'ready' } });
    renderTab('/ai/services/nvidia-nim');
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    fireEvent.change(within(card).getByLabelText('Name'), { target: { value: 'NVIDIA (free)' } });
    fireEvent.change(within(card).getByLabelText(/API key/), { target: { value: 'nvapi-example' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Save service' }));
    await waitFor(() => expect(api.updateProviderService).toHaveBeenCalledWith('nvidia-nim', {
      expectedRevision: 3,
      label: 'NVIDIA (free)',
      transports: { openai: { baseUrl: 'https://integrate.api.nvidia.com/v1' } },
      credentials: { apiKey: 'nvapi-example' },
    }, { silent: true }));
    expect(await screen.findByText('Key stored on this service')).toBeInTheDocument();
  });

  it('clears a service key only after confirmation', async () => {
    api.getProviderServices.mockResolvedValue({ services: [{ ...nvidia, hasCredentials: true, credentialSource: 'settings' }] });
    api.updateProviderService.mockResolvedValue({ service: { ...nvidia, revision: 4 } });
    renderTab('/ai/services/nvidia-nim');
    const card = within(await screen.findByRole('article', { name: /NVIDIA NIM/ }));
    const confirmation = () => within(card.getByRole('group', { name: 'Clear the NVIDIA NIM key?' }));

    fireEvent.click(card.getByRole('button', { name: 'Clear key' }));
    expect(api.updateProviderService).not.toHaveBeenCalled();
    fireEvent.click(confirmation().getByRole('button', { name: 'Cancel' }));
    expect(api.updateProviderService).not.toHaveBeenCalled();
    fireEvent.click(card.getByRole('button', { name: 'Clear key' }));
    fireEvent.click(confirmation().getByRole('button', { name: 'Clear key' }));

    await waitFor(() => expect(api.updateProviderService).toHaveBeenCalledExactlyOnceWith('nvidia-nim', {
      expectedRevision: 3, credentials: { apiKey: null },
    }, { silent: true }));
    expect(await card.findByText('No key')).toBeInTheDocument();
  });

  it('adds a pooled key, shows only its fingerprint, and carries the bumped revision into the next save', async () => {
    const added = poolEntry({ id: 'key-1', label: 'Second key', priority: 1, fingerprint: 'nvapi-…0002' });
    api.addServiceCredentialPoolKey.mockResolvedValue(poolOf([added], { revision: 4 }));
    api.updateProviderService.mockResolvedValue({ service: { ...nvidia, revision: 5 } });
    renderTab('/ai/services/nvidia-nim');
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    expect(await within(card).findByText(/Credential pool \(1 key\)/)).toBeInTheDocument();
    expect(api.getServiceCredentialPool).toHaveBeenCalledWith('nvidia-nim', { silent: true });

    fireEvent.change(within(card).getByLabelText('Additional key'), { target: { value: 'nvapi-example-second' } });
    fireEvent.change(within(card).getByLabelText('Label (optional)'), { target: { value: 'Second key' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Add to pool' }));
    await waitFor(() => expect(api.addServiceCredentialPoolKey).toHaveBeenCalledWith('nvidia-nim', { apiKey: 'nvapi-example-second', label: 'Second key' }));
    expect(await within(card).findByText('nvapi-…0002')).toBeInTheDocument();
    expect(within(card).getByLabelText('Additional key')).toHaveValue('');

    // A half-typed name survives the pool write, and the save is not stale.
    fireEvent.change(within(card).getByLabelText('Name'), { target: { value: 'NVIDIA pooled' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Save service' }));
    await waitFor(() => expect(api.updateProviderService).toHaveBeenCalledWith('nvidia-nim', expect.objectContaining({ expectedRevision: 4, label: 'NVIDIA pooled' }), { silent: true }));
  });

  it('reorders, re-binds a withheld key, and resets a cooling one', async () => {
    const moved = poolEntry({ id: 'key-1', label: 'Old host key', priority: 1, fingerprint: 'nvapi-…0002', withheld: 'origin-mismatch', boundOrigin: 'https://old.example.com' });
    const cooling = poolEntry({ id: 'env:NVIDIA_API_KEY_2', label: 'NVIDIA_API_KEY_2', source: 'env', envVar: 'NVIDIA_API_KEY_2', auto: true, priority: 2, fingerprint: 'nvapi-…0003', cooldown: { reason: 'quota', until: '2030-01-01T10:00:00.000Z' } });
    api.getServiceCredentialPool.mockResolvedValue(poolOf([moved, cooling]));
    api.updateServiceCredentialPool.mockResolvedValue(poolOf([cooling, moved]));
    api.updateServiceCredentialPoolKey.mockResolvedValue(poolOf([{ ...moved, withheld: null }, cooling]));
    api.resetServiceCredentialPoolCooldowns.mockResolvedValue(poolOf([moved, { ...cooling, cooldown: null }]));
    renderTab('/ai/services/nvidia-nim');
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    expect(await within(card).findByText('Withheld: endpoint moved')).toBeInTheDocument();
    expect(within(card).getByText(/Cooling \(quota\) until/)).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: 'Move NVIDIA_API_KEY_2 up' }));
    await waitFor(() => expect(api.updateServiceCredentialPool).toHaveBeenCalledWith('nvidia-nim', { order: ['primary', 'env:NVIDIA_API_KEY_2', 'key-1'] }));

    fireEvent.click(await within(card).findByRole('button', { name: 'Re-bind to current endpoint Old host key nvapi-…0002' }));
    await waitFor(() => expect(api.updateServiceCredentialPoolKey).toHaveBeenCalledWith('nvidia-nim', 'key-1', { rebindOrigin: true }));

    fireEvent.click(await within(card).findByRole('button', { name: 'Reset cooldown NVIDIA_API_KEY_2' }));
    await waitFor(() => expect(api.resetServiceCredentialPoolCooldowns).toHaveBeenCalledWith('nvidia-nim', { credentialId: 'env:NVIDIA_API_KEY_2' }));
    await waitFor(() => expect(within(card).queryByText(/Cooling \(quota\)/)).not.toBeInTheDocument());
  });

  it('offers no pool on a local runtime', async () => {
    renderTab('/ai/services/ollama');
    const card = await screen.findByRole('article', { name: /Ollama/ });
    expect(within(card).queryByText(/Credential pool/)).not.toBeInTheDocument();
    expect(api.getServiceCredentialPool).not.toHaveBeenCalled();
  });

  it('deletes an unused instance and returns to the list', async () => {
    api.deleteProviderService.mockResolvedValue({ deleted: true });
    renderTab('/ai/services/nvidia-nim');
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    fireEvent.click(within(card).getByRole('button', { name: /Delete/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Delete service' }));
    await waitFor(() => expect(api.deleteProviderService).toHaveBeenCalledWith('nvidia-nim', { silent: true }));
    await waitFor(() => expect(screen.queryByRole('article', { name: /NVIDIA NIM/ })).not.toBeInTheDocument());
    expect(screen.getByTestId('location')).toHaveTextContent('/ai/services');
  });

  it.each(['Escape', 'Cancel'])('returns focus to Delete when the confirmation is dismissed with %s', async (how) => {
    renderTab('/ai/services/nvidia-nim');
    const card = await screen.findByRole('article', { name: /NVIDIA NIM/ });
    fireEvent.click(within(card).getByRole('button', { name: /Delete/ }));
    const row = within(card).getByRole('group', { name: /Confirm deleting/ });
    expect(document.activeElement).toBe(row);

    if (how === 'Escape') fireEvent.keyDown(row, { key: 'Escape' });
    else fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }));
    await act(async () => {});

    expect(document.activeElement).toBe(within(card).getByRole('button', { name: /Delete/ }));
  });

  it('bounces a deep link to an unknown service back to the list', async () => {
    renderTab('/ai/services/nope');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No service with id "nope"'));
    expect(screen.getByTestId('location')).toHaveTextContent('/ai/services');
  });

  it('groups mixed, local, subscription, and unknown definitions and counts each filter', async () => {
    const subscription = {
      id: 'uuid-claude', revision: 1, kind: 'subscription:claude', label: 'Claude', slug: 'claude-subscription', definitionId: 'claude-subscription',
      plan: 'free', enabled: true, credentialVia: 'cli-login', hasCredentials: false, credentialSource: 'cli', bindingCount: 0,
      readiness: 'ready', transports: {}, catalog: { state: 'unknown', models: [] },
      definition: { id: 'claude-subscription', label: 'Claude subscription', family: 'subscription', plans: ['subscription'] },
    };
    const legacy = {
      id: 'uuid-legacy', revision: 1, kind: 'custom', label: 'Hand-rolled', slug: 'hand-rolled', definitionId: null,
      plan: 'paid', enabled: true, credentialVia: 'stored', hasCredentials: false, credentialSource: 'none', bindingCount: 0,
      readiness: 'unknown-definition', transports: {}, catalog: { state: 'unknown', models: [] }, definition: null,
    };
    api.getProviderServices.mockResolvedValue({ services: [nvidia, { ...nvidia, id: 'uuid-nvidia-paid', slug: 'nvidia-nim-paid', plan: 'paid' }, ollama, subscription, legacy] });
    renderTab();

    const filters = await screen.findByRole('group', { name: 'Filter services by category' });
    expect(within(filters).getByRole('button', { name: /All/ })).toHaveTextContent('5');
    expect(within(filters).getByRole('button', { name: /Free \+ paid/ })).toHaveTextContent('2');
    expect(within(filters).getByRole('button', { name: /^Local/ })).toHaveTextContent('1');
    expect(within(filters).getByRole('button', { name: /Subscriptions/ })).toHaveTextContent('1');
    expect(within(filters).getByRole('button', { name: /Other\/legacy/ })).toHaveTextContent('1');
    expect(screen.getByText('Showing 5 services')).toBeInTheDocument();

    const paidCard = screen.getByRole('article', { name: /nvidia-nim-paid/ });
    expect(paidCard).toHaveTextContent('Free + paid');
    expect(paidCard).toHaveTextContent('paid');
    expect(screen.getByRole('article', { name: /Claude/ })).toHaveTextContent('Subscriptions');
    expect(screen.getByRole('article', { name: /Hand-rolled/ })).toHaveTextContent('Other/legacy');

    // A plan pill that only restates the category is dropped.
    const localCard = screen.getByRole('article', { name: /Ollama/ });
    expect(within(localCard).getByText('Local')).toBeInTheDocument();
    expect(within(localCard).queryByText('local')).not.toBeInTheDocument();
    expect(within(paidCard).getByText('paid')).toBeInTheDocument();

    fireEvent.click(within(filters).getByRole('button', { name: /Free \+ paid/ }));
    expect(screen.getByText('Showing 2 services in Free + paid')).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /Ollama/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(2);
  });

  it('searches and sorts within the selected category', async () => {
    const alpha = {
      ...ollama,
      id: 'uuid-alpha', revision: 1, label: 'Alpha Runtime', slug: 'alpha-runtime',
      readiness: 'needs-endpoint', catalog: { state: 'unknown', models: [] },
    };
    api.getProviderServices.mockResolvedValue({ services: [nvidia, ollama, alpha] });
    renderTab();
    const filters = await screen.findByRole('group', { name: 'Filter services by category' });
    fireEvent.click(within(filters).getByRole('button', { name: /^Local/ }));

    let articles = screen.getAllByRole('article');
    expect(articles[0]).toHaveTextContent('Alpha Runtime');
    expect(articles[1]).toHaveTextContent('Ollama');

    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'readiness' } });
    articles = screen.getAllByRole('article');
    expect(articles[0]).toHaveTextContent('Ollama');
    expect(articles[1]).toHaveTextContent('Alpha Runtime');

    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'presets' } });
    articles = screen.getAllByRole('article');
    expect(articles[0]).toHaveTextContent('Ollama');
    expect(articles[1]).toHaveTextContent('Alpha Runtime');

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'alpha-runtime' } });
    expect(screen.getByText('Showing 1 service in Local')).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: /Ollama/ })).not.toBeInTheDocument();
    expect(within(filters).getByRole('button', { name: /Free \+ paid/ })).toHaveTextContent('0');
  });

  it('starts a preset from a ready service and explains why the others cannot', async () => {
    const onCreatePreset = vi.fn();
    const switchedOff = { ...ollama, id: 'uuid-off', slug: 'ollama-off', label: 'Ollama Off', enabled: false, readiness: 'disabled' };
    const undefinedService = {
      ...nvidia, id: 'uuid-legacy', slug: 'hand-rolled', label: 'Hand-rolled', definition: null, readiness: 'unknown-definition', plan: 'paid',
    };
    api.getProviderServices.mockResolvedValue({ services: [nvidia, ollama, switchedOff, undefinedService] });
    renderTab('/ai/services', { onCreatePreset });

    const ready = await screen.findByRole('button', { name: 'Create preset from Ollama' });
    expect(ready).toBeEnabled();
    fireEvent.click(ready);
    expect(onCreatePreset).toHaveBeenCalledWith(expect.objectContaining({ slug: 'ollama' }));
    expect(api.refreshProviderServiceCatalog).not.toHaveBeenCalled();

    expect(screen.getByRole('button', { name: /Cannot create a preset from NVIDIA NIM: it needs a credential/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Cannot create a preset from Ollama Off: it is switched off/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Cannot create a preset from Hand-rolled: it has no definition to compose from/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Cannot create a preset from NVIDIA NIM/ }));
    expect(onCreatePreset).toHaveBeenCalledTimes(1);
  });

  it('shows a needs-trust recovery banner on an expanded openai-compatible card and explains disabled trust states', async () => {
    const customUntrusted = {
      id: 'uuid-custom-untrusted',
      revision: 1,
      kind: 'api',
      label: 'Custom Gateway',
      slug: 'custom-gateway',
      definitionId: 'openai-compatible',
      plan: 'paid',
      enabled: true,
      credentialVia: 'stored',
      hasCredentials: true,
      credentialSource: 'settings',
      bindingCount: 0,
      readiness: 'needs-trust',
      trustedEndpointOrigin: null,
      transports: { openai: { baseUrl: 'https://gateway.example.com/v1' } },
      catalog: { state: 'unknown', models: [] },
      definition: { id: 'openai-compatible', label: 'OpenAI-compatible endpoint', family: 'api-key', plans: ['free', 'paid'], catalogStrategy: 'probe', harnessOnly: null, keyUrl: null, envVars: [] },
    };
    api.getProviderServices.mockResolvedValue({ services: [customUntrusted] });
    renderTab('/ai/services/custom-gateway');

    const card = await screen.findByRole('article', { name: /Custom Gateway/ });
    expect(within(card).getByText(/Create preset is disabled until you trust this HTTPS origin below and click Save service/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /Cannot create a preset from Custom Gateway/ })).toBeDisabled();

    const trustCheckbox = () => within(card).getByRole('checkbox', { name: /Trust this HTTPS origin/ });
    expect(trustCheckbox()).toBeEnabled();
    expect(within(card).getByText('https://gateway.example.com')).toBeInTheDocument();

    const endpointInput = within(card).getByLabelText('openai endpoint');
    fireEvent.change(endpointInput, { target: { value: '' } });
    expect(trustCheckbox()).toBeDisabled();
    expect(trustCheckbox()).toHaveAccessibleDescription(/Enter an HTTPS endpoint URL first/);

    fireEvent.change(endpointInput, { target: { value: 'http://gateway.example.com/v1' } });
    expect(trustCheckbox()).toBeDisabled();
    expect(trustCheckbox()).toHaveAccessibleDescription(/Only HTTPS endpoints can be trusted/);

    fireEvent.change(endpointInput, { target: { value: 'https://user:pass@gateway.example.com/v1' } });
    expect(trustCheckbox()).toBeDisabled();
    expect(trustCheckbox()).toHaveAccessibleDescription(/Remove embedded credentials/);
  });

  it('clears trust and shows inline guidance when editing a trusted card to a new origin', async () => {
    const customTrusted = {
      id: 'uuid-custom-trusted',
      revision: 2,
      kind: 'api',
      label: 'Trusted Gateway',
      slug: 'trusted-gateway',
      definitionId: 'openai-compatible',
      plan: 'paid',
      enabled: true,
      credentialVia: 'stored',
      hasCredentials: true,
      credentialSource: 'settings',
      bindingCount: 0,
      readiness: 'ready',
      trustedEndpointOrigin: 'https://old.example.com',
      transports: { openai: { baseUrl: 'https://old.example.com/v1' } },
      catalog: { state: 'unknown', models: [] },
      definition: { id: 'openai-compatible', label: 'OpenAI-compatible endpoint', family: 'api-key', plans: ['free', 'paid'], catalogStrategy: 'probe', harnessOnly: null, keyUrl: null, envVars: [] },
    };
    api.getProviderServices.mockResolvedValue({ services: [customTrusted] });
    renderTab('/ai/services/trusted-gateway');

    const card = await screen.findByRole('article', { name: /Trusted Gateway/ });
    const endpointInput = within(card).getByLabelText('openai endpoint');
    const trustCheckbox = within(card).getByRole('checkbox', { name: /Trust this HTTPS origin/ });

    expect(trustCheckbox).toBeChecked();
    expect(within(card).queryByText(/Endpoint origin changed/)).not.toBeInTheDocument();

    // Same origin path change keeps trust checked and shows no origin-change notice.
    fireEvent.change(endpointInput, { target: { value: 'https://old.example.com/v2' } });
    expect(trustCheckbox).toBeChecked();
    expect(within(card).queryByText(/Endpoint origin changed/)).not.toBeInTheDocument();

    // Different origin clears trust and renders inline guidance about re-trusting and the stored key.
    fireEvent.change(endpointInput, { target: { value: 'https://new.example.com/v1' } });
    expect(trustCheckbox).not.toBeChecked();
    expect(within(card).getByText(/Endpoint origin changed from/)).toBeInTheDocument();
    expect(within(card).getByText(/trust was cleared/i)).toBeInTheDocument();
    expect(within(card).getByText(/replace or clear the stored API key/i)).toBeInTheDocument();
  });
});

describe('add service drawer', () => {
  const definitions = [
    { id: 'nvidia-nim', label: 'NVIDIA NIM', family: 'api-key', plans: ['free', 'paid'], catalogStrategy: 'probe', harnessOnly: null, keyUrl: 'https://build.nvidia.com', envVars: ['NVIDIA_API_KEY'], transports: { openai: { defaultBaseUrl: 'https://integrate.api.nvidia.com/v1' } } },
    { id: 'openai-compatible', label: 'OpenAI-compatible endpoint', family: 'api-key', plans: ['free', 'paid'], catalogStrategy: 'probe', harnessOnly: null, keyUrl: null, envVars: [], transports: { openai: { defaultBaseUrl: null } } },
    { id: 'lmstudio', label: 'LM Studio', family: 'local', plans: ['local'], catalogStrategy: 'daemon', harnessOnly: null, keyUrl: null, envVars: [], transports: { openai: { defaultBaseUrl: null } } },
    { id: 'claude-subscription', label: 'Claude subscription', family: 'subscription', plans: ['subscription'], catalogStrategy: 'harness', harnessOnly: 'claude', keyUrl: null, envVars: [], transports: {} },
  ];

  beforeEach(() => {
    api.getProviderServiceDefinitions.mockResolvedValue({ definitions });
  });

  it('walks definition → plan → credential and lands on the new card', async () => {
    api.createProviderService.mockResolvedValue({ service: { ...nvidia, id: 'uuid-2', slug: 'nvidia-nim-paid', label: 'NVIDIA paid', plan: 'paid', hasCredentials: true, credentialSource: 'settings', readiness: 'ready' } });
    renderTab('/ai/services/new');
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Service \*/), { target: { value: 'nvidia-nim' } });
    fireEvent.change(within(dialog).getByLabelText(/Plan \*/), { target: { value: 'paid' } });
    fireEvent.change(within(dialog).getByLabelText('API key'), { target: { value: 'nvapi-example' } });
    fireEvent.change(within(dialog).getByLabelText('Label'), { target: { value: 'NVIDIA paid' } });
    fireEvent.change(within(dialog).getByLabelText('Slug'), { target: { value: 'nvidia-nim-paid' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add service' }));
    await waitFor(() => expect(api.createProviderService).toHaveBeenCalledWith({
      definitionId: 'nvidia-nim',
      plan: 'paid',
      label: 'NVIDIA paid',
      slug: 'nvidia-nim-paid',
      transports: { openai: { baseUrl: 'https://integrate.api.nvidia.com/v1' } },
      credentialVia: 'stored',
      credentials: { apiKey: 'nvapi-example' },
    }, { silent: true }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/ai/services/nvidia-nim-paid'));
    expect(await screen.findByRole('article', { name: /NVIDIA paid/ })).toBeInTheDocument();
    expect(api.refreshProviderServiceCatalog).not.toHaveBeenCalled();
  });

  it('lets a bare OpenAI-compatible service store an optional API key when created', async () => {
    api.createProviderService.mockResolvedValue({
      service: {
        ...nvidia,
        id: 'uuid-openai-compatible',
        kind: 'api',
        label: 'OpenAI-compatible endpoint',
        slug: 'openai-compatible',
        definitionId: 'openai-compatible',
        hasCredentials: true,
        credentialSource: 'settings',
        readiness: 'ready',
        transports: { openai: { baseUrl: 'https://api.example.com/v1' } },
        definition: definitions.find((entry) => entry.id === 'openai-compatible'),
      },
    });
    renderTab('/ai/services/new');
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Service *'), { target: { value: 'openai-compatible' } });
    expect(within(dialog).getByLabelText(/API key \(optional\)/)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Read .* from the environment/)).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText(/openai endpoint/), { target: { value: 'https://api.example.com/v1' } });
    fireEvent.change(within(dialog).getByLabelText(/API key \(optional\)/), { target: { value: 'example-api-key' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Trust this HTTPS origin/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add service' }));

    await waitFor(() => expect(api.createProviderService).toHaveBeenCalledWith({
      definitionId: 'openai-compatible',
      plan: 'free',
      transports: { openai: { baseUrl: 'https://api.example.com/v1' } },
      credentialVia: 'stored',
      credentials: { apiKey: 'example-api-key' },
      trustCustomEndpoint: true,
    }, { silent: true }));
  });

  it('demands an endpoint for a local runtime that declares no default, and none for a subscription', async () => {
    renderTab('/ai/services/new');
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Service \*/), { target: { value: 'lmstudio' } });
    expect(within(dialog).getByLabelText(/openai endpoint \*/)).toBeRequired();
    expect(within(dialog).queryByLabelText('API key')).not.toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Service \*/), { target: { value: 'claude-subscription' } });
    expect(within(dialog).queryByLabelText(/endpoint/)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/Sign-in lives inside the claude program/)).toBeInTheDocument();
  });
});
