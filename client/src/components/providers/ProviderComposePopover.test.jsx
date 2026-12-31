import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { request } from '../../services/apiCore.js';
vi.mock('../../services/apiCore.js', () => ({ request: vi.fn() }));
import ProviderComposePopover from './ProviderComposePopover';

afterEach(cleanup);

const CATALOG = {
  harnesses: [
    { id: 'pi', label: 'Pi', modes: ['tui'], enabled: true, detected: true },
    { id: 'claude', label: 'Claude Code', modes: ['cli', 'tui'], enabled: true, detected: true },
  ],
  bootstraps: [{ slug: 'chatgpt', label: 'ChatGPT wrapper' }],
  loading: false,
  compatiblePairs: (harnessId) => (harnessId === 'pi'
    ? [{ slug: 'nvidia-nim-free', label: 'NVIDIA NIM', plan: 'free', enabled: true, credentialVia: 'stored', readiness: 'ready', catalog: { models: ['nvidia/example'] } }]
    : [{ slug: 'anthropic', label: 'Anthropic', plan: 'paid', enabled: true, credentialVia: 'bootstrap', readiness: 'needs-credential', catalog: { models: ['claude-sonnet'] } }]),
  methodsFor: (harnessId) => (harnessId === 'pi' ? ['tui'] : ['cli', 'tui']),
  modelsFor: (slug) => (slug === 'nvidia-nim-free' ? ['nvidia/example'] : slug === 'anthropic' ? ['claude-sonnet'] : []),
  effortLevelsFor: (harnessId) => (harnessId === 'pi' ? ['low', 'medium', 'high', 'xhigh', 'max'] : []),
  savePreset: vi.fn(),
};

const mocked = vi.hoisted(() => ({ useProviderCatalog: vi.fn() }));
vi.mock('../../hooks/useProviderCatalog.js', () => ({ default: mocked.useProviderCatalog }));

beforeEach(() => {
  mocked.useProviderCatalog.mockReturnValue(CATALOG);
  CATALOG.savePreset.mockReset();
  request.mockReset().mockResolvedValue({ options: [] });
});

// Composes down harness -> method -> service, asserting each select only
// appears once its predecessor is chosen (the narrowing the issue asks for).
async function composePiTui() {
  fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'pi' } });
  await waitFor(() => expect(screen.getByLabelText('Method')).toBeTruthy());
  fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'tui' } });
  await waitFor(() => expect(screen.getByLabelText('Service')).toBeTruthy());
  fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'nvidia-nim-free' } });
}

