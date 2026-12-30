import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { request } from '../../services/apiCore.js';

const api = vi.hoisted(() => ({
  createProvider: vi.fn(),
  updateProvider: vi.fn(),
  deriveProviderPreset: vi.fn(),
}));

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('../../services/apiProviders.js', () => ({
  createProvider: api.createProvider,
  updateProvider: api.updateProvider,
  deriveProviderPreset: api.deriveProviderPreset,
}));
vi.mock('../../services/apiCore.js', () => ({ request: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));

import ProviderForm from './ProviderForm';

// Mounting the form on its own is the point of the extraction: the page-level
// suite has to stand up API + socket wiring to reach a single input, so the
// tab-state invariants below were previously unreachable in isolation.
const renderForm = (props = {}) => render(
  <MemoryRouter initialEntries={['/ai/new']}>
    <ProviderForm onClose={vi.fn()} onSave={vi.fn()} onEditProvider={vi.fn()} {...props} />
  </MemoryRouter>
);

const switchTab = (name) => fireEvent.click(screen.getByRole('tab', { name }));

describe('ProviderForm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.createProvider.mockResolvedValue({});
    api.updateProvider.mockResolvedValue({});
    request.mockResolvedValue({ options: [{ key: 'serviceTier', label: 'Speed', values: ['standard', 'fast'] }] });
  });

  it('closes on Escape once connection edits have been reverted', () => {
    const onClose = vi.fn();
    renderForm({ onClose, provider: { id: 'example', name: 'Example', type: 'cli', command: 'example' } });
    const name = screen.getByLabelText('Name *');

    fireEvent.change(name, { target: { value: 'Edited name' } });
    fireEvent.keyDown(name, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(name, { target: { value: 'Example' } });
    fireEvent.keyDown(name, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // #25904: the hint offers the newer model of the same family and changes nothing until clicked.
  it('offers a newer model of the same family for an old tier pin and applies it on click', async () => {
    renderForm({ provider: {
      id: 'example', name: 'Example', type: 'cli', command: 'example',
      models: ['claude-opus-4-8', 'claude-opus-5-6', 'claude-haiku-4-5-20251001', 'claude-sonnet-5'],
      heavyModel: 'claude-opus-4-8', mediumModel: 'claude-sonnet-5', lightModel: 'claude-haiku-4-5-20251001',
    } });
    await act(async () => { switchTab('Models'); });
    expect(screen.getAllByText(/is newer than this pin/)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Use claude-opus-5-6 for Heavy (powerful)' }));
    expect(screen.queryByText(/is newer than this pin/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    expect(api.updateProvider.mock.calls[0][1]).toMatchObject({ heavyModel: 'claude-opus-5-6', mediumModel: 'claude-sonnet-5' });
  });

  it('binds every label to a form control and steps headings from the drawer title without skipping', async () => {
    renderForm({ provider: { id: 'codex', name: 'Codex', type: 'cli', command: 'codex', endpoint: 'https://api.example.com/v1' } });
    const expectLabelsBound = () => {
      for (const label of document.querySelectorAll('label[for]')) {
        expect(document.getElementById(label.htmlFor)?.matches('input,select,textarea'), label.textContent).toBe(true);
      }
    };
    expectLabelsBound();
    expect(screen.getByRole('group', { name: 'Codex user config' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Type *'), { target: { value: 'api' } });
    expect(screen.getByRole('group', { name: 'Custom endpoint' })).toBeInTheDocument();
    expectLabelsBound();

    for (const [tab, heading] of [['Models', 'Model Tier Overrides'], ['Generation', 'Context Window']]) {
      await act(async () => { switchTab(tab); });
      expect(screen.getByRole('heading', { name: heading, level: 3 })).toBeInTheDocument();
      expect(screen.queryAllByRole('heading', { level: 4 })).toHaveLength(0);
      expectLabelsBound();
    }
  });

  describe('unsaved edits', () => {
    const example = { id: 'example', name: 'Example', type: 'cli', command: 'example' };
    const dirty = () => fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Edited name' } });

    it('closes a clean form immediately from x and Cancel', () => {
      const onClose = vi.fn();
      renderForm({ onClose, provider: example });
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByRole('button', { name: /close/i }));
      expect(onClose).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['Cancel', () => screen.getByRole('button', { name: 'Cancel' })],
      ['the drawer x', () => screen.getByRole('button', { name: /close/i })],
    ])('asks before %s discards edits', (_name, control) => {
      const onClose = vi.fn();
      renderForm({ onClose, provider: example });
      dirty();
      fireEvent.click(control());
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText('Discard unsaved provider changes?')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.queryByText('Discard unsaved provider changes?')).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();

      fireEvent.click(control());
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('dismisses the discard question with Escape and keeps the drawer open', async () => {
      const onClose = vi.fn();
      renderForm({ onClose, provider: example });
      dirty();
      const name = screen.getByLabelText('Name *');
      name.focus();
      fireEvent.keyDown(name, { key: 'Escape' });
      const row = screen.getByRole('group', { name: 'Discard unsaved provider changes' });
      expect(document.activeElement).toBe(row);
      fireEvent.keyDown(row, { key: 'Escape' });
      await act(async () => {});
      expect(screen.queryByRole('group', { name: 'Discard unsaved provider changes' })).not.toBeInTheDocument();
      expect(document.activeElement).toBe(screen.getByLabelText('Name *'));
      expect(onClose).not.toHaveBeenCalled();
    });

    it('asks on Escape instead of closing a dirty form', () => {
      const onClose = vi.fn();
      renderForm({ onClose, provider: example });
      dirty();
      fireEvent.keyDown(screen.getByLabelText('Name *'), { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText('Discard unsaved provider changes?')).toBeInTheDocument();
    });

    it('parks router navigation behind the discard confirm', async () => {
      const router = createMemoryRouter([
        { path: '/ai/edit/example', element: <ProviderForm provider={example} onClose={vi.fn()} onSave={vi.fn()} onEditProvider={vi.fn()} /> },
        { path: '/elsewhere', element: <div>Elsewhere</div> },
      ], { initialEntries: ['/ai/edit/example'] });
      render(<RouterProvider router={router} />);
      dirty();
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(screen.getByText('Discard your unsaved provider changes and leave?')).toBeInTheDocument();
      expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await screen.findByText('Elsewhere');
    });
  });

  it('protects a draft environment variable after switching tabs', () => {
    const onClose = vi.fn();
    renderForm({ onClose });
    switchTab('Environment');
    fireEvent.change(screen.getByLabelText('New environment variable name'), { target: { value: 'EXAMPLE' } });
    switchTab('Connection');

    fireEvent.keyDown(screen.getByLabelText('Name *'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sends one save for a repeated click and stays open when that save fails', async () => {
    let fail;
    api.updateProvider.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    const onSave = vi.fn();
    const onClose = vi.fn();
    renderForm({ onSave, onClose, provider: { id: 'example', name: 'Example', type: 'cli', command: 'example' } });
    const save = screen.getByRole('button', { name: 'Save' });
    act(() => {
      fireEvent.submit(save.form);
      fireEvent.submit(save.form);
    });
    expect(save).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('Name *'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { fail(new Error('offline')); });
    expect(api.updateProvider).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
    expect(save).toBeEnabled();
    fireEvent.keyDown(screen.getByLabelText('Name *'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('requires saved connection settings before offering execution capabilities and keeps old defaults clearable', async () => {
    renderForm({ provider: {
      id: 'example-codex', name: 'Example Codex', type: 'cli', command: 'codex',
      codexAuthMode: 'chatgpt', defaultModel: 'example-model',
      executionOptionKeys: ['serviceTier'], executionOptions: { serviceTier: 'fast' },
    } });
    switchTab('Models');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Fast' })).toBeInTheDocument());
    switchTab('Connection');
    fireEvent.change(screen.getByLabelText('Codex authentication'), { target: { value: 'api' } });
    request.mockClear();
    await act(async () => { switchTab('Models'); });

    expect(screen.getByText('Save connection changes before refreshing execution capabilities.')).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Fast' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'fast (unsupported)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Refresh capabilities' })).toBeDisabled();
    expect(request).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: '' } });
    expect(screen.getByRole('option', { name: 'Inherit / default' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Update Provider|Save/i }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('example-codex', expect.objectContaining({
      codexAuthMode: 'api', executionOptions: {},
    })));
  });

  it('renders every editor tab', () => {
    renderForm();
    for (const label of ['Connection', 'Models', 'Generation', 'Environment']) {
      expect(screen.getByRole('tab', { name: label })).toBeInTheDocument();
    }
  });

  it('offers and saves low-priority continuation only for a Claude TUI provider', async () => {
    renderForm({ provider: {
      id: 'claude-code-tui',
      name: 'Claude Code TUI',
      type: 'tui',
      command: 'claude',
      lowPriorityOnUsageLimit: false,
    } });

    const toggle = screen.getByRole('checkbox', { name: /Continue with Claude Code's \/low-priority mode/ });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: /Update Provider|Save/i }));

    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith(
      'claude-code-tui', expect.objectContaining({ lowPriorityOnUsageLimit: true }),
    ));
  });

  it('does not offer Claude low-priority continuation for headless or non-Claude providers', () => {
    const { unmount } = renderForm({ provider: {
      id: 'claude-code-cli', name: 'Claude Code CLI', type: 'cli', command: 'claude',
    } });
    expect(screen.queryByRole('checkbox', { name: /low-priority mode/ })).not.toBeInTheDocument();
    unmount();

    renderForm({ provider: {
      id: 'codex-tui', name: 'Codex TUI', type: 'tui', command: 'codex',
    } });
    expect(screen.queryByRole('checkbox', { name: /low-priority mode/ })).not.toBeInTheDocument();
  });

  // The Drawer body remounts per tab (key={currentTab}), so any field state left
  // inside a panel would be wiped on a tab switch. All of it is hoisted into the
  // form component above the Drawer — this is the regression guard for that.
  it('keeps entered values when a tab switch unmounts their fields', () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Example Provider' } });

    switchTab('Generation');
    expect(screen.queryByLabelText('Name *')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Planning Window'), { target: { value: '8192' } });

    switchTab('Connection');
    expect(screen.getByLabelText('Name *')).toHaveValue('Example Provider');

    switchTab('Generation');
    expect(screen.getByLabelText('Planning Window')).toHaveValue(8192);
  });

  // A number input on an unmounted tab is never validated by the browser, so
  // submit re-checks the ranges itself, jumps to the offending tab, and toasts.
  it('blocks submit on an out-of-range numeric field and reveals the tab that owns it', async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Example Provider' } });
    fireEvent.change(screen.getByLabelText('Command *'), { target: { value: 'echo' } });

    switchTab('Generation');
    fireEvent.change(screen.getByLabelText('Planning Window'), { target: { value: '10' } });

    switchTab('Connection');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Planning Window must be between 512 and 2,097,152 tokens');
    });
    expect(api.createProvider).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Planning Window')).toBeInTheDocument();
  });
  it('saves an Ultra mapping after switching away from the Models tab', async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Example Provider' } });
    fireEvent.change(screen.getByLabelText('Command *'), { target: { value: 'example-cli' } });
    switchTab('Models');
    fireEvent.change(screen.getByLabelText('Ultra (frontier)'), { target: { value: 'frontier-model' } });
    switchTab('Connection');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.createProvider).toHaveBeenCalledWith(expect.objectContaining({ ultraModel: 'frontier-model' })));
  });

  it.each(['cli', 'tui'])('searches and saves a listed default model for a %s preset', async (type) => {
    const user = userEvent.setup();
    renderForm({ provider: {
      id: `example-${type}`, name: 'Example', type, command: 'example',
      models: ['vendor/alpha', 'vendor/beta', 'vendor/gamma'], defaultModel: 'vendor/alpha',
    } });
    switchTab('Models');
    const model = screen.getByRole('combobox', { name: 'Default Model' });
    expect(model).toHaveValue('vendor/alpha');
    await user.click(model);
    await user.clear(model);
    await user.type(model, 'BETA');
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    expect(model).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'vendor/beta' }).id);
    await user.keyboard('{Enter}');
    expect(model).toHaveValue('vendor/beta');
    expect(model).toHaveAttribute('aria-expanded', 'false');
    // The input stays focused after selection. Reopening it must reactivate
    // the selected model rather than the empty "None" option.
    await user.click(model);
    expect(model).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'vendor/beta' }).id);
    await user.keyboard('{Enter}');
    expect(model).toHaveValue('vendor/beta');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith(`example-${type}`, expect.objectContaining({ defaultModel: 'vendor/beta' })));
  });

  it('keeps the chosen model when a search is cancelled or has no match', async () => {
    const user = userEvent.setup();
    renderForm({ provider: {
      id: 'example-cli', name: 'Example', type: 'cli', command: 'example',
      models: ['vendor/alpha', 'vendor/beta'], defaultModel: 'vendor/alpha',
    } });
    switchTab('Models');
    const model = screen.getByRole('combobox', { name: 'Default Model' });
    await user.click(model);
    await user.clear(model);
    await user.type(model, 'missing-model');
    expect(screen.getByText('No matching models')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(api.updateProvider).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(model).toHaveValue('vendor/alpha');
    await user.click(model);
    await user.clear(model);
    await user.type(model, 'not-a-selection');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('example-cli', expect.objectContaining({ defaultModel: 'vendor/alpha' })));
  });

  it('moves between matching models with arrow keys without submitting the form', async () => {
    const user = userEvent.setup();
    renderForm({ provider: {
      id: 'example-cli', name: 'Example', type: 'cli', command: 'example',
      models: ['vendor/alpha', 'vendor/beta', 'vendor/gamma'], defaultModel: 'vendor/alpha',
    } });
    switchTab('Models');
    const model = screen.getByRole('combobox', { name: 'Default Model' });
    await user.click(model);
    await user.clear(model);
    await user.type(model, 'vendor/');
    await user.keyboard('{ArrowDown}');
    expect(model).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'vendor/beta' }).id);
    await user.keyboard('{Enter}');
    expect(model).toHaveValue('vendor/beta');
    expect(api.updateProvider).not.toHaveBeenCalled();
  });

  it('does not clear a saved model absent from the current catalog on Enter', async () => {
    const user = userEvent.setup();
    renderForm({ provider: {
      id: 'example-cli', name: 'Example', type: 'cli', command: 'example',
      models: ['vendor/current'], defaultModel: 'vendor/older',
    } });
    switchTab('Models');
    const model = screen.getByRole('combobox', { name: 'Default Model' });
    expect(model).toHaveValue('vendor/older');
    await user.click(model);
    expect(model).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{Enter}');
    expect(model).toHaveValue('vendor/older');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('example-cli', expect.objectContaining({ defaultModel: 'vendor/older' })));
  });

  it('still saves custom model IDs when there is no available catalog', async () => {
    const user = userEvent.setup();
    const fallback = { id: 'fallback', name: 'Fallback', type: 'cli', command: 'example', models: [] };
    renderForm({ provider: {
      id: 'example-cli', name: 'Example', type: 'cli', command: 'example', models: [],
      fallbackProvider: 'fallback',
    }, allProviders: [fallback] });
    switchTab('Models');
    await user.type(screen.getByLabelText('Default Model'), 'custom/main');
    await user.type(screen.getByLabelText('Fallback Model'), 'custom/backup');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('example-cli', expect.objectContaining({
      defaultModel: 'custom/main', fallbackProvider: 'fallback', fallbackModel: 'custom/backup',
    })));
  });

  it('keeps unavailable pins visible, supports inheritance and uses the selected fallback provider catalog', async () => {
    const user = userEvent.setup();
    const fallbackA = { id: 'fallback-a', name: 'Fallback A', type: 'cli', command: 'example', models: ['backup/one', 'backup/two'] };
    const fallbackB = { id: 'fallback-b', name: 'Fallback B', type: 'cli', command: 'example', models: ['other/model'] };
    renderForm({ provider: {
      id: 'example-cli', name: 'Example', type: 'cli', command: 'example',
      models: ['small', 'large', 'codex-configured-default'], defaultModel: 'large', lightModel: 'small',
      modelHardwareCompatibility: { large: { state: 'unavailable' } },
      fallbackProvider: fallbackA.id, fallbackModel: 'backup/one',
    }, allProviders: [fallbackA, fallbackB] });
    switchTab('Models');
    const defaultModel = screen.getByRole('combobox', { name: 'Default Model' });
    expect(defaultModel).toHaveValue('large (unavailable on this machine)');
    await user.click(defaultModel);
    const unavailable = screen.getByRole('option', { name: 'large (unavailable on this machine)' });
    expect(unavailable).toBeDisabled();
    expect(defaultModel).toHaveAttribute('aria-activedescendant', unavailable.id);
    await user.keyboard('{Enter}');
    expect(defaultModel).toHaveValue('large (unavailable on this machine)');
    expect(defaultModel).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('option', { name: "Use the CLI's configured default" }));
    const light = screen.getByRole('combobox', { name: 'Light (fast)' });
    await user.click(light);
    await user.click(screen.getByRole('option', { name: 'Inherit Default Model' }));
    const fallback = screen.getByRole('combobox', { name: 'Fallback Model' });
    await user.click(fallback);
    await user.clear(fallback);
    await user.type(fallback, 'two');
    await user.click(screen.getByRole('option', { name: 'backup/two' }));
    expect(fallback).toHaveValue('backup/two');
    await user.selectOptions(screen.getByLabelText('Fallback Provider'), 'fallback-b');
    expect(screen.getByRole('combobox', { name: 'Fallback Model' })).toHaveValue('');
    await user.click(screen.getByRole('combobox', { name: 'Fallback Model' }));
    expect(screen.getByRole('option', { name: 'other/model' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'backup/two' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('example-cli', expect.objectContaining({
      defaultModel: 'codex-configured-default', lightModel: '', fallbackProvider: 'fallback-b', fallbackModel: '',
    })));
  });

  it('explains the Claude credential path for a blank-command SGLang harness', () => {
    renderForm({ provider: { id: 'example-local', name: 'Example Local', type: 'tui', command: '', sglangBacked: true } });
    expect(screen.getByText('ANTHROPIC_AUTH_TOKEN')).toBeInTheDocument();
    expect(screen.queryByText(/It rides both the spawned OpenCode provider/)).not.toBeInTheDocument();
  });

  it('folds the credential-bootstrap fields into the nested shape the server expects', async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Example Provider' } });
    fireEvent.change(screen.getByLabelText('Command *'), { target: { value: 'claude' } });
    fireEvent.change(screen.getByLabelText('Setup Command'), { target: { value: 'npm install -g @your-org/token-cli' } });
    fireEvent.change(screen.getByLabelText('Bootstrap Command'), { target: { value: 'token-cli' } });
    fireEvent.change(screen.getByLabelText('Bootstrap Args'), { target: { value: 'run' } });
    fireEvent.change(screen.getByLabelText('Review credential command (optional)'), { target: { value: 'token-cli\nprint-env\naccount with spaces' } });
    fireEvent.change(screen.getByLabelText('Harness ID (optional)'), { target: { value: 'claude-code' } });
    fireEvent.change(screen.getByLabelText('Args Separator (optional)'), { target: { value: '--' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(api.createProvider).toHaveBeenCalledWith(expect.objectContaining({
      credentialBootstrap: {
        setupCommand: 'npm install -g @your-org/token-cli',
        command: 'token-cli',
        args: ['run'],
        envCommand: ['token-cli', 'print-env', 'account with spaces'],
        harnessId: 'claude-code',
        argsSeparator: '--',
      },
    })));
    // No flat scratch fields leak into the payload the server never declared.
    const [payload] = api.createProvider.mock.calls[0];
    expect(payload).not.toHaveProperty('credentialBootstrapCommand');
    expect(payload).not.toHaveProperty('credentialBootstrapArgs');
  });

  it('declares both execution modes from one create when the harness also runs as a TUI', async () => {
    // The whole point: one submit, one pair. Only what genuinely differs per
    // mode is declared — everything else on the body is shared, which is what
    // lets the server pair the two records as one harness.
    renderForm();
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Example Agent' } });
    fireEvent.change(screen.getByLabelText('Command *'), { target: { value: 'example' } });
    fireEvent.change(screen.getByLabelText('Arguments (space-separated)'), { target: { value: '--print' } });
    fireEvent.click(screen.getByLabelText(/also runs as a TUI/));
    fireEvent.change(screen.getByLabelText('TUI Arguments (space-separated)'), { target: { value: '--interactive' } });
    // The interactive mode's paste delay is the form's ONE such control,
    // revealed by the same checkbox rather than rendered a second time.
    fireEvent.change(screen.getByLabelText('Prompt Paste Delay (ms)'), { target: { value: '3000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(api.createProvider).toHaveBeenCalled());
    const [payload] = api.createProvider.mock.calls[0];
    expect(payload.modes).toEqual({
      cli: {},
      tui: { args: ['--interactive'], tuiPromptDelayMs: 3000 },
    });
    // The body still describes the CLI record itself — its own `args` are the
    // CLI mode's, which is why `modes.cli` carries nothing — and the checkbox's
    // scratch state is not a provider field.
    expect(payload.type).toBe('cli');
    expect(payload.args).toEqual(['--print']);
    expect(payload).not.toHaveProperty('alsoTui');
    expect(payload).not.toHaveProperty('tuiArgs');
    expect(payload).not.toHaveProperty('tuiPromptDelayMs');
  });

  it('does not offer the pair control when editing an existing provider', () => {
    // Pairing describes two records being MINTED together; an existing
    // record's sibling is added from /ai/new like any other provider.
    renderForm({ provider: { id: 'example', name: 'Example', type: 'cli', command: 'example' } });
    expect(screen.queryByLabelText(/also runs as a TUI/)).not.toBeInTheDocument();
  });

  it('sends no modes on an ordinary single-mode create', async () => {
    renderForm();
    fireEvent.change(screen.getByLabelText('Name *'), { target: { value: 'Example Agent' } });
    fireEvent.change(screen.getByLabelText('Command *'), { target: { value: 'example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(api.createProvider).toHaveBeenCalled());
    expect(api.createProvider.mock.calls[0][0]).not.toHaveProperty('modes');
  });

  it('sends no credentialBootstrap key at all for an api-type provider', async () => {
    renderForm({
      provider: { id: 'example-api', name: 'Example API', type: 'api', endpoint: 'https://api.example.com/v1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // The section is CLI/TUI-only, so an api save must not ship an explicit
    // `null` (which the server would merge onto the record as a literal null).
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    const [, payload] = api.updateProvider.mock.calls[0];
    expect(payload).not.toHaveProperty('credentialBootstrap');
  });

  it('clears a previously-set credential bootstrap when the Bootstrap Command is emptied', async () => {
    renderForm({
      provider: {
        id: 'example-bootstrap', name: 'Example Bootstrap', type: 'cli', command: 'claude',
        credentialBootstrap: { command: 'token-cli', args: ['run'] },
      },
    });
    fireEvent.change(screen.getByLabelText('Bootstrap Command'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // `null`, not omitted — an absent key means "unchanged" on a PATCH, which
    // would leave the stored bootstrap config in place after the user cleared it.
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('example-bootstrap', expect.objectContaining({
      credentialBootstrap: null,
    })));
  });
});

// #7447: this editor is the surface that literally names the budgeter
// ("Budgeter uses N"), so it must not contradict the card beside it — or the
// server that will enforce the number.
describe('ProviderForm planned context window', () => {
  const daemonProvider = {
    id: 'opencode-vllm',
    name: 'OpenCode vLLM',
    type: 'cli',
    command: 'opencode',
    endpoint: 'http://127.0.0.1:18020/v1',
    models: ['qwen3.8-27b'],
    defaultModel: 'qwen3.8-27b',
    // What a model refresh recorded whenever the user last pressed it.
    modelContextWindows: { 'qwen3.8-27b': 128000 },
    enabled: true,
  };

  const plannedContext = () => {
    switchTab('Generation');
    return screen.getByText(/Budgeter uses/).textContent;
  };

  it('names the window the daemon is serving now, not the stale catalog one', () => {
    renderForm({
      provider: daemonProvider,
      daemonReadiness: { contextWindows: { 'qwen3.8-27b': 32768 } },
    });
    expect(plannedContext()).toBe('Budgeter uses 32K ctx');
  });

  it('falls back to the recorded catalog window when the daemon says nothing', () => {
    renderForm({ provider: daemonProvider, daemonReadiness: { contextWindows: null } });
    expect(plannedContext()).toBe('Budgeter uses 128K ctx');
  });

  it('never writes the observed window back to the record on Save', async () => {
    // The hard constraint from #7441: the observation describes the process
    // running right now, so relaunching the daemon at a different `-c` would
    // make a persisted copy a lie. It reaches the display-only
    // `capabilityProvider` and must not ride a Save from there.
    renderForm({
      provider: daemonProvider,
      daemonReadiness: { contextWindows: { 'qwen3.8-27b': 32768 } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    const [, payload] = api.updateProvider.mock.calls[0];
    expect(payload).not.toHaveProperty('modelContextWindows');
  });
});

describe('ProviderForm model access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.updateProvider.mockResolvedValue({});
  });

  // A scoped payload carries the narrowed list as `models` and the real one as
  // `modelCatalog`. The editor saves its model textarea verbatim, so seeding it
  // from `models` would let an unrelated edit persist the narrowed catalog over
  // the real one — silently, and recoverable only by a refresh.
  const scopedProvider = {
    id: 'nvidia-nim',
    name: 'NVIDIA NIM',
    type: 'api',
    endpoint: 'https://integrate.api.nvidia.com/v1',
    models: ['meta/llama-3.3-70b-instruct'],
    modelCatalog: ['meta/llama-3.3-70b-instruct', 'nvidia/nemotron-4-340b-instruct'],
    modelAccess: { mode: 'allow', patterns: ['meta/*'] },
    modelAccessHiddenCount: 1,
  };

  it('alphabetizes preset model selects and access rows while preserving saved catalog order', async () => {
    const catalog = Object.freeze(['Zulu', 'alpha', 'Beta']);
    renderForm({ provider: {
      ...scopedProvider, models: catalog, modelCatalog: catalog, defaultModel: 'Beta',
      modelAccess: { mode: 'allow', patterns: ['*'] },
    } });
    switchTab('Models');
    const select = screen.getByLabelText('Default Model');
    expect(select).toHaveValue('Beta');
    fireEvent.focus(select);
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map(option => option.textContent))
      .toEqual(['None', 'alpha', 'Beta', 'Zulu']);
    fireEvent.blur(select);
    expect(screen.getAllByRole('button').filter(button => button.hasAttribute('aria-pressed'))
      .map(button => button.dataset.model)).toEqual(['alpha', 'Beta', 'Zulu']);
    fireEvent.click(screen.getByRole('button', { name: /Update Provider|Save/i }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    expect(api.updateProvider.mock.calls[0][1].models).toEqual(['Zulu', 'alpha', 'Beta']);
    expect(api.updateProvider.mock.calls[0][1].defaultModel).toBe('Beta');
    expect(api.updateProvider.mock.calls[0][1].modelAccess.patterns).toEqual(['*']);
  });

  it('saves the full advertised catalog, not the scoped view', async () => {
    renderForm({ provider: scopedProvider });
    switchTab('Models');
    expect(screen.getByRole('textbox', { name: /Available Models/i }))
      .toHaveValue('meta/llama-3.3-70b-instruct, nvidia/nemotron-4-340b-instruct');

    fireEvent.click(screen.getByRole('button', { name: /Update Provider|Save/i }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    const [, payload] = api.updateProvider.mock.calls[0];
    expect(payload.models).toEqual(['meta/llama-3.3-70b-instruct', 'nvidia/nemotron-4-340b-instruct']);
    expect(payload.modelAccess).toEqual({ mode: 'allow', patterns: ['meta/*'] });
  });

  it('previews the scope live and ticks a model into the pattern list', async () => {
    renderForm({ provider: scopedProvider });
    switchTab('Models');
    expect(screen.getByText(/Showing 1 of 2 models \(1 hidden\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /nvidia\/nemotron-4-340b-instruct/ }));
    expect(screen.getByText(/Showing 2 of 2 models \(0 hidden\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Update Provider|Save/i }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    expect(api.updateProvider.mock.calls[0][1].modelAccess.patterns)
      .toEqual(['meta/*', 'nvidia/nemotron-4-340b-instruct']);
  });

  it('switching back to "all" parks the curated list rather than discarding it', async () => {
    // Re-opening a provider is a mode change, not a decision to throw away the
    // list the user assembled. The server reads mode `all` as unconstrained, so
    // the patterns ride along inert and are there when they scope it again.
    renderForm({ provider: scopedProvider });
    switchTab('Models');
    fireEvent.change(screen.getByRole('combobox', { name: /Model Access/i }),
      { target: { value: 'all' } });
    expect(screen.queryByText(/Showing 1 of 2 models/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Update Provider|Save/i }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    expect(api.updateProvider.mock.calls[0][1].modelAccess).toEqual({ mode: 'all', patterns: ['meta/*'] });
  });

  it('a provider that never had a policy sends an explicit null, not an omitted key', async () => {
    // The server merges a PATCH by spread, so an omitted key reads as
    // "unchanged" — a cleared policy has to arrive as a value.
    renderForm({ provider: { ...scopedProvider, modelAccess: undefined, modelCatalog: undefined } });
    switchTab('Models');
    fireEvent.click(screen.getByRole('button', { name: /Update Provider|Save/i }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalled());
    expect(api.updateProvider.mock.calls[0][1].modelAccess).toBeNull();
  });

  it('says so when a mode is selected but nothing is scoped yet', () => {
    // "Not configured yet" must not read as a working policy — the count line
    // would otherwise reassure with "Showing 2 of 2".
    renderForm({ provider: { ...scopedProvider, modelAccess: { mode: 'allow', patterns: [] } } });
    switchTab('Models');
    expect(screen.getByText(/No patterns yet/)).toBeInTheDocument();
  });

  // The Default Model select used to be built from the raw catalog, ignoring
  // the policy the "Catalog" checklist right above it already enforces — so a
  // provider scoped to one model still offered the hidden one as the default.
  it('scopes the Default Model select to the model access policy', () => {
    renderForm({ provider: scopedProvider });
    switchTab('Models');
    const defaultModelSelect = screen.getByLabelText('Default Model');
    fireEvent.focus(defaultModelSelect);
    const list = within(screen.getByRole('listbox'));
    expect(list.getByRole('option', { name: 'meta/llama-3.3-70b-instruct' })).toBeInTheDocument();
    expect(list.queryByRole('option', { name: 'nvidia/nemotron-4-340b-instruct' })).not.toBeInTheDocument();
  });

  it('keeps an already-configured default model selectable even if the policy now hides it', () => {
    renderForm({ provider: { ...scopedProvider, defaultModel: 'nvidia/nemotron-4-340b-instruct' } });
    switchTab('Models');
    const defaultModelSelect = screen.getByLabelText('Default Model');
    expect(defaultModelSelect).toHaveValue('nvidia/nemotron-4-340b-instruct');
  });

  // #7565: a DERIVED preset says where its connection comes from; a legacy one
  // the server reports convertible offers the one-click conversion and closes
  // through onSave like any other save. Neither appears on a new record.
  describe('preset structure', () => {
    const legacy = { id: 'claude-local', name: 'Claude', type: 'cli', command: 'claude', presetKind: 'legacy', presetDerivable: true };

    it('explains a derived preset, links its service, hides the connection-owned fields and offers no conversion', () => {
      renderForm({ provider: { ...legacy, presetKind: 'derived', presetDerivable: false, harnessId: 'claude', method: 'cli', serviceId: 'ollama' } });
      expect(screen.getByText(/Derived from service/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'service settings for ollama' })).toHaveAttribute('href', '/ai/services/ollama');
      expect(screen.getByText(/To edit this service's credentials/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Convert to derived preset/ })).not.toBeInTheDocument();
      // The service owns type, command and the inline bootstrap (#7567); the
      // preset keeps its name and arguments.
      expect(screen.queryByLabelText('Type *')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Command *')).not.toBeInTheDocument();
      expect(screen.queryByText('Credential Bootstrap (optional)')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Name *')).toHaveValue('Claude');
      expect(screen.getByLabelText('Arguments (space-separated)')).toBeInTheDocument();
    });

    it('hides the endpoint and key of a derived API preset, keeping them on a legacy one', () => {
      const apiRecord = { id: 'nvidia', name: 'NVIDIA', type: 'api', endpoint: 'https://integrate.api.nvidia.com/v1', presetKind: 'legacy', presetDerivable: false };
      const { unmount } = renderForm({ provider: apiRecord });
      expect(screen.getByLabelText('Endpoint *')).toHaveValue('https://integrate.api.nvidia.com/v1');
      expect(screen.getByLabelText('API Key')).toBeInTheDocument();
      unmount();
      renderForm({ provider: { ...apiRecord, presetKind: 'derived', harnessId: 'direct', method: 'api', serviceId: 'nvidia-nim' } });
      expect(screen.queryByLabelText('Endpoint *')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument();
    });

    it('converts a derivable legacy preset through the API and hands back to the page', async () => {
      const onSave = vi.fn();
      const conversion = Promise.withResolvers();
      api.deriveProviderPreset.mockReturnValueOnce(conversion.promise);
      renderForm({ provider: legacy, onSave });
      const convert = screen.getByRole('button', { name: /Convert to derived preset/ });
      const form = screen.getByRole('button', { name: 'Save' }).form;
      act(() => {
        fireEvent.click(convert);
        fireEvent.click(convert);
        fireEvent.submit(form);
      });
      expect(api.deriveProviderPreset).toHaveBeenCalledExactlyOnceWith('claude-local');
      expect(api.updateProvider).not.toHaveBeenCalled();
      await act(async () => conversion.resolve({ ...legacy, presetKind: 'derived', serviceId: 'ollama' }));
      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('ollama'));
    });

    it('offers nothing on a record the server does not report convertible, nor on a new one', () => {
      renderForm({ provider: { ...legacy, presetDerivable: false } });
      expect(screen.queryByRole('button', { name: /Convert to derived preset/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/Derived from service/)).not.toBeInTheDocument();
    });
  });
});

describe('Claude auto-compact window editor', () => {
  const native = {
    id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude',
    defaultModel: 'claude-opus-5-6', envVars: { KEEP: 'unchanged' },
  };
  const variable = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
  beforeEach(() => {
    vi.clearAllMocks();
    api.updateProvider.mockResolvedValue({});
  });

  it('sets the native hosted window for the CLI and its TUI sibling', async () => {
    renderForm({ provider: native, modeSibling: { ...native, id: 'claude-code-tui', type: 'tui', name: 'Claude Code TUI' } });
    switchTab('Generation');
    expect(screen.getByLabelText('Claude auto-compact window')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Claude auto-compact window'), { target: { value: '1000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('claude-code-tui', expect.objectContaining({
      envVars: { KEEP: 'unchanged', [variable]: '1000000' },
    })));
    expect(api.updateProvider).toHaveBeenCalledWith('claude-code', expect.objectContaining({
      envVars: { KEEP: 'unchanged', [variable]: '1000000' },
    }));
  });

  it('removes only the optional pin when switching back to Claude default', async () => {
    renderForm({ provider: { ...native, envVars: { ...native.envVars, [variable]: '1000000' } } });
    switchTab('Generation');
    expect(screen.getByLabelText('Claude auto-compact window')).toHaveValue('1000000');
    fireEvent.change(screen.getByLabelText('Claude auto-compact window'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('claude-code', expect.objectContaining({
      envVars: { KEEP: 'unchanged' },
    })));
  });

  it('uses the same route-owned environment value on a derived native preset', async () => {
    renderForm({ provider: { ...native, presetKind: 'derived', serviceId: 'claude-subscription' } });
    switchTab('Generation');
    fireEvent.change(screen.getByLabelText('Claude auto-compact window'), { target: { value: '1000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('claude-code', expect.objectContaining({
      envVars: { KEEP: 'unchanged', [variable]: '1000000' },
    })));
  });

  it('does not offer a hosted window on a local Claude gateway', () => {
    renderForm({ provider: { ...native, id: 'claude-splash', splashBacked: true, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001' } } });
    switchTab('Generation');
    expect(screen.queryByLabelText('Claude auto-compact window')).not.toBeInTheDocument();
  });
});

describe('harness context editor', () => {
  const claude = {
    id: 'claude-splash', name: 'Claude Code Splash', type: 'cli', command: 'claude',
    defaultModel: 'inkling2-mini', splashBacked: true,
    envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8001', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '65536', KEEP: 'unchanged' },
  };
  const original = { permission: 'allow', provider: {
    vllm: { options: { baseURL: 'http://127.0.0.1:18020/v1' }, models: {
      'example-model': { name: 'Existing name', limit: { context: 65536, output: 4096 } },
      'other-model': { limit: { context: 32768, output: 2048 } },
    } },
  } };
  const opencode = {
    id: 'opencode-vllm', name: 'OpenCode local', type: 'tui', command: 'opencode',
    defaultModel: 'vllm/example-model', vllmBacked: true, envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify(original) },
  };
  beforeEach(() => {
    vi.clearAllMocks();
    api.updateProvider.mockResolvedValue({});
  });

  it('saves a friendly Claude context choice without altering other environment or planning limits', async () => {
    renderForm({ provider: { ...claude, contextWindow: 32768 } });
    switchTab('Environment');
    expect(screen.queryByLabelText('CLAUDE_CODE_MAX_CONTEXT_TOKENS value')).not.toBeInTheDocument();
    expect(screen.getByText(/Current preview: 65,536 tokens/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit context in Generation' }));
    expect(screen.getByLabelText('Claude Code context')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Claude Code context'), { target: { value: '1000000' } });
    switchTab('Connection');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('claude-splash', expect.objectContaining({
      contextWindow: 32768,
      envVars: claude.envVars, harnessContext: { tokens: 1000000 },
    })));
  });

  it('switches an existing Splash pin to follow rather than copying the live size', async () => {
    renderForm({ provider: { ...claude, envVars: { ...claude.envVars, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072' } },
      daemonReadiness: { contextWindows: { 'inkling2-mini': 262144 } } });
    switchTab('Generation');
    expect(screen.getByLabelText('Claude Code context')).toHaveValue('131072');
    expect(screen.queryByRole('button', { name: 'Match server' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Claude Code context'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('claude-splash',
      expect.objectContaining({ harnessContext: { followRuntime: true } })));
  });

  it('can match a running OpenCode backend without replacing other model or output settings', async () => {
    renderForm({ provider: { ...opencode, presetKind: 'derived' }, daemonReadiness: { contextWindows: { 'example-model': 262144 } } });
    switchTab('Generation');
    fireEvent.click(screen.getByRole('button', { name: 'Match server' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProvider).toHaveBeenCalledOnce());
    const payload = api.updateProvider.mock.calls[0][1];
    expect(payload.harnessContext).toEqual({ model: 'vllm/example-model', tokens: 262144 });
    expect(JSON.parse(payload.envVars.OPENCODE_CONFIG_CONTENT)).toEqual(original);
  });

  it('does not write an invalid shorthand or rewrite settings on unrelated edits', async () => {
    renderForm({ provider: claude });
    switchTab('Generation');
    fireEvent.change(screen.getByLabelText('Claude Code context'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('Custom context tokens'), { target: { value: '1e6' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Enter a context window'));
    expect(api.updateProvider).not.toHaveBeenCalled();
  });

  it('does not apply a guessed override to native Claude or native OpenCode', () => {
    const { unmount } = renderForm({ provider: { ...claude, id: 'claude-code', splashBacked: false, envVars: {}, defaultModel: 'claude-opus-5' } });
    switchTab('Generation');
    expect(screen.queryByLabelText('Claude Code context')).not.toBeInTheDocument();
    unmount();
    renderForm({ provider: { ...opencode, id: 'opencode-zen', envVars: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' }, vllmBacked: false } });
    switchTab('Generation');
    expect(screen.queryByLabelText('OpenCode context')).not.toBeInTheDocument();
  });

  describe('legacy CoS runner migration and repair', () => {
    const legacyCodex = {
      id: 'legacy-codex',
      name: 'Legacy Codex',
      type: 'cli',
      command: '/opt/tools/codex',
      runnerCommandAllowed: false,
      envVars: { PATH: '/opt/tools/bin:/usr/bin', FOO: 'bar' },
      secretEnvVars: [],
    };

    it('offers one-click migration from a legacy explicit path and PATH override to the detected bare binary', async () => {
      renderForm({
        provider: legacyCodex,
        runnerAllowedCommands: ['claude', 'codex'],
        runtimes: { codex: { installed: true, path: '/usr/local/bin/codex' } },
      });

      expect(screen.getByText(/uses an explicit path/i)).toBeInTheDocument();
      expect(screen.getByText(/PORTOS_COS_TRUSTED_BIN_DIRS/)).toBeInTheDocument();
      expect(screen.getByText('/opt/tools')).toBeInTheDocument();
      expect(screen.getByText(/PortOS already detected bare/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Use detected bare command "codex" & remove PATH/i }));

      expect(screen.getByLabelText('Command *')).toHaveValue('codex');
      expect(screen.queryByText(/uses an explicit path/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/strips/i)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('legacy-codex', expect.objectContaining({
        command: 'codex',
        envVars: { FOO: 'bar' },
      })));
    });

    it('suppresses the command warning for a server-verified trusted absolute path while still offering PATH cleanup', async () => {
      renderForm({
        provider: { ...legacyCodex, runnerCommandAllowed: true },
        runnerAllowedCommands: ['claude', 'codex'],
      });

      expect(screen.queryByText(/uses an explicit path/i)).not.toBeInTheDocument();
      expect(screen.getByText(/strips/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Remove PATH/i }));
      expect(screen.queryByText(/strips/i)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateProvider).toHaveBeenCalledWith('legacy-codex', expect.objectContaining({
        command: '/opt/tools/codex',
        envVars: { FOO: 'bar' },
      })));
    });

    it('warns and removes runner-blocked env vars in the Environment tab', async () => {
      renderForm({
        provider: {
          ...legacyCodex,
          command: 'codex',
          runnerCommandAllowed: true,
          envVars: { Path: '/opt/tools/bin', NODE_OPTIONS: '--max-old-space-size=4096', FOO: 'bar' },
        },
        runnerAllowedCommands: ['claude', 'codex'],
      });

      switchTab('Environment');
      expect(screen.getByText(/Chief of Staff Runner strips/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Remove runner-blocked variables/i }));

      expect(screen.queryByText(/Chief of Staff Runner strips/i)).not.toBeInTheDocument();
      expect(screen.getByLabelText('FOO value')).toHaveValue('bar');
      expect(screen.queryByLabelText('Path value')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('NODE_OPTIONS value')).not.toBeInTheDocument();
    });
  });
});
