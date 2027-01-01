import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render as renderView, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from '../../lib/router/index.js';

vi.mock('../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
  getProviderFallbacks: vi.fn(),
  saveProviderFallbacks: vi.fn(),
}));

import { getProviders, getProviderFallbacks, saveProviderFallbacks } from '../../services/apiProviders.js';
import ProviderFallbacks from './ProviderFallbacks';
import ProviderModelSelector from '../ProviderModelSelector';

vi.mock('../ProviderModelSelector', () => ({
  default: vi.fn((props) => (
    <div>
      <button type="button" onClick={() => props.onProviderChange('custom.route')}>Compose route</button>
      <button type="button" onClick={() => props.onModelChange('chosen-model')}>Choose model</button>
      <button type="button" onClick={() => props.onEffortChange('high')}>Choose effort</button>
      <output>{JSON.stringify([props.selectedProviderId, props.selectedModel, props.effort])}</output>
    </div>
  )),
}));

const render = (ui) => renderView(
  <MemoryRouter initialEntries={['/models/fallbacks']}>
    <Link to="/models/comparison">Comparison</Link>
    <Routes>
      <Route path="/models/fallbacks" element={ui} />
      <Route path="*" element={<p>Comparison page</p>} />
    </Routes>
  </MemoryRouter>,
);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ProviderFallbacks', () => {
  it('shows a failed read as a retryable error, never as "No fallback list yet"', async () => {
    getProviders.mockResolvedValue({ providers: [] });
    getProviderFallbacks.mockRejectedValueOnce(new Error('boom'));
    getProviderFallbacks.mockResolvedValue({ entries: [] });
    render(<ProviderFallbacks />);

    expect(await screen.findByText(/Could not load the fallback list/)).toBeInTheDocument();
    expect(screen.queryByText('No fallback list yet.')).not.toBeInTheDocument();
    expect(getProviderFallbacks).toHaveBeenCalledWith({ silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No fallback list yet.')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load the fallback list/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Providers' })).toHaveAttribute('href', '/ai/presets');
  });

  it('keeps a composed provider, model, and effort on the same row and omits its client key when saving', async () => {
    getProviders.mockResolvedValue({ providers: [
      { id: 'preset-a', enabled: true, models: [] },
      { id: 'preset-b', enabled: true, models: [] },
    ] });
    getProviderFallbacks.mockResolvedValue({ entries: [{ providerId: 'preset-a', model: 'old-model' }] });
    saveProviderFallbacks.mockResolvedValue({ entries: [{ providerId: 'custom.route', model: 'chosen-model', effort: 'high' }] });
    render(<ProviderFallbacks />);

    fireEvent.click(await screen.findByRole('button', { name: 'Compose route' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose effort' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    expect(screen.getByText('["custom.route","chosen-model","high"]')).toBeInTheDocument();
    expect(ProviderModelSelector).toHaveBeenCalledWith(expect.objectContaining({ knownProviders: expect.any(Array) }), undefined);

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveProviderFallbacks).toHaveBeenCalledWith([
      { providerId: 'custom.route', model: 'chosen-model', effort: 'high' },
    ]));
  });

  it('announces each move and hands focus to the other arrow at either end', async () => {
    getProviders.mockResolvedValue({ providers: [{ id: 'preset-a', name: 'Example preset', enabled: true, models: [] }] });
    getProviderFallbacks.mockResolvedValue({ entries: [{ providerId: 'preset-a' }, { providerId: 'preset-b' }, { providerId: 'preset-c' }] });
    render(<ProviderFallbacks />);
    const press = (name) => {
      const button = screen.getByRole('button', { name });
      button.focus();
      fireEvent.click(button);
    };
    const focused = (name) => expect(screen.getByRole('button', { name })).toHaveFocus();

    await screen.findByRole('button', { name: 'Move step 1 down' });
    press('Move step 1 down');
    expect(screen.getByText(/moved to step/)).toHaveTextContent('Example preset moved to step 2 of 3');
    focused('Move step 2 down');
    press('Move step 2 down');
    expect(screen.getByText(/moved to step/)).toHaveTextContent('Example preset moved to step 3 of 3');
    focused('Move step 3 up');
    press('Move step 3 up');
    press('Move step 2 up');
    expect(screen.getByText(/moved to step/)).toHaveTextContent('Example preset moved to step 1 of 3');
    focused('Move step 1 down');
  });

  it('keeps a step that was changed while the save ran', async () => {
    getProviders.mockResolvedValue({ providers: [{ id: 'preset-a', enabled: true, models: [] }] });
    getProviderFallbacks.mockResolvedValue({ entries: [{ providerId: 'preset-a', model: 'one' }, { providerId: 'preset-a', model: 'two' }] });
    const { promise, resolve } = Promise.withResolvers();
    saveProviderFallbacks.mockReturnValue(promise);
    render(<ProviderFallbacks />);
    fireEvent.click(await screen.findByRole('button', { name: 'Move step 1 down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove step 1' }));
    await act(async () => resolve({ entries: [{ providerId: 'preset-a', model: 'two' }, { providerId: 'preset-a', model: 'one' }] }));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('asks before a changed order is left behind, and not once it is saved', async () => {
    getProviders.mockResolvedValue({ providers: [{ id: 'preset-a', enabled: true, models: [] }] });
    getProviderFallbacks.mockResolvedValue({ entries: [{ providerId: 'preset-a', model: 'one' }, { providerId: 'preset-a', model: 'two' }] });
    saveProviderFallbacks.mockResolvedValue({ entries: [{ providerId: 'preset-a', model: 'two' }, { providerId: 'preset-a', model: 'one' }] });
    render(<ProviderFallbacks />);

    fireEvent.click(await screen.findByRole('button', { name: 'Move step 1 down' }));
    fireEvent.click(screen.getByRole('link', { name: 'Comparison' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(screen.getAllByRole('status', { name: '' })[0]).toHaveTextContent('two');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
    fireEvent.click(screen.getByRole('link', { name: 'Comparison' }));
    expect(await screen.findByText('Comparison page')).toBeInTheDocument();
  });
});