describe('ProviderComposePopover', () => {
  it('offers a configured Splash instance without an existing provider and saves a CLI + TUI preset', async () => {
    const model = `local-gguf-${'b'.repeat(64)}`;
    request.mockResolvedValue({ supported: true, installed: true, primaryModel: 'inkling2-mini', companionSupported: true,
      slots: [{ name: 'Writing', model, modelLabel: 'Local BF16', port: 8010, state: 'running', servedModel: model }] });
    CATALOG.savePreset.mockResolvedValue({ id: 'writing' });
    render(<ProviderComposePopover open useOnce={false} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'both' } });
    const choice = await screen.findByRole('option', { name: /Writing.*8010/ });
    expect(screen.getByRole('option', { name: /Glimmer.*8004/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /primary.*8001/ })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: choice.value } });
    expect(screen.getByLabelText('Model')).toHaveTextContent('Local BF16');
    expect(screen.queryByLabelText(/Credential bootstrap/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save as preset…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save' }));
    await waitFor(() => expect(CATALOG.savePreset).toHaveBeenCalledWith({
      harnessId: 'claude', method: 'cli', bothModes: true, splashPort: 8010, model, effort: null, name: undefined,
    }));
  });
  it('keeps paired mode available on ordinary services and excludes local targets from incompatible harnesses', async () => {
    request.mockResolvedValue({ supported: true, installed: true, slots: [{ name: 'Writing', port: 8010, model: 'inkling2-mini', state: 'stopped' }] });
    mocked.useProviderCatalog.mockReturnValue({ ...CATALOG, methodsFor: () => ['cli', 'tui'] });
    render(<ProviderComposePopover open useOnce={false} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'pi' } });
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'both' } });
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'nvidia-nim-free' } });
    expect(screen.queryByRole('option', { name: /Writing/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save as preset…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save' }));
    await waitFor(() => expect(CATALOG.savePreset).toHaveBeenCalledWith(expect.objectContaining({ compositeId: 'pi.cli@nvidia-nim-free', bothModes: true })));
  });
  it('offers an inline retry instead of an empty harness picker after a catalog failure', () => {
    const retry = vi.fn();
    mocked.useProviderCatalog.mockReturnValue({ ...CATALOG, error: new Error('offline'), retry });
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    expect(screen.getByRole('alert').textContent).toContain('Provider catalog could not be loaded');
    expect(screen.queryByLabelText('Harness')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('carries the server-advertised speed through a composed Codex selection', async () => {
    mocked.useProviderCatalog.mockReturnValue({ ...CATALOG,
      harnesses: [{ id: 'codex', label: 'Codex', enabled: true, detected: true, modes: ['cli'], executionOptionKeys: ['serviceTier'] }],
      methodsFor: () => ['cli'],
      compatiblePairs: () => [{ slug: 'chatgpt', label: 'ChatGPT', enabled: true, readiness: 'ready' }],
      modelsFor: () => ['alpha'], effortLevelsFor: () => [],
    });
    request.mockResolvedValue({ options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }] });
    const onCompose = vi.fn();
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={onCompose} />);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
    });
    await act(async () => { fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'cli' } }); });
    await act(async () => { fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'chatgpt' } }); });
    fireEvent.change(await screen.findByLabelText('Speed'), { target: { value: 'fast' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use once' }));
    expect(onCompose).toHaveBeenCalledWith('codex.cli@chatgpt', expect.objectContaining({ executionOptions: { serviceTier: 'fast' } }));
  });

  it('clears execution options whenever the selection context changes', async () => {
    mocked.useProviderCatalog.mockReturnValue({ ...CATALOG,
      harnesses: [
        { id: 'codex', label: 'Codex', enabled: true, detected: true, modes: ['cli'], executionOptionKeys: ['serviceTier'] },
        { id: 'claude', label: 'Claude Code', enabled: true, detected: true, modes: ['cli', 'tui'] },
      ],
      methodsFor: (id) => (id === 'codex' ? ['cli'] : ['cli', 'tui']),
      compatiblePairs: (id) => (id === 'codex'
        ? [{ slug: 'chatgpt', label: 'ChatGPT', enabled: true, readiness: 'ready' }, { slug: 'other', label: 'Other', enabled: true, readiness: 'ready' }]
        : [{ slug: 'anthropic', label: 'Anthropic', enabled: true, readiness: 'ready' }]),
      modelsFor: (slug) => slug === 'chatgpt' ? ['alpha', 'beta'] : ['claude-sonnet'],
      effortLevelsFor: () => [],
    });
    request.mockResolvedValue({ options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }] });
    const { rerender } = render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    const selectFast = async () => {
      fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
      fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'cli' } });
      fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'chatgpt' } });
      fireEvent.change(await screen.findByLabelText('Speed'), { target: { value: 'fast' } });
    };
    await selectFast();
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    expect(screen.queryByLabelText('Speed')).toBeNull();
    await selectFast();
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'tui' } });
    expect(screen.queryByLabelText('Speed')).toBeNull();
    await selectFast();
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    expect(screen.queryByLabelText('Speed')).toBeNull();
    await selectFast();
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'other' } });
    expect(screen.getByLabelText('Speed')).toHaveValue('');
    await selectFast();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'alpha' } });
    expect(screen.getByLabelText('Speed')).toHaveValue('');
    rerender(<ProviderComposePopover open={false} onClose={vi.fn()} onCompose={vi.fn()} />);
  });

  it('explains when a required bootstrap is unavailable or cannot be used', async () => {
    mocked.useProviderCatalog.mockReturnValue({ ...CATALOG, bootstraps: [] });
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    fireEvent.change(await screen.findByLabelText('Method'), { target: { value: 'cli' } });
    fireEvent.change(await screen.findByLabelText('Service'), { target: { value: 'anthropic' } });
    expect(screen.getByRole('status').textContent).toMatch(/No credential bootstrap app is configured/);
    expect(screen.getByRole('button', { name: 'Use once' })).toBeDisabled();

    cleanup();
    mocked.useProviderCatalog.mockReturnValue({ ...CATALOG, methodsFor: () => ['api'] });
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    fireEvent.change(await screen.findByLabelText('Method'), { target: { value: 'api' } });
    fireEvent.change(await screen.findByLabelText('Service'), { target: { value: 'anthropic' } });
    expect(screen.getByRole('status').textContent).toMatch(/only available with CLI or TUI/);
  });

  it('alphabetizes custom-combination model options by displayed name', async () => {
    const models = Object.freeze(['Zulu', { id: 'z-id', name: 'alpha' }, 'Beta']);
    mocked.useProviderCatalog.mockReturnValue({ ...CATALOG, modelsFor: () => models });
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    await composePiTui();
    expect([...screen.getByLabelText('Model').options].map(option => option.textContent))
      .toEqual(['Default model', 'alpha', 'Beta', 'Zulu']);
  });

  it('renders nothing while closed', () => {
    const { container } = render(<ProviderComposePopover open={false} onClose={vi.fn()} onCompose={vi.fn()} />);
    expect(container.textContent).toBe('');
  });

  it('renders the dialog panel on an opaque card surface, so page content cannot bleed through', () => {
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toMatch('bg-port-card');
  });

  it('renders only the Harness select until a harness is chosen, then narrows step by step', async () => {
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    expect(screen.getByLabelText('Harness')).toBeTruthy();
    expect(screen.queryByLabelText('Method')).toBeNull();
    expect(screen.queryByLabelText('Service')).toBeNull();

    await composePiTui();
    expect(screen.getByLabelText('Model')).toBeTruthy();
    expect(screen.getByLabelText('Thinking effort')).toBeTruthy();
  });

  it('emits the composed composite id on "Use once" and closes', async () => {
    const onCompose = vi.fn();
    const onClose = vi.fn();
    render(<ProviderComposePopover open onClose={onClose} onCompose={onCompose} />);
    await composePiTui();

    fireEvent.click(screen.getByRole('button', { name: 'Use once' }));
    expect(onCompose).toHaveBeenCalledWith('pi.tui@nvidia-nim-free', { model: '', effort: '' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('includes the picked model and effort in the emitted composite', async () => {
    const onCompose = vi.fn();
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={onCompose} />);
    await composePiTui();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'nvidia/example' } });
    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'high' } });

    fireEvent.click(screen.getByRole('button', { name: 'Use once' }));
    expect(onCompose).toHaveBeenCalledWith('pi.tui@nvidia-nim-free', { model: 'nvidia/example', effort: 'high' });
  });

  it('clearing the method resets the now-hidden service/model/effort rather than leaving them orphaned', async () => {
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    await composePiTui();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'nvidia/example' } });

    // Method select's blank option clears back to "Choose a method…", which
    // hides Service (gated on harnessId && method) — but Model/Thinking effort
    // are gated on serviceSlug alone, so a stale serviceSlug would leave them
    // rendered with a selection for a service the user can no longer see.
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: '' } });
    expect(screen.queryByLabelText('Service')).toBeNull();
    expect(screen.queryByLabelText('Model')).toBeNull();
    expect(screen.queryByLabelText('Thinking effort')).toBeNull();
  });

  it('clears a stale effort when a newly-picked model no longer offers it', async () => {
    const onCompose = vi.fn();
    // Give this harness+service a model whose effort ladder narrows to []
    // when picked, so the previously-selected 'max' has nowhere to live.
    mocked.useProviderCatalog.mockReturnValue({
      ...CATALOG,
      compatiblePairs: () => [{ slug: 'nvidia-nim-free', label: 'NVIDIA NIM', plan: 'free', enabled: true, credentialVia: 'stored', readiness: 'ready', catalog: { models: ['nvidia/example', 'tierless-model'] } }],
      modelsFor: () => ['nvidia/example', 'tierless-model'],
      effortLevelsFor: (_harnessId, model) => (model === 'tierless-model' ? [] : ['low', 'medium', 'high', 'xhigh', 'max']),
    });
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={onCompose} />);
    await composePiTui();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'nvidia/example' } });
    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'max' } });

    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'tierless-model' } });
    expect(screen.queryByLabelText('Thinking effort')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Use once' }));
    expect(onCompose).toHaveBeenCalledWith('pi.tui@nvidia-nim-free', { model: 'tierless-model', effort: '' });
  });

  // Through the real catalog lookups: the popover must show exactly the service-scoped rungs.
  it('offers the composed service\'s rungs for each model', async () => {
    const { default: useRealCatalog, __resetProviderCatalogCache } = await vi.importActual('../../hooks/useProviderCatalog.js');
    __resetProviderCatalogCache();
    mocked.useProviderCatalog.mockImplementation(useRealCatalog);
    const models = ['gemini-3.8-flash', 'claude-sonnet-4-6', 'gemini-3.1-pro', 'gemini-4'];
    request.mockImplementation(async (path) => (path.startsWith('/providers/catalog') ? {
      harnesses: [{ id: 'opencode', label: 'OpenCode', modes: ['cli'], enabled: true }],
      services: [{ slug: 'gateway', label: 'Gateway', enabled: true, readiness: 'ready', catalog: { models } }],
      compatibility: { opencode: ['gateway'] },
      effortLevels: { opencode: null },
      effortLevelsByModel: { opencode: {} },
      effortLevelsByService: { opencode: { gateway: { default: ['low', 'medium', 'high'], byModel: {
        'claude-sonnet-4-6': null, 'gemini-3.1-pro': ['high'], 'gemini-4': ['low', 'xhigh'],
      } } } },
    } : { options: [], slots: [] }));
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    await screen.findByRole('option', { name: 'OpenCode' });
    // Choosing a harness starts the Splash instance read; settle it here.
    await act(async () => { fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'opencode' } }); });
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'cli' } });
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'gateway' } });
    const rungs = () => [...screen.getByLabelText('Thinking effort').options].slice(1).map((option) => option.value);
    const pickModel = (value) => fireEvent.change(screen.getByLabelText('Model'), { target: { value } });
    expect(rungs()).toEqual(['low', 'medium', 'high']);
    pickModel('gemini-3.1-pro');
    expect(rungs()).toEqual(['high']);
    pickModel('gemini-4');
    expect(rungs()).toEqual(['low', 'xhigh']);
    fireEvent.change(screen.getByLabelText('Thinking effort'), { target: { value: 'xhigh' } });
    pickModel('claude-sonnet-4-6');
    expect(screen.queryByLabelText('Thinking effort')).toBeNull();
    pickModel('gemini-3.8-flash');
    expect(screen.getByLabelText('Thinking effort')).toHaveValue('');
  });

  it('disables "Use once" until harness, method and service are all chosen', () => {
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Use once' })).toBeDisabled();
  });

  it('requires a credential bootstrap for a service that authenticates via one, and appends its slug', async () => {
    const onCompose = vi.fn();
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={onCompose} />);
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    await waitFor(() => expect(screen.getByLabelText('Method')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'cli' } });
    await waitFor(() => expect(screen.getByLabelText('Service')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'anthropic' } });

    const useOnce = screen.getByRole('button', { name: 'Use once' });
    expect(useOnce).toBeDisabled();
    expect(screen.getByLabelText(/Credential bootstrap \(required\)/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Credential bootstrap/), { target: { value: 'chatgpt' } });
    expect(useOnce).not.toBeDisabled();
    fireEvent.click(useOnce);
    expect(onCompose).toHaveBeenCalledWith('claude.cli@anthropic+chatgpt', { model: '', effort: '' });
  });

  it('offers the bootstrap select as OPTIONAL for a service that stores its own credential', async () => {
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    await composePiTui();
    // nvidia-nim-free's credentialVia is 'stored', not 'bootstrap': the select
    // still renders (method is tui and a bootstrap app is configured) but is
    // never marked required, unlike the anthropic/credentialVia:'bootstrap' case.
    expect(screen.getByLabelText('Credential bootstrap')).toBeTruthy();
    expect(screen.queryByText(/required/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Use once' })).not.toBeDisabled();
  });

  it('restricts harnesses and methods to allowedMethods (caller mode policy)', () => {
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} allowedMethods={['tui']} />);
    const harnessSelect = screen.getByLabelText('Harness');
    const optionLabels = Array.from(harnessSelect.querySelectorAll('option')).map((o) => o.textContent);
    // Both fixture harnesses support tui, so both remain offered.
    expect(optionLabels).toEqual(expect.arrayContaining(['Pi', 'Claude Code']));
  });

  it('saves the composed combination as a preset and reports it to the caller', async () => {
    CATALOG.savePreset.mockResolvedValue({ id: 'pi-tui-nvidia-nim-free' });
    const onPresetSaved = vi.fn();
    const onClose = vi.fn();
    render(<ProviderComposePopover open onClose={onClose} onCompose={vi.fn()} onPresetSaved={onPresetSaved} />);
    await composePiTui();

    fireEvent.click(screen.getByRole('button', { name: 'Save as preset…' }));
    expect(screen.getByLabelText('Preset name')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'My Pi NIM' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm save' }));
    });

    expect(CATALOG.savePreset).toHaveBeenCalledWith({
      compositeId: 'pi.tui@nvidia-nim-free', name: 'My Pi NIM', model: null, effort: null,
    });
    expect(onPresetSaved).toHaveBeenCalledWith({ id: 'pi-tui-nvidia-nim-free' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('offers only enabled services from the compatible pair list', async () => {
    mocked.useProviderCatalog.mockReturnValue({
      ...CATALOG,
      compatiblePairs: () => [
        { slug: 'nvidia-nim-free', label: 'NVIDIA NIM', enabled: true, credentialVia: 'stored', readiness: 'ready', catalog: { models: [] } },
        { slug: 'off', label: 'Switched off', enabled: false, credentialVia: 'stored', readiness: 'disabled', catalog: { models: [] } },
      ],
    });
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'pi' } });
    fireEvent.change(await screen.findByLabelText('Method'), { target: { value: 'tui' } });
    const labels = Array.from((await screen.findByLabelText('Service')).querySelectorAll('option')).map((option) => option.textContent);
    expect(labels).toContain('NVIDIA NIM');
    expect(labels).not.toContain('Switched off');
  });

  it('restores a service seed after a compatible harness and method, and leaves an incompatible one unselected', async () => {
    const initial = { serviceSlug: 'nvidia-nim-free' };
    render(<ProviderComposePopover open initial={initial} onClose={vi.fn()} onCompose={vi.fn()} />);
    expect(screen.queryByLabelText('Model')).toBeNull();

    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'pi' } });
    expect(screen.queryByLabelText('Service')).toBeNull();
    fireEvent.change(await screen.findByLabelText('Method'), { target: { value: 'tui' } });
    expect(await screen.findByLabelText('Service')).toHaveValue('nvidia-nim-free');

    // Clearing the method hides the seeded service's model; choosing it again
    // puts the same service back.
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: '' } });
    expect(screen.queryByLabelText('Model')).toBeNull();
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'tui' } });
    expect(screen.getByLabelText('Service')).toHaveValue('nvidia-nim-free');

    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    fireEvent.change(await screen.findByLabelText('Method'), { target: { value: 'cli' } });
    expect(screen.getByLabelText('Service')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: 'anthropic' } });
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'tui' } });
    expect(screen.getByLabelText('Service')).toHaveValue('anthropic');
  });

  it('resets its fields every time it is reopened', async () => {
    const { rerender } = render(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    await composePiTui();
    expect(screen.getByLabelText('Service')).toHaveValue('nvidia-nim-free');

    rerender(<ProviderComposePopover open={false} onClose={vi.fn()} onCompose={vi.fn()} />);
    rerender(<ProviderComposePopover open onClose={vi.fn()} onCompose={vi.fn()} />);
    expect(screen.getByLabelText('Harness')).toHaveValue('');
    expect(screen.queryByLabelText('Method')).toBeNull();
  });

  it('defaults from Splash to the first enabled Splash-compatible harness and valid method without a disabled placeholder', async () => {
    request.mockResolvedValue({
      supported: true,
      installed: true,
      slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'qwen4-35b-a3b' }],
    });
    mocked.useProviderCatalog.mockReturnValue({
      ...CATALOG,
      harnesses: [
        { id: 'pi', label: 'Pi', modes: ['tui'], enabled: true, detected: true },
        { id: 'claude', label: 'Claude Code', modes: ['cli', 'tui'], enabled: false, detected: true },
        { id: 'opencode', label: 'OpenCode', modes: ['tui', 'cli'], enabled: true, detected: true },
      ],
      methodsFor: (id) => (id === 'opencode' ? ['tui', 'cli'] : ['cli', 'tui']),
    });
    render(
      <ProviderComposePopover
        open
        useOnce={false}
        initial={{ splashPort: 8010, model: 'qwen4-35b-a3b' }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('Harness')).toHaveValue('opencode');
    expect(screen.getByLabelText('Method')).toHaveValue('tui');
    expect(screen.queryByRole('option', { name: 'Choose an enabled harness…' })).toBeNull();
    expect(await screen.findByLabelText('Model')).toHaveTextContent('Qwen4-35B-A3B');
  });

  it('exposes compatible Splash instances in useOnce mode and emits splash-<port> compositeId', async () => {
    request.mockResolvedValue({
      supported: true,
      installed: true,
      slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'qwen4-35b-a3b' }],
    });
    const onCompose = vi.fn();
    render(<ProviderComposePopover open onClose={vi.fn()} onCompose={onCompose} />);
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    fireEvent.change(await screen.findByLabelText('Method'), { target: { value: 'cli' } });
    const option = await screen.findByRole('option', { name: /Writing.*8010/ });
    fireEvent.change(screen.getByLabelText('Service'), { target: { value: option.value } });
    fireEvent.click(screen.getByRole('button', { name: 'Use once' }));
    expect(onCompose).toHaveBeenCalledWith('claude.cli@splash-8010', expect.objectContaining({ model: 'qwen4-35b-a3b' }));
  });

  it('shows exact Splash blocker reasons for active operations and mismatched models', async () => {
    request.mockResolvedValue({
      supported: true,
      installed: true,
      operation: { action: 'prepare', message: 'downloading weights' },
      slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'qwen4-35b-a3b' }],
    });
    const { rerender } = render(
      <ProviderComposePopover
        open
        useOnce={false}
        initial={{ splashPort: 8010, model: 'qwen4-35b-a3b' }}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText(/Splash prepare operation is in progress/i)).toBeTruthy();

    request.mockResolvedValue({
      supported: true,
      installed: true,
      slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'other-model' }],
    });
    rerender(<ProviderComposePopover open={false} useOnce={false} onClose={vi.fn()} />);
    rerender(
      <ProviderComposePopover
        open
        useOnce={false}
        initial={{ splashPort: 8010, model: 'qwen4-35b-a3b' }}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText(/currently serving other-model/i)).toBeTruthy();
  });

  it('enforces allowedMethods and stays controlled when switching harnesses on a Splash selection', async () => {
    request.mockResolvedValue({
      supported: true,
      installed: true,
      slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'qwen4-35b-a3b' }],
    });
    mocked.useProviderCatalog.mockReturnValue({
      ...CATALOG,
      harnesses: [
        { id: 'opencode', label: 'OpenCode', modes: ['api'], enabled: true, detected: true },
        { id: 'claude', label: 'Claude Code', modes: ['cli', 'tui'], enabled: true, detected: true },
        { id: 'codex', label: 'Codex', modes: ['api'], enabled: true, detected: true },
      ],
      methodsFor: (id) => (id === 'opencode' ? ['api'] : id === 'claude' ? ['cli', 'tui'] : ['cli']),
    });
    render(
      <ProviderComposePopover
        open
        useOnce={false}
        allowedMethods={['tui', 'api']}
        initial={{ splashPort: 8010, model: 'qwen4-35b-a3b' }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('Harness')).toHaveValue('opencode');
    expect(screen.getByLabelText('Method')).toHaveValue('api');
    await screen.findByLabelText('Model');

    // Claude lists ['cli', 'tui'], so falling back without allowedMethods would pick disallowed 'cli'.
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'claude' } });
    expect(screen.getByLabelText('Method')).toHaveValue('tui');

    // Codex has no allowed methods (['cli'] vs ['tui', 'api']), so Method stays controlled as ''.
    fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
    expect(screen.getByLabelText('Method')).toHaveValue('');
  });

  it('does not render ExecutionOptionsSelect for local Splash targets even on harnesses with executionOptionKeys', async () => {
    mocked.useProviderCatalog.mockReturnValue({
      ...CATALOG,
      harnesses: [{ id: 'codex', label: 'Codex', enabled: true, detected: true, modes: ['cli'], executionOptionKeys: ['serviceTier'] }],
      methodsFor: () => ['cli'],
      compatiblePairs: () => [],
      modelsFor: () => [],
      effortLevelsFor: () => [],
    });
    request.mockImplementation(async (path) => (path.includes('splash')
      ? {
          supported: true,
          installed: true,
          slots: [{ name: 'Writing', port: 8010, model: 'qwen4-35b-a3b', state: 'running', servedModel: 'qwen4-35b-a3b' }],
        }
      : { options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }] }));
    render(
      <ProviderComposePopover
        open
        useOnce={false}
        initial={{ splashPort: 8010, model: 'qwen4-35b-a3b' }}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByLabelText('Model')).toHaveTextContent('Qwen4-35B-A3B');
    expect(screen.queryByLabelText('Speed')).toBeNull();
  });
});
