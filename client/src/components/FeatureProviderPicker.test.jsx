import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FeatureProviderPicker from './FeatureProviderPicker';

const api = vi.hoisted(() => ({
  getProviders: vi.fn(),
  getSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));

vi.mock('../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: api.getSettings, patchSettingsSlice: api.patchSettingsSlice }));
vi.mock('./ui/Toast');

describe('FeatureProviderPicker', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fails into an error row with Retry instead of "No enabled CLI providers"', async () => {
    api.getProviders.mockRejectedValueOnce(new Error('providers 503'));
    api.getSettings.mockResolvedValue({});
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load AI providers — providers 503');
    expect(screen.queryByText(/No enabled Claude Code or Codex CLI providers/)).not.toBeInTheDocument();

    api.getProviders.mockResolvedValue({ providers: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText(/No enabled Claude Code or Codex CLI providers/)).toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'AI Providers' })).toHaveAttribute('href', '/ai/presets');
  });

  it('offers and persists only eligible Autofixer presets', async () => {
    api.getProviders.mockResolvedValue({
      providers: [
        { id: 'claude-code', name: 'Claude Code', type: 'cli', models: ['m1'], defaultModel: 'm1', autofixerEligible: true },
        { id: 'codex', name: 'Codex', type: 'cli', defaultModel: 'm2', autofixerEligible: true },
        { id: 'api', name: 'API', type: 'api', defaultModel: 'm3' },
        { id: 'disabled', name: 'Disabled CLI', type: 'cli', enabled: false },
        { id: 'gemini', name: 'Gemini CLI', type: 'cli', autofixerEligible: false },
        { id: 'claude-tui', name: 'Claude TUI', type: 'tui', autofixerEligible: false },
      ],
    });
    api.getSettings.mockResolvedValue({ autofixer: { providerId: 'gemini' } });
    api.patchSettingsSlice.mockResolvedValue({});
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" /></MemoryRouter>);

    const codex = await screen.findByRole('option', { name: /Codex/ });
    const picker = codex.closest('select');
    expect(picker).toHaveValue('');
    expect(screen.queryByRole('option', { name: /Custom combination|^API$|Disabled CLI|Gemini CLI|Claude TUI/ })).not.toBeInTheDocument();
    fireEvent.change(picker, { target: { value: 'codex' } });
    await waitFor(() => expect(api.patchSettingsSlice).toHaveBeenCalledWith('autofixer', { providerId: 'codex', model: 'm2' }));
  });

  it('does not seed the picker from defaults when only the settings read fails', async () => {
    api.getProviders.mockResolvedValue({ providers: [{ id: 'claude-code', type: 'cli', models: ['m1'], defaultModel: 'm1' }] });
    api.getSettings.mockRejectedValueOnce(new Error('settings 500'));
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('settings 500');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('in controlled mode reports the pick to onChange and never reads or writes settings', async () => {
    api.getProviders.mockResolvedValue({
      providers: [
        { id: 'claude-code', name: 'Claude Code', type: 'cli', models: ['m1'], defaultModel: 'm1', autofixerEligible: true },
        { id: 'codex', name: 'Codex', type: 'cli', defaultModel: 'm2', autofixerEligible: true },
      ],
    });
    const onChange = vi.fn();
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" value={{ providerId: 'claude-code', model: 'm1' }} onChange={onChange} /></MemoryRouter>);

    const picker = (await screen.findByRole('option', { name: /Codex/ })).closest('select');
    expect(picker).toHaveValue('claude-code');
    fireEvent.change(picker, { target: { value: 'codex' } });
    expect(onChange).toHaveBeenCalledWith({ providerId: 'codex', model: 'm2' });
    expect(api.getSettings).not.toHaveBeenCalled();
    expect(api.patchSettingsSlice).not.toHaveBeenCalled();
    // The parent owns the value: without a new `value` the selection does not move.
    expect(picker).toHaveValue('claude-code');
  });

  it('does not show Codex as selected when it is the only eligible Autofixer provider and nothing is pinned', async () => {
    api.getProviders.mockResolvedValue({ providers: [{ id: 'codex', name: 'Codex', type: 'cli', defaultModel: 'm2', autofixerEligible: true }] });
    api.getSettings.mockResolvedValue({ autofixer: {} });
    api.patchSettingsSlice.mockResolvedValue({});
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" /></MemoryRouter>);
    const picker = (await screen.findByRole('option', { name: /Codex/ })).closest('select');
    expect(picker).toHaveValue('');
    fireEvent.change(picker, { target: { value: 'codex' } });
    await waitFor(() => expect(api.patchSettingsSlice).toHaveBeenCalledWith('autofixer', { providerId: 'codex', model: 'm2' }));
  });

  it('in controlled mode leaves an unset Autofixer pin to the Claude Code default and an ineligible pin unselected', async () => {
    const providers = [{ id: 'claude-code', name: 'Claude Code', type: 'cli', models: ['m1'], defaultModel: 'm1', autofixerEligible: true }];
    api.getProviders.mockResolvedValue({ providers });
    const { unmount } = render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" value={{ providerId: '', model: '' }} onChange={vi.fn()} /></MemoryRouter>);
    expect((await screen.findByRole('option', { name: /Claude Code/ })).closest('select')).toHaveValue('claude-code');
    unmount();
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" value={{ providerId: 'gemini', model: '' }} onChange={vi.fn()} /></MemoryRouter>);
    expect((await screen.findByRole('option', { name: /Claude Code/ })).closest('select')).toHaveValue('');
  });
});
