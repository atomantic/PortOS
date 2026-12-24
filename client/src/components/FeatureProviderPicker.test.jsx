import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FeatureProviderPicker from './FeatureProviderPicker';

const api = vi.hoisted(() => ({
  getProviders: vi.fn(),
}));

vi.mock('../services/apiProviders.js', () => ({ getProviders: api.getProviders }));

describe('FeatureProviderPicker', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fails into an error row with Retry instead of "No enabled CLI providers"', async () => {
    api.getProviders.mockRejectedValueOnce(new Error('providers 503'));
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load AI providers — providers 503');
    expect(screen.queryByText(/No enabled Claude Code or Codex CLI providers/)).not.toBeInTheDocument();

    api.getProviders.mockResolvedValue({ providers: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText(/No enabled Claude Code or Codex CLI providers/)).toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Models → Providers' })).toHaveAttribute('href', '/ai/presets');
  });

  it('preserves a saved model that is no longer listed by the provider', async () => {
    api.getProviders.mockResolvedValue({ providers: [{ id: 'claude-code', name: 'Claude Code', type: 'cli', models: ['new-model'], defaultModel: 'new-model', autofixerEligible: true }] });
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" value={{ providerId: 'claude-code', model: 'retired-model' }} onChange={vi.fn()} /></MemoryRouter>);
    expect(await screen.findByRole('option', { name: /not listed by provider/i })).toHaveValue('retired-model');
  });

  it('reports changes to the parent without persisting settings', async () => {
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
    // The parent owns the value: without a new `value` the selection does not move.
    expect(picker).toHaveValue('claude-code');
  });

  it('leaves an unset Autofixer pin to the Claude Code default and an ineligible pin unselected', async () => {
    const providers = [{ id: 'claude-code', name: 'Claude Code', type: 'cli', models: ['m1'], defaultModel: 'm1', autofixerEligible: true }];
    api.getProviders.mockResolvedValue({ providers });
    const { unmount } = render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" value={{ providerId: '', model: '' }} onChange={vi.fn()} /></MemoryRouter>);
    expect((await screen.findByRole('option', { name: /Claude Code/ })).closest('select')).toHaveValue('claude-code');
    unmount();
    render(<MemoryRouter><FeatureProviderPicker featureKey="autofixer" value={{ providerId: 'gemini', model: '' }} onChange={vi.fn()} /></MemoryRouter>);
    expect((await screen.findByRole('option', { name: /Claude Code/ })).closest('select')).toHaveValue('');
  });
});
