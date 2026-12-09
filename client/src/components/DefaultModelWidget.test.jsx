import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import DefaultModelWidget from './DefaultModelWidget';
import { resolveDefaultModel } from '../hooks/useDefaultModel';

const handlers = new Map();
vi.mock('../services/socket', () => ({ default: {
  on: (event, handler) => handlers.set(event, handler),
  off: (event) => handlers.delete(event),
} }));
const api = vi.hoisted(() => ({
  settings: {},
  active: { id: 'provider-a', name: 'Provider A' },
}));
vi.mock('../services/apiAppShell.js', () => ({ getSettings: vi.fn(async () => api.settings) }));
vi.mock('../services/apiSystem.js', () => ({ patchSettingsSlice: vi.fn(async () => ({})) }));
vi.mock('../services/apiProviders.js', () => ({
  getActiveProvider: vi.fn(async () => api.active),
  setActiveProvider: vi.fn(async (id) => ({ id })),
}));
vi.mock('../hooks/useProviderModels', async () => {
  const { useState } = await import('react');
  return {
    default: ({ preferInitialProvider }) => {
      const providers = [{ id: 'provider-a', name: 'Provider A' }, { id: 'provider-b', name: 'Provider B' }];
      const [selectedProviderId, setSelectedProviderId] = useState(() => preferInitialProvider(providers)?.id || '');
      const [selectedModel, setSelectedModel] = useState('');
      return { providers, selectedProviderId, setSelectedProviderId, selectedModel, setSelectedModel, availableModels: [], loading: false };
    },
  };
});
// The real selector's catalog and effort lookups are its own tests' concern.
vi.mock('./ProviderModelSelector', () => ({
  default: ({ providers, selectedProviderId, onProviderChange }) => (
    <select aria-label="Provider" value={selectedProviderId} onChange={(event) => onProviderChange(event.target.value)}>
      {providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
    </select>
  ),
}));

import { patchSettingsSlice } from '../services/apiSystem.js';
import { setActiveProvider } from '../services/apiProviders.js';

describe('DefaultModelWidget', () => {
  beforeEach(() => {
    api.settings = {};
    api.active = { id: 'provider-a', name: 'Provider A' };
    vi.mocked(patchSettingsSlice).mockClear();
    vi.mocked(setActiveProvider).mockClear();
  });

  it('starts on Auto and saves a fixed choice as the active provider', async () => {
    const view = render(<DefaultModelWidget />);
    const chip = await screen.findByRole('button', { name: /Default model: Auto/ });
    fireEvent.click(chip);
    fireEvent.click(await screen.findByRole('radio', { name: /Use this model for everything I run/ }));
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'provider-b' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });

    expect(setActiveProvider).toHaveBeenCalledWith('provider-b');
    expect(patchSettingsSlice).toHaveBeenCalledWith('defaultModel', { mode: 'fixed', providerId: 'provider-b', model: null, effort: null }, { silent: true });
    expect(screen.getByRole('button', { name: /Default model: Provider B · default model/ })).toBeInTheDocument();
    view.unmount();
  });

  it('rereads when another device changes the default', async () => {
    const view = render(<DefaultModelWidget />);
    await screen.findByRole('button', { name: /Default model: Auto/ });
    api.settings = { defaultModel: { mode: 'fixed', providerId: 'provider-a', model: 'model-1', effort: 'high' } };
    await act(async () => { handlers.get('default-model:changed')(); });
    await waitFor(() => expect(screen.getByRole('button', { name: /Default model: Provider A · model-1 · high/ })).toBeInTheDocument());
    view.unmount();
  });

  it('drops a saved model and effort once another provider is active', () => {
    expect(resolveDefaultModel({ mode: 'fixed', providerId: 'provider-a', model: 'model-1', effort: 'high' }, 'provider-b', 'Provider B'))
      .toEqual({ mode: 'fixed', activeProviderId: 'provider-b', activeProviderName: 'Provider B', providerId: 'provider-b', model: '', effort: '' });
  });
});
