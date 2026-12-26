import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import SplashSlotsPanel from './SplashSlotsPanel.jsx';

const mocks = vi.hoisted(() => ({
  getSplashSlots: vi.fn(), saveSplashSlot: vi.fn(), removeSplashSlot: vi.fn(),
  controlSplashSlot: vi.fn(), createProvider: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getSplashSlots: mocks.getSplashSlots, saveSplashSlot: mocks.saveSplashSlot,
  removeSplashSlot: mocks.removeSplashSlot, controlSplashSlot: mocks.controlSplashSlot, cancelSplashSlot: vi.fn(),
}));
vi.mock('../../services/apiProviders.js', () => ({ createProvider: mocks.createProvider }));
const slot = {
  name: 'Qwen', port: 8010, model: 'qwen4-35b-a3b', maxMemoryGib: 40,
  cacheDiskGib: 32, contextWindow: 131072, state: 'running',
  servedModel: 'qwen4-35b-a3b', prepared: true, managed: true, active: true,
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSplashSlots.mockResolvedValue({ supported: true, installed: true, slots: [slot] });
  mocks.createProvider.mockResolvedValue({});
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
  fireEvent.click(await screen.findByRole('button', { name: 'Create Claude preset' }));
  await waitFor(() => expect(mocks.createProvider).toHaveBeenCalledWith(expect.objectContaining({
    endpoint: 'http://127.0.0.1:8010/v1',
    defaultModel: 'qwen4-35b-a3b', splashBacked: true,
    envVars: expect.objectContaining({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010' }),
  })));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Create OpenCode preset' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Create OpenCode preset' }));
  await waitFor(() => expect(mocks.createProvider).toHaveBeenCalledTimes(2));
  const config = JSON.parse(mocks.createProvider.mock.calls[1][0].envVars.OPENCODE_CONFIG_CONTENT);
  expect(config.provider.splash.options.baseURL).toBe('http://127.0.0.1:8010/v1');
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
