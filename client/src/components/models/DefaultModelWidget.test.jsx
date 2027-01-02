import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import DefaultModelWidget from './DefaultModelWidget';
import { BROWSER_PICK_KEY } from '../../hooks/useDefaultModel';

const handlers = new Map();
vi.mock('../../services/socket', () => ({ default: {
  on: (event, handler) => handlers.set(event, handler),
  off: (event) => handlers.delete(event),
} }));
const api = vi.hoisted(() => ({ active: null }));
const COMBINATION = 'claude.cli@example';
const PROVIDERS = [
  { id: 'provider-a', name: 'Provider A', defaultModel: 'model-a', effort: 'medium', toolFreeOneShot: false },
  { id: 'provider-b', name: 'Provider B', defaultModel: 'model-b', toolFreeOneShot: true },
  { id: 'moa:council', name: 'MoA: Council', type: 'moa', defaultModel: 'model-moa' },
  { id: 'selection-fast', name: 'Provider B Fast', defaultModel: 'model-b', executionSourceProviderId: 'provider-b', toolFreeOneShot: true },
];
vi.mock('../../services/apiDefaultModel.js', () => ({
  getActiveProvider: vi.fn(async () => api.active),
  setActiveProvider: vi.fn(async (id) => ({ id })),
  updateProvider: vi.fn(async (id, data) => ({ id, ...data })),
}));
vi.mock('../../hooks/useProviderModels', async () => {
  const { useState } = await import('react');
  return {
    default: ({ preferInitialProvider }) => {
      const [selectedProviderId, setId] = useState(() => preferInitialProvider(PROVIDERS)?.id || '');
      const [selectedModel, setSelectedModel] = useState(() => PROVIDERS.find((p) => p.id === selectedProviderId)?.defaultModel || '');
      const setSelectedProviderId = (id) => { setId(id); setSelectedModel(PROVIDERS.find((p) => p.id === id)?.defaultModel || ''); };
      return { providers: PROVIDERS, selectedProviderId, setSelectedProviderId, selectedModel, setSelectedModel, availableModels: [], loading: false };
    },
  };
});
// The real selector's catalog and effort lookups are its own tests' concern.
vi.mock('../ProviderModelSelector', () => ({
  default: ({ providers, selectedProviderId, selectedModel, onProviderChange, onModelChange, compose = true }) => (
    <>
      <select aria-label="Provider" value={selectedProviderId} onChange={(event) => onProviderChange(event.target.value)}>
        {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
        {(compose || selectedProviderId === COMBINATION) && <option value={COMBINATION}>Custom combination</option>}
      </select>
      <input aria-label="Model" value={selectedModel} onChange={(event) => onModelChange(event.target.value)} />
    </>
  ),
}));

import { setActiveProvider, updateProvider } from '../../services/apiDefaultModel.js';

const save = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); }); };

