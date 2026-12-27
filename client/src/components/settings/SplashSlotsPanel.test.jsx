import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import SplashSlotsPanel from './SplashSlotsPanel.jsx';

const mocks = vi.hoisted(() => ({
  getSplashSlots: vi.fn(), saveSplashSlot: vi.fn(), removeSplashSlot: vi.fn(),
  controlSplashSlot: vi.fn(), savePreset: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getSplashSlots: mocks.getSplashSlots, saveSplashSlot: mocks.saveSplashSlot,
  removeSplashSlot: mocks.removeSplashSlot, controlSplashSlot: mocks.controlSplashSlot, cancelSplashSlot: vi.fn(),
}));
vi.mock('../../hooks/useProviderCatalog.js', () => ({ default: () => ({
  harnesses: ['claude', 'opencode'].map(id => ({ id, label: id, modes: ['cli', 'tui'], enabled: true })),
  methodsFor: () => ['cli', 'tui'], compatiblePairs: () => [], modelsFor: () => [],
  effortLevelsFor: () => [], savePreset: mocks.savePreset,
}) }));
const slot = {
  name: 'Qwen', port: 8010, model: 'qwen4-35b-a3b', maxMemoryGib: 40,
  cacheDiskGib: 32, contextWindow: 131072, state: 'running',
  servedModel: 'qwen4-35b-a3b', prepared: true, managed: true, active: true,
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [slot] });
  mocks.savePreset.mockResolvedValue({ id: 'writing', name: 'Writing' });
  mocks.saveSplashSlot.mockResolvedValue({});
});
const events = [];
function Slots() {
  const resource = useSocketResource(mocks.getSplashSlots, { events });
  return <SplashSlotsPanel resource={resource} />;
}
const open = () => render(<MemoryRouter><Slots /></MemoryRouter>);
it('creates a preset against the selected running instance rather than the default port', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Save as preset' }));
  expect(await screen.findByLabelText('Harness')).toHaveValue('claude');
  expect(await screen.findByLabelText('Model')).toHaveTextContent('Qwen4-35B-A3B');
  expect(screen.getByLabelText('Service').selectedOptions[0].textContent).toContain('8010');
  fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Writing' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
  await waitFor(() => expect(mocks.savePreset).toHaveBeenCalledWith(expect.objectContaining({
    splashPort: 8010, method: 'cli', harnessId: 'claude', model: slot.model, name: 'Writing',
  })));
  expect(await screen.findByRole('link', { name: 'Writing' })).toHaveAttribute('href', '/ai/presets/writing');
  fireEvent.click(screen.getByRole('button', { name: 'Save as preset' }));
  fireEvent.change(await screen.findByLabelText('Harness'), { target: { value: 'opencode' } });
  await screen.findByLabelText('Model');
  fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'tui' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save preset' }));
  await waitFor(() => expect(mocks.savePreset).toHaveBeenLastCalledWith(expect.objectContaining({
    splashPort: 8010, method: 'tui', harnessId: 'opencode', model: slot.model,
  })));
});
it('blocks a preset for an instance serving the wrong model', async () => {
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [{ ...slot, servedModel: 'other' }] });
  open();
  expect(await screen.findByRole('button', { name: 'Save as preset' })).toBeDisabled();
});
it('adds another instance on a distinct port and does not launch it', async () => {
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Add instance' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Inkling 2' } });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'inkling2-mini' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save instance' }));
  await waitFor(() => expect(mocks.saveSplashSlot).toHaveBeenCalledWith(expect.objectContaining({
    port: 8011, name: 'Inkling 2', model: 'inkling2-mini',
  })));
  expect(mocks.controlSplashSlot).not.toHaveBeenCalled();
});

it('offers locally installed GGUFs as candidates and saves only their content-addressed id', async () => {
  const model = { id: `local-gguf-${'a'.repeat(64)}`, label: 'hf.co/example/model:BF16', vision: true, size: 52e9 };
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [], localModels: [model] });
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Add instance' }));
  expect(screen.getByRole('option', { name: model.label })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Local vision' } });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: model.id } });
  expect(screen.getByText(/compatibility is not a security review/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save instance' }));
  await waitFor(() => expect(mocks.saveSplashSlot).toHaveBeenCalledWith(expect.objectContaining({ model: model.id })));
  expect(mocks.controlSplashSlot).not.toHaveBeenCalled();
});

it('uses Custom Splash instances terminology and confirms both CLI and TUI presets when saved as a pair', async () => {
  mocks.savePreset.mockResolvedValue({
    id: 'writing-cli',
    name: 'Writing',
    companion: { id: 'writing-cli-tui', name: 'Writing (TUI)' },
  });
  open();
  expect(await screen.findByRole('heading', { name: 'Custom Splash instances' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Providers' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Manage in Providers' })).toHaveAttribute('href', '/ai');

  fireEvent.click(screen.getByRole('button', { name: 'Save as preset' }));
  fireEvent.change(await screen.findByLabelText('Method'), { target: { value: 'both' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save CLI + TUI presets' }));
  await waitFor(() => expect(mocks.savePreset).toHaveBeenCalledWith(expect.objectContaining({ bothModes: true, splashPort: 8010 })));
  expect(await screen.findByRole('link', { name: 'Writing (CLI)' })).toHaveAttribute('href', '/ai/presets/writing-cli');
  expect(screen.getByRole('link', { name: 'Writing (TUI) (TUI)' })).toHaveAttribute('href', '/ai/presets/writing-cli-tui');
});

it('locks controls only on the active slot while leaving controls enabled on other ports', async () => {
  const slotA = {
    name: 'Slot A', port: 8010, model: 'qwen4-35b-a3b', maxMemoryGib: 40,
    cacheDiskGib: 32, contextWindow: 131072, state: 'stopped',
    servedModel: null, prepared: false, managed: false, active: false,
  };
  const slotB = {
    name: 'Slot B', port: 8011, model: 'inkling2-mini', maxMemoryGib: 16,
    cacheDiskGib: 32, contextWindow: 131072, state: 'running',
    servedModel: 'inkling2-mini', prepared: true, managed: true, active: true,
  };
  mocks.getSplashSlots.mockResolvedValue({
    supported: true,
    installed: true,
    operation: { id: 'op-8010', port: 8010, action: 'prepare', message: 'Preparing Qwen' },
    operations: { 8010: { id: 'op-8010', port: 8010, action: 'prepare', message: 'Preparing Qwen' } },
    errors: {},
    slots: [slotA, slotB],
  });
  open();
  expect(await screen.findByText(/Preparing Qwen/)).toBeInTheDocument();
  // Port A's controls are disabled while it is preparing, and its cancel button is enabled.
  expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Prepare model' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Remove configuration' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Cancel preparation' })).toBeEnabled();
  // Port B's Stop control and Add instance remain enabled.
  expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Add instance' })).toBeEnabled();
});
