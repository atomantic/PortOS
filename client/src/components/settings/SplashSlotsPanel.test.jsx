import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import SplashSlotsPanel from './SplashSlotsPanel.jsx';

const mocks = vi.hoisted(() => ({
  getSplashSlots: vi.fn(), saveSplashSlot: vi.fn(), removeSplashSlot: vi.fn(),
  controlSplashSlot: vi.fn(), savePreset: vi.fn(), invalidateProviderCatalog: vi.fn(),
  presets: [],
}));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getSplashSlots: mocks.getSplashSlots, saveSplashSlot: mocks.saveSplashSlot,
  removeSplashSlot: mocks.removeSplashSlot, controlSplashSlot: mocks.controlSplashSlot, cancelSplashSlot: vi.fn(),
}));
vi.mock('../../hooks/useProviderCatalog.js', () => ({
  invalidateProviderCatalog: mocks.invalidateProviderCatalog,
  default: () => ({
    harnesses: ['claude', 'opencode'].map(id => ({ id, label: id, modes: ['cli', 'tui'], enabled: true })),
    methodsFor: () => ['cli', 'tui'], compatiblePairs: () => [], modelsFor: () => [],
    effortLevelsFor: () => [], savePreset: mocks.savePreset, presets: mocks.presets,
  }),
}));
const slot = {
  name: 'Qwen', port: 8010, model: 'qwen4-35b-a3b', maxMemoryGib: 40,
  cacheDiskGib: 32, contextWindow: 131072, state: 'running',
  servedModel: 'qwen4-35b-a3b', prepared: true, managed: true, active: true,
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.presets = [];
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

it('recovers from port-in-use via port reassignment, confirms automatic preset migration, and requires two-step confirmation before removing', async () => {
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
  mocks.presets = [
    { id: 'writing-cli', name: 'Writing', type: 'cli', serviceId: 'splash-8010' },
    { id: 'writing-tui', name: 'Writing (TUI)', type: 'tui', serviceId: 'splash-8010' },
  ];
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [conflictSlot] });
  mocks.saveSplashSlot.mockImplementation(async () => {
    mocks.presets = [
      { id: 'writing-cli', name: 'Writing', type: 'cli', serviceId: 'splash-8012' },
      { id: 'writing-tui', name: 'Writing (TUI)', type: 'tui', serviceId: 'splash-8012' },
    ];
    mocks.getSplashSlots.mockResolvedValue({
      supported: true,
      installed: true,
      slots: [{ ...conflictSlot, port: 8012, state: 'stopped', detail: null }],
    });
    return {
      slot: { ...conflictSlot, port: 8012 },
      migratedPresets: 2,
      migratedPresetIds: ['writing-cli', 'writing-tui'],
      skippedPresetIds: [],
    };
  });
  mocks.removeSplashSlot.mockResolvedValue({ removed: true });
  open();

  expect(await screen.findByRole('note')).toHaveTextContent('Another process is using port 8010');
  const presetBtn = screen.getByRole('button', { name: 'Save as preset' });
  expect(presetBtn).toBeDisabled();
  expect(presetBtn).toHaveAccessibleDescription(/conflicting port/);

  // Reassign port from 8010 to 8012 and confirm automatic preset migration copy is shown.
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const portInput = screen.getByLabelText('Loopback port');
  expect(portInput).not.toBeDisabled();
  fireEvent.change(portInput, { target: { value: '8012' } });
  expect(screen.getByText(/will automatically move linked Splash presets to port 8012/)).toBeInTheDocument();
  expect(screen.queryByText(/does not update existing provider presets/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save instance' }));
  await waitFor(() => expect(mocks.saveSplashSlot).toHaveBeenCalledWith(expect.objectContaining({
    port: 8012,
    previousPort: 8010,
  })));
  expect(mocks.invalidateProviderCatalog).toHaveBeenCalledTimes(1);
  expect(await screen.findByText(
    'Moved instance from port 8010 to port 8012 and migrated 2 linked Splash presets.',
  )).toHaveAttribute('role', 'status');
  expect(screen.getByText(/2 linked presets \(CLI \+ interactive\) · Auto-synced:/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Writing (CLI)' })).toHaveAttribute('href', '/ai/presets/writing-cli');
  expect(screen.getByRole('link', { name: 'Writing (TUI) (TUI)' })).toHaveAttribute('href', '/ai/presets/writing-tui');

  // Remove configuration requires inline confirmation before calling API.
  fireEvent.click(screen.getByRole('button', { name: 'Remove configuration' }));
  expect(mocks.removeSplashSlot).not.toHaveBeenCalled();
  expect(screen.getByText('Remove configuration?')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(mocks.removeSplashSlot).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Remove configuration' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(mocks.removeSplashSlot).toHaveBeenCalledWith(8012));
});

it('shows an inline warning with a Providers link when some presets are skipped during a port move', async () => {
  const stoppedSlot = {
    ...slot,
    state: 'stopped',
    managed: false,
    active: false,
    servedModel: null,
    canEdit: true,
    canRemove: true,
  };
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [stoppedSlot] });
  mocks.saveSplashSlot.mockResolvedValue({
    slot: { ...stoppedSlot, port: 8015 },
    migrationStatus: 'partial',
    migratedPresets: 1,
    migratedPresetIds: ['good-preset'],
    skippedPresetIds: ['custom-broken-preset'],
  });
  open();

  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('Loopback port'), { target: { value: '8015' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save instance' }));

  const notice = await screen.findByText(/Migrated 1 linked Splash preset, but 1 could not be updated automatically \(custom-broken-preset\)\./);
  expect(notice).toHaveAttribute('role', 'status');
  expect(screen.getByRole('link', { name: 'Review in Providers' })).toHaveAttribute('href', '/ai');
});

it('shows a failure warning instead of empty migration success when provider graph sync fails during a port move', async () => {
  const stoppedSlot = {
    ...slot,
    state: 'stopped',
    managed: false,
    active: false,
    servedModel: null,
    canEdit: true,
    canRemove: true,
  };
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [stoppedSlot] });
  mocks.saveSplashSlot.mockResolvedValue({
    slot: { ...stoppedSlot, port: 8016 },
    migrationStatus: 'failed',
    migrationError: 'graph write failed',
    migratedPresets: 0,
    migratedPresetIds: [],
    skippedPresetIds: [],
  });
  open();

  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('Loopback port'), { target: { value: '8016' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save instance' }));

  const notice = await screen.findByText(/Moved instance from port 8010 to port 8016, but linked Splash preset migration failed: graph write failed/);
  expect(notice).toHaveAttribute('role', 'status');
  expect(screen.queryByText(/No linked Splash presets needed migration/)).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Review in Providers' })).toHaveAttribute('href', '/ai');
});

it('shows recovery guidance and Refresh for external and unknown states, keeps external slots protected, and explains disabled Start', async () => {
  const externalSlot = {
    ...slot,
    port: 8010,
    name: 'External Qwen',
    state: 'external',
    managed: false,
    active: false,
    canEdit: false,
    canRemove: false,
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

  expect(await screen.findByText(/protect served model files/)).toBeInTheDocument();
  expect(screen.getByText(/could not read background process status/)).toBeInTheDocument();
  // Only the stopped unprepared slot exposes Edit and Remove configuration.
  expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'Remove configuration' })).toHaveLength(1);
  const startBtn = screen.getByRole('button', { name: 'Start' });
  expect(startBtn).toBeDisabled();
  expect(startBtn).toHaveAccessibleDescription(/Prepare this instance model first/);

  const initialCalls = mocks.getSplashSlots.mock.calls.length;
  const refreshButtons = screen.getAllByRole('button', { name: 'Refresh' });
  expect(refreshButtons.length).toBeGreaterThanOrEqual(3);
  fireEvent.click(refreshButtons[refreshButtons.length - 1]);
  await waitFor(() => expect(mocks.getSplashSlots.mock.calls.length).toBeGreaterThan(initialCalls));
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

it('fails closed with Refresh and recovery guidance for unverified occupied ports and not-ready endpoints', async () => {
  const unverifiedSlot = {
    ...slot,
    port: 8010,
    name: 'Stalled Listener',
    state: 'port-in-use',
    managed: false,
    active: false,
    servedModel: null,
    canEdit: false,
    canRemove: false,
  };
  const notReadySlot = {
    ...slot,
    port: 8011,
    name: 'Listing Failed',
    state: 'not-ready',
    managed: false,
    active: false,
    servedModel: null,
    canEdit: false,
    canRemove: false,
  };
  mocks.getSplashSlots.mockResolvedValue({
    supported: true,
    installed: true,
    slots: [unverifiedSlot, notReadySlot],
  });
  open();

  expect(await screen.findByText(/could not verify whether the listener is a stalled Splash server/)).toBeInTheDocument();
  expect(screen.getByText(/model list could not be verified/)).toBeInTheDocument();
  expect(screen.getByText('Not ready')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Remove configuration' })).not.toBeInTheDocument();
  const presetButtons = screen.getAllByRole('button', { name: 'Save as preset' });
  expect(presetButtons[0]).toBeDisabled();
  expect(presetButtons[0]).toHaveAccessibleDescription(/unverified listener/);
  expect(presetButtons[1]).toBeDisabled();
  expect(presetButtons[1]).toHaveAccessibleDescription(/become ready/);
  expect(screen.getAllByRole('button', { name: 'Refresh' }).length).toBeGreaterThanOrEqual(3);
});