describe('DefaultModelWidget', () => {
  beforeEach(() => {
    api.active = PROVIDERS[0];
    localStorage.clear();
    vi.mocked(setActiveProvider).mockClear();
    vi.mocked(updateProvider).mockClear();
  });

  it('names the system default and opens the picker on it', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /Default model: Provider A · model-a · medium \(system default\)/ }));
    expect(await screen.findByLabelText('Provider')).toHaveValue('provider-a');
    expect(screen.getByLabelText('Model')).toHaveValue('model-a');
    view.unmount();
  });

  it('reopening and saving a blank model keeps Provider default', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({ providerId: 'provider-a', model: '', effort: 'medium' }));
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /this browser/ }));
    expect(await screen.findByLabelText('Model')).toHaveValue('');
    await save();
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({ providerId: 'provider-a', model: '' });
    view.unmount();
  });

  it('keeps a pick to this browser without touching the system default', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'provider-b' } });
    await save();

    expect(setActiveProvider).not.toHaveBeenCalled();
    expect(updateProvider).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({ providerId: 'provider-b', model: 'model-b' });
    expect(screen.getByRole('button', { name: /Default model: Provider B · model-b \(this browser\)/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /this browser/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use system default' }));
    expect(localStorage.getItem(BROWSER_PICK_KEY)).toBeNull();
    expect(screen.getByRole('button', { name: /Default model: Provider A · model-a · medium \(system default\)/ })).toBeInTheDocument();
    view.unmount();
  });

  it('sets the system default as the active provider and its changed default model only', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'provider-b' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'model-c' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Set as system default/ }));
    await save();

    expect(setActiveProvider).toHaveBeenCalledWith('provider-b');
    expect(updateProvider).toHaveBeenCalledWith('provider-b', { defaultModel: 'model-c' }, { silent: true });
    expect(localStorage.getItem(BROWSER_PICK_KEY)).toBeNull();
    expect(screen.getByRole('button', { name: /Default model: Provider B · model-c \(system default\)/ })).toBeInTheDocument();
    view.unmount();
  });

  it('leaves the active provider alone when its new default is refused', async () => {
    vi.mocked(updateProvider).mockRejectedValueOnce(new Error('Invalid provider data'));
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'provider-b' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'model-c' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Set as system default/ }));
    await save();

    expect(setActiveProvider).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    view.unmount();
  });

  it('saves a Speed choice’s new model on its source provider, then activates the Speed record', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'selection-fast' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'model-c' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Set as system default/ }));
    await save();

    expect(updateProvider).toHaveBeenCalledWith('provider-b', { defaultModel: 'model-c' }, { silent: true });
    expect(setActiveProvider).toHaveBeenCalledWith('selection-fast');
    expect(vi.mocked(updateProvider).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(setActiveProvider).mock.invocationCallOrder[0]);
    view.unmount();
  });

  it('only activates a Speed choice that keeps its provider defaults', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'selection-fast' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Set as system default/ }));
    await save();

    expect(updateProvider).not.toHaveBeenCalled();
    expect(setActiveProvider).toHaveBeenCalledWith('selection-fast');
    view.unmount();
  });

  it('keeps a custom combination to this browser, and reopens on it', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: COMBINATION } });
    expect(screen.getByRole('checkbox', { name: /Set as system default/ })).toBeDisabled();
    expect(screen.getByText('Save this combination as a preset to make it the system default.')).toBeInTheDocument();
    await save();
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({ providerId: COMBINATION });
    expect(setActiveProvider).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /this browser/ }));
    expect(await screen.findByLabelText('Provider')).toHaveValue(COMBINATION);
    view.unmount();
  });

  it('does not offer a custom combination once it would be the system default', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    expect(await screen.findByRole('option', { name: 'Custom combination' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Set as system default/ }));
    expect(screen.queryByRole('option', { name: 'Custom combination' })).toBeNull();
    view.unmount();
  });

  it('rereads when providers change elsewhere', async () => {
    const view = render(<DefaultModelWidget />);
    await screen.findByRole('button', { name: /Provider A/ });
    api.active = { ...PROVIDERS[1], effort: 'high' };
    await act(async () => { handlers.get('providers:changed')(); });
    await waitFor(() => expect(screen.getByRole('button', { name: /Default model: Provider B · model-b · high/ })).toBeInTheDocument());
    view.unmount();
  });

  it('resolves authoritative toolFreeOneShot for MoA, composite, and active selections without certifying uncached picker records', async () => {
    const view = render(<DefaultModelWidget />);
    fireEvent.click(await screen.findByRole('button', { name: /system default/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'provider-b' } });
    await save();
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({ providerId: 'provider-b', toolFreeOneShot: null });

    fireEvent.click(screen.getByRole('button', { name: /this browser/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'moa:council' } });
    await save();
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({ providerId: 'moa:council', toolFreeOneShot: true });

    fireEvent.click(screen.getByRole('button', { name: /this browser/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: COMBINATION } });
    await save();
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({ providerId: COMBINATION, toolFreeOneShot: true });

    fireEvent.click(screen.getByRole('button', { name: /this browser/ }));
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'provider-a' } });
    await save();
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({ providerId: 'provider-a', toolFreeOneShot: false });
    view.unmount();
  });
});
