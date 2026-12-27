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

it('renders BrailleSpinner while loading, ListLoadError with message on failure, and empty state with formatted cache options', async () => {
  const pending = Promise.withResolvers();
  mocks.getSplashSlots.mockReturnValueOnce(pending.promise);
  open();
  expect(screen.getByRole('status')).toHaveTextContent('Loading custom Splash instances…');

  pending.reject(new Error('PM2 socket unreachable'));
  expect(await screen.findByRole('alert')).toHaveTextContent('PM2 socket unreachable');
  mocks.getSplashSlots.mockResolvedValueOnce({ supported: true, installed: true, slots: [] });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

  expect(await screen.findByText('No custom Splash instances configured')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Add instance' }));
  expect(screen.getByRole('option', { name: 'Automatic (runtime default)' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: '16 GiB' })).toBeInTheDocument();
});

it('recovers from port-in-use via port reassignment and requires two-step confirmation before removing', async () => {
  const conflictSlot = {
    ...slot,
    state: 'port-in-use',
    managed: false,
    active: false,
    servedModel: null,
    detail: 'Another process is using port 8010. PortOS will not stop it.',
    canEdit: true,
    canRemove: true,
  };
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [conflictSlot] });
  mocks.removeSplashSlot.mockResolvedValue({ removed: true });
  open();

  expect(await screen.findByRole('note')).toHaveTextContent('Another process is using port 8010');
  const presetBtn = screen.getByRole('button', { name: 'Save as preset' });
  expect(presetBtn).toBeDisabled();
  expect(presetBtn).toHaveAccessibleDescription(/conflicting port/);

  // Reassign port from 8010 to 8012.
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const portInput = screen.getByLabelText('Loopback port');
  expect(portInput).not.toBeDisabled();
  fireEvent.change(portInput, { target: { value: '8012' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save instance' }));
  await waitFor(() => expect(mocks.saveSplashSlot).toHaveBeenCalledWith(expect.objectContaining({
    port: 8012,
    previousPort: 8010,
  })));

  // Remove configuration requires inline confirmation before calling API.
  fireEvent.click(screen.getByRole('button', { name: 'Remove configuration' }));
  expect(mocks.removeSplashSlot).not.toHaveBeenCalled();
  expect(screen.getByText('Remove configuration?')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(mocks.removeSplashSlot).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Remove configuration' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(mocks.removeSplashSlot).toHaveBeenCalledWith(8010));
});

it('shows recovery guidance and Refresh for external and unknown states, and explains disabled Start', async () => {
  const externalSlot = {
    ...slot,
    port: 8010,
    name: 'External Qwen',
    state: 'external',
    managed: false,
    active: false,
    canEdit: true,
    canRemove: true,
  };
  const unknownSlot = {
    ...slot,
    port: 8011,
    name: 'Unknown Qwen',
    state: 'unknown',
    managed: false,
    active: false,
    servedModel: null,
    canEdit: false,
    canRemove: false,
  };
  const unpreparedSlot = {
    ...slot,
    port: 8012,
    name: 'Unprepared Qwen',
    state: 'stopped',
    managed: false,
    active: false,
    prepared: false,
    servedModel: null,
    canEdit: true,
    canRemove: true,
  };
  mocks.getSplashSlots.mockResolvedValue({
    supported: true,
    installed: true,
    slots: [externalSlot, unknownSlot, unpreparedSlot],
  });
  open();

  expect(await screen.findByText(/PortOS does not control it/)).toBeInTheDocument();
  expect(screen.getByText(/could not read background process status/)).toBeInTheDocument();
  const startBtn = screen.getByRole('button', { name: 'Start' });
  expect(startBtn).toBeDisabled();
  expect(startBtn).toHaveAccessibleDescription(/Prepare this instance model first/);

  const initialCalls = mocks.getSplashSlots.mock.calls.length;
  const refreshButtons = screen.getAllByRole('button', { name: 'Refresh' });
  expect(refreshButtons.length).toBeGreaterThanOrEqual(3);
  fireEvent.click(refreshButtons[refreshButtons.length - 1]);
  await waitFor(() => expect(mocks.getSplashSlots.mock.calls.length).toBeGreaterThan(initialCalls));
});
