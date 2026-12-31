import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDisclosure } from '../../test/openDisclosure';
import { act, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from '../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: vi.fn() }));
vi.mock('../ui/Toast');
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

import socket from '../../services/socket';

import { getProviders } from '../../services/apiProviders.js';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';
import UntrustedContentPolicyPanel from './UntrustedContentPolicyPanel';

beforeEach(() => {
  // Not clearAllMocks: it keeps an unused `...Once` value, which then fails the next test too.
  vi.resetAllMocks();
  getProviders.mockResolvedValue({ providers: [
    { id: 'local-api', name: 'Local example', type: 'api', endpoint: 'http://127.0.0.1:11434/v1', models: ['example-model'] },
    { id: 'cloud-api', name: 'Cloud example', type: 'api', endpoint: 'https://example.com/v1', models: ['example-model'], defaultModel: 'example-model' },
  ] });
  getSettings.mockResolvedValue({ untrustedContent: {
    defaults: { classifierMode: 'required', minBenignScore: 0.95 },
    sources: { 'github-pr': { maxInputChars: 50000 } },
  } });
  patchSettingsSlice.mockResolvedValue({});
});

describe('content safety policy configuration', () => {
  it('opens a linked source, reflects its effective settings in closed controls and only reports a successful save', async () => {
    const onSaved = vi.fn();
    patchSettingsSlice.mockRejectedValueOnce(new Error('offline'));
    renderView(
      <MemoryRouter initialEntries={['/models/llms/abuse?source=github-pr#abuse-policy-source']}>
        <UntrustedContentPolicyPanel onSaved={onSaved} />
      </MemoryRouter>,
    );
    const source = await screen.findByLabelText('Source');
    // The effect that moves focus runs after the commit that `findBy` sees.
    await waitFor(() => expect(source).toHaveFocus());
    expect(source).toHaveValue('github-pr');
    const score = screen.getByText('Score ≥ 0.95');
    expect(score.closest('details')).not.toHaveAttribute('open');
    await openDisclosure('Advanced screening limits');
    fireEvent.change(screen.getByLabelText('Minimum benign score'), { target: { value: '0.98' } });
    fireEvent.click(screen.getByText('Advanced screening limits'));
    expect(screen.getByText('Score ≥ 0.98').closest('details')).not.toHaveAttribute('open');
    const save = screen.getByRole('button', { name: 'Save content policies' });
    fireEvent.click(save);
    await waitFor(() => expect(save).toBeEnabled());
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
    fireEvent.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(patchSettingsSlice).toHaveBeenLastCalledWith('untrustedContent', expect.objectContaining({
      sources: { 'github-pr': { maxInputChars: 50000, minBenignScore: 0.98 } },
    }));
  });

  it('saves a private source override while preserving other policies and excluding cloud providers', async () => {
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'email' } });
    const provider = screen.getByLabelText('Analysis API provider');
    expect(within(provider).queryByRole('option', { name: 'Cloud example' })).not.toBeInTheDocument();
    fireEvent.change(provider, { target: { value: 'local-api' } });
    fireEvent.change(screen.getByLabelText('Classifier requirement'), { target: { value: 'optional' } });
    expect(screen.getByText(/Those checks miss attacks/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { classifierMode: 'required', minBenignScore: 0.95 },
      sources: {
        'github-pr': { maxInputChars: 50000 },
        email: { providerId: 'local-api', model: null, classifierMode: 'optional' },
      },
    }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save content policies' })).toBeDisabled());
  });

  it('adds an actor preset limited to eligible providers and saves it with the policies', async () => {
    getProviders.mockResolvedValueOnce({ providers: [
      { id: 'local-api', name: 'Local example', type: 'api', endpoint: 'http://127.0.0.1:11434/v1', models: ['example-model'] },
      { id: 'cli-agent', name: 'CLI example', type: 'cli' },
    ] });
    const onActorPresetsSaved = vi.fn();
    render(<UntrustedContentPolicyPanel onActorPresetsSaved={onActorPresetsSaved} />);
    expect(screen.queryByTestId('actor-presets-unsaved')).not.toBeInTheDocument();
    await screen.findByLabelText('Source');
    await openDisclosure('Actor presets');
    fireEvent.click(await screen.findByTestId('actor-preset-add'));
    // Adding only edits the form: nothing is stored or reported until the save.
    expect(screen.getByTestId('actor-presets-unsaved')).toHaveTextContent('Save to update presets');
    expect(onActorPresetsSaved).not.toHaveBeenCalled();
    const provider = screen.getByTestId('actor-preset-provider-0');
    expect(within(provider).queryByRole('option', { name: 'CLI example' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('actor-preset-id-0'), { target: { value: 'Reply-Draft' } });
    fireEvent.change(screen.getByTestId('actor-preset-effort-0'), { target: { value: 'high' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', expect.objectContaining({
      actorPresets: [{ id: 'reply-draft', providerId: 'local-api', model: 'example-model', effort: 'high' }],
    })));
    await waitFor(() => expect(onActorPresetsSaved).toHaveBeenCalledWith(['reply-draft']));
    await waitFor(() => expect(screen.queryByTestId('actor-presets-unsaved')).not.toBeInTheDocument());
  });

  it('blocks saving duplicate or invalid preset ids', async () => {
    render(<UntrustedContentPolicyPanel />);
    await screen.findByLabelText('Source');
    await openDisclosure('Actor presets');
    fireEvent.click(await screen.findByTestId('actor-preset-add'));
    fireEvent.click(screen.getByTestId('actor-preset-add'));
    fireEvent.change(screen.getByTestId('actor-preset-id-1'), { target: { value: 'preset-1' } });
    expect(screen.getByText('Use unique lowercase letters, digits and hyphens.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save content policies' })).toBeDisabled();
  });

  it('shows what Automatic resolves to, skipping an eligible provider without a default model', async () => {
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'github-pr' } });
    expect(await screen.findByText(/Resolves to Cloud example with model example-model/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'email' } });
    expect(screen.getByRole('status')).toHaveTextContent('No eligible API provider has a default model');
    fireEvent.change(screen.getByLabelText('Analysis API provider'), { target: { value: 'local-api' } });
    expect(screen.getByRole('status')).toHaveTextContent('The pinned provider has no default model');
  });

  it('shows the recommended Splash and Inkling pair as the effective Automatic choice', async () => {
    getProviders.mockResolvedValueOnce({ providers: [
      {
        id: 'ollama', name: 'Ollama', type: 'api', endpoint: 'http://127.0.0.1:11434/v1',
        defaultModel: 'example-local', untrustedContentWindows: { defaultWindow: 32_768 },
      },
      {
        id: 'splash', name: 'Splash (local)', type: 'api', endpoint: 'http://127.0.0.1:8001/v1',
        defaultModel: 'example-other', models: ['inkling2-mini'],
        untrustedContentWindows: { defaultWindow: 4_096, byModel: { 'inkling2-mini': 65_536 } },
      },
    ] });
    render(<UntrustedContentPolicyPanel />);
    expect(await screen.findByText('Resolves to Splash (local) with model inkling2-mini.')).toBeInTheDocument();
    expect(screen.getByLabelText('Analysis API provider')).toHaveValue('');
    expect(screen.getByText(/Automatic prefers local Splash with Inkling 2 Mini/)).toBeInTheDocument();
  });

  it('uses the model-specific window for Automatic and keeps private sources on loopback', async () => {
    getProviders.mockResolvedValueOnce({ providers: [
      {
        id: 'local-api', name: 'Local example', type: 'api', endpoint: 'http://127.0.0.1:11434/v1',
        defaultModel: 'small', models: ['small', 'wide'],
        untrustedContentWindows: { defaultWindow: 4_096, byModel: { wide: 32_768 } },
      },
      {
        id: 'cloud-api', name: 'Cloud example', type: 'api', endpoint: 'https://example.com/v1',
        defaultModel: 'large', untrustedContentWindows: { defaultWindow: 32_768, byModel: {} },
      },
    ] });
    getSettings.mockResolvedValueOnce({ untrustedContent: { sources: { 'github-issue': { model: 'wide' } } } });
    render(<UntrustedContentPolicyPanel />);
    const source = await screen.findByLabelText('Source');
    fireEvent.change(source, { target: { value: 'github-pr' } });
    expect(await screen.findByText('Resolves to Cloud example with model large.')).toBeInTheDocument();
    fireEvent.change(source, { target: { value: 'github-issue' } });
    expect(screen.getByText('Resolves to Local example with model wide.')).toBeInTheDocument();
    fireEvent.change(source, { target: { value: 'email' } });
    expect(screen.getByText('Resolves to Local example with model small.')).toBeInTheDocument();
  });

  it('updates the resolved model on provider changes and keeps unsaved source settings', async () => {
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'email' } });
    fireEvent.change(screen.getByLabelText('Classifier requirement'), { target: { value: 'optional' } });
    expect(screen.getByRole('status')).toHaveTextContent('No eligible API provider has a default model');
    getProviders.mockResolvedValueOnce({ providers: [
      { id: 'local-api', name: 'Local example', type: 'api', endpoint: 'http://127.0.0.1:11434/v1', defaultModel: 'local-text' },
    ] });
    await act(async () => { socket.emit('providers:changed'); });
    expect(await screen.findByText('Resolves to Local example with model local-text.')).toBeInTheDocument();
    expect(screen.getByLabelText('Classifier requirement')).toHaveValue('optional');
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(patchSettingsSlice).not.toHaveBeenCalled();
  });

  it('offers a provider-list retry after a failed read', async () => {
    getProviders.mockRejectedValueOnce(new Error('unavailable'));
    render(<UntrustedContentPolicyPanel />);
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Could not load analysis providers');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Resolves to Cloud example with model example-model.')).toBeInTheDocument();
  });

  it('requires loaded settings before editing and supports a failed-read retry', async () => {
    getSettings.mockRejectedValueOnce(new Error('unavailable'));
    render(<UntrustedContentPolicyPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
    expect(screen.queryByRole('button', { name: 'Save content policies' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Source')).toBeInTheDocument();
    expect(patchSettingsSlice).not.toHaveBeenCalled();
  });

  it('shows message-family defaults for private channels and resets a source back to that inheritance', async () => {
    getSettings.mockResolvedValueOnce({ untrustedContent: {
      defaults: { providerId: 'cloud-api', model: 'cloud-model', minBenignScore: 0.9 },
      sources: {
        messages: { providerId: 'local-api', classifierMode: 'required', minBenignScore: 0.98 },
        signal: { classifierMode: 'optional' },
      },
    } });
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'signal' } });
    const provider = screen.getByLabelText('Analysis API provider');
    expect(provider).toHaveValue('');
    expect(within(provider).getByRole('option', { name: 'Inherited · message defaults — Local example' })).toBeInTheDocument();
    await openDisclosure('Advanced screening limits');
    expect(screen.getByLabelText('Minimum benign score')).toHaveValue(0.98);
    fireEvent.click(screen.getByRole('button', { name: 'Use message defaults for this source' }));
    expect(screen.getByLabelText('Classifier requirement')).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Required · message defaults' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { providerId: 'cloud-api', model: 'cloud-model', minBenignScore: 0.9 },
      sources: { messages: { providerId: 'local-api', classifierMode: 'required', minBenignScore: 0.98 } },
    }));
  });

  it('resets provider atomically with incompatible or null local model and renders non-contradictory inherited model label', async () => {
    getProviders.mockResolvedValueOnce({ providers: [
      {
        id: 'cloud-api', name: 'Cloud example', type: 'api', endpoint: 'https://example.com/v1',
        defaultModel: 'cloud-default', models: ['cloud-default', 'cloud-alt'],
      },
      {
        id: 'splash', name: 'Splash (local)', type: 'api', endpoint: 'http://127.0.0.1:8001/v1',
        defaultModel: 'splash-default', models: ['splash-default', 'splash-alt'],
      },
    ] });
    getSettings.mockResolvedValueOnce({ untrustedContent: {
      defaults: { providerId: 'cloud-api', model: 'cloud-alt' },
      sources: {
        'github-pr': { providerId: 'splash', model: 'splash-alt', classifierMode: 'optional' },
        'github-issue': { providerId: 'splash', model: null },
      },
    } });
    render(<UntrustedContentPolicyPanel />);
    const source = await screen.findByLabelText('Source');
    fireEvent.change(source, { target: { value: 'github-pr' } });
    expect(screen.getByLabelText('Analysis API provider')).toHaveValue('splash');
    expect(screen.getByLabelText('Model')).toHaveValue('splash-alt');
    expect(screen.getByText('Resolves to Splash (local) with model splash-alt.')).toBeInTheDocument();

    // Resetting provider atomically drops both providerId and the incompatible splash-alt model.
    fireEvent.click(screen.getByRole('button', { name: 'Reset provider' }));
    const provider = screen.getByLabelText('Analysis API provider');
    const model = screen.getByLabelText('Model');
    expect(provider).toHaveValue('');
    expect(model).toHaveValue('');
    expect(within(provider).getByRole('option', { name: 'Inherited · shared defaults — Cloud example' })).toBeInTheDocument();
    const inheritedModelOption = within(model).getByRole('option', { name: 'Inherited · shared defaults — cloud-alt' });
    expect(inheritedModelOption).toBeInTheDocument();
    expect(inheritedModelOption.textContent).not.toContain('cloud-default');
    expect(screen.getByText('Resolves to Cloud example with model cloud-alt.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset model' })).not.toBeInTheDocument();

    // Resetting provider when the source pinned an explicit null model also clears model to re-inherit cloud-alt.
    fireEvent.change(source, { target: { value: 'github-issue' } });
    expect(screen.getByText('Resolves to Splash (local) with model splash-default.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset provider' }));
    expect(screen.getByText('Resolves to Cloud example with model cloud-alt.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { providerId: 'cloud-api', model: 'cloud-alt' },
      sources: {
        'github-pr': { classifierMode: 'optional' },
        'github-issue': {},
      },
    }));
  });

  it('resets provider and model overrides individually and keeps explicit Automatic selectable over a pinned default', async () => {
    getSettings.mockResolvedValueOnce({ untrustedContent: {
      defaults: { providerId: 'cloud-api', model: 'example-model' },
      sources: {
        'github-pr': { providerId: 'local-api', model: 'example-model', classifierMode: 'optional' },
      },
    } });
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'github-pr' } });
    expect(screen.getByLabelText('Analysis API provider')).toHaveValue('local-api');
    expect(screen.getByLabelText('Model')).toHaveValue('example-model');

    // Resetting only model drops the model key while preserving providerId and classifierMode.
    fireEvent.click(screen.getByRole('button', { name: 'Reset model' }));
    expect(screen.getByLabelText('Model')).toHaveValue('');
    expect(screen.getByLabelText('Analysis API provider')).toHaveValue('local-api');

    // Resetting provider drops providerId and restores inheritance from shared defaults.
    fireEvent.click(screen.getByRole('button', { name: 'Reset provider' }));
    const provider = screen.getByLabelText('Analysis API provider');
    expect(provider).toHaveValue('');
    expect(within(provider).getByRole('option', { name: 'Inherited · shared defaults — Cloud example' })).toBeInTheDocument();

    // Choosing explicit Automatic overrides the pinned default with providerId: null.
    fireEvent.click(screen.getByRole('button', { name: 'Override with Automatic' }));
    expect(within(provider).getByRole('option', { name: 'Automatic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset provider' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { providerId: 'cloud-api', model: 'example-model' },
      sources: {
        'github-pr': { providerId: null, model: null, classifierMode: 'optional' },
      },
    }));
  });

  it('saves a per-source scorer mode and margin, and warns about the skip posture', async () => {
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'github-issue' } });
    await openDisclosure('Local decision scorer');
    fireEvent.change(screen.getByLabelText('Local scorer'), { target: { value: 'prefer' } });
    expect(screen.queryByText(/Skipped items are reported/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Local scorer'), { target: { value: 'only' } });
    // The skip posture is the one an operator can misread as "no action needed".
    expect(screen.getByText(/Skipped items are reported/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Minimum decision margin'), { target: { value: '0.4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { classifierMode: 'required', minBenignScore: 0.95 },
      sources: {
        'github-pr': { maxInputChars: 50000 },
        'github-issue': { jevMode: 'only', jevMinMargin: 0.4 },
      },
    }));
  });

  it('lists Stacker News as a public source and still offers a cloud API provider', async () => {
    render(<UntrustedContentPolicyPanel />);
    const source = await screen.findByLabelText('Source');
    expect(within(source).getByRole('option', { name: 'Stacker News' })).toBeInTheDocument();
    expect(within(source).queryByRole('option', { name: 'Moltbook' })).toBeNull();
    fireEvent.change(source, { target: { value: 'stacker-news' } });
    expect(within(screen.getByLabelText('Analysis API provider')).getByRole('option', { name: 'Cloud example' })).toBeEnabled();
    expect(screen.getByText(/Cloud APIs may receive public sources/)).toBeInTheDocument();
  });

  it('drops a cleared scorer field instead of pinning an empty value', async () => {
    getSettings.mockResolvedValueOnce({ untrustedContent: {
      defaults: { jevMode: 'prefer' },
      sources: { email: { jevMode: 'only', jevMinMargin: 0.7 } },
    } });
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'email' } });
    await openDisclosure('Local decision scorer');
    const margin = screen.getByLabelText('Minimum decision margin');
    fireEvent.change(margin, { target: { value: '' } });
    expect(margin).toHaveValue(null);
    // Leaving the blank box shows what the source now inherits (nothing here).
    fireEvent.blur(margin);
    expect(margin).toHaveValue(null);
    fireEvent.change(screen.getByLabelText('Local scorer'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    // Re-inheriting means the KEY is gone: a persisted null would be layered on
    // top of the default it is supposed to defer to.
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { jevMode: 'prefer' },
      sources: { email: {} },
    }));
  });

  it('clears a single screening limit by blanking or clicking Reset while preserving sibling overrides', async () => {
    getSettings.mockResolvedValueOnce({ untrustedContent: {
      defaults: { classifierMode: 'required', minBenignScore: 0.95, maxInputChars: 120000 },
      sources: {
        'github-pr': {
          classifierMode: 'optional',
          minBenignScore: 0.98,
          maxInputChars: 50000,
        },
      },
    } });
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'github-pr' } });
    await openDisclosure('Advanced screening limits');

    const scoreInput = screen.getByLabelText('Minimum benign score');
    const inputLimit = screen.getByLabelText('Input limit (characters)');
    const outputLimit = screen.getByLabelText('Output limit (characters)');
    expect(scoreInput).toHaveAttribute('placeholder', '0.95');
    expect(inputLimit).toHaveAttribute('placeholder', '120000');
    expect(outputLimit).toHaveAttribute('placeholder', '32000');
    expect(scoreInput).not.toBeRequired();
    expect(inputLimit).not.toBeRequired();
    expect(outputLimit).not.toBeRequired();

    // Only overridden limits show an inline Reset button.
    expect(screen.getByRole('button', { name: 'Reset minimum benign score' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset input limit (characters)' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset output limit (characters)' })).not.toBeInTheDocument();

    // Clicking Reset drops only that key and restores the inherited default immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Reset minimum benign score' }));
    expect(scoreInput).toHaveValue(0.95);
    expect(screen.queryByRole('button', { name: 'Reset minimum benign score' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset input limit (characters)' })).toBeInTheDocument();

    // Clearing the box and saving before blur deletes the key without HTML5 valueMissing blocking submit.
    fireEvent.change(inputLimit, { target: { value: '' } });
    expect(inputLimit).toHaveValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { classifierMode: 'required', minBenignScore: 0.95, maxInputChars: 120000 },
      sources: { 'github-pr': { classifierMode: 'optional' } },
    }));

    // Blurring the blank input restores the inherited default visually.
    fireEvent.blur(inputLimit);
    expect(inputLimit).toHaveValue(120000);
  });

  it('does not mark the form dirty when clearing an already inherited screening limit', async () => {
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'email' } });
    await openDisclosure('Advanced screening limits');

    const scoreInput = screen.getByLabelText('Minimum benign score');
    expect(scoreInput).toHaveValue(0.95);
    expect(screen.queryByRole('button', { name: 'Reset minimum benign score' })).not.toBeInTheDocument();

    fireEvent.change(scoreInput, { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Save content policies' })).toBeDisabled();
    expect(screen.queryByText('Unsaved')).not.toBeInTheDocument();

    fireEvent.blur(scoreInput);
    expect(scoreInput).toHaveValue(0.95);
  });

  it('clears a shared-defaults screening limit back to the built-in fallback and opens disclosure on invalid input', async () => {
    render(<UntrustedContentPolicyPanel />);
    await screen.findByLabelText('Source');
    await openDisclosure('Advanced screening limits');

    const scoreInput = screen.getByLabelText('Minimum benign score');
    expect(scoreInput).toHaveValue(0.95);
    expect(scoreInput).toHaveAttribute('placeholder', '0.9');
    expect(screen.queryByRole('button', { name: 'Reset minimum benign score' })).not.toBeInTheDocument();

    // Out-of-range values still fire onInvalid and reopen a closed disclosure.
    fireEvent.change(scoreInput, { target: { value: '0.5' } });
    const details = scoreInput.closest('details');
    details.open = false;
    fireEvent.invalid(scoreInput);
    expect(details).toHaveAttribute('open');

    // Clearing removes the key from config.defaults and restores the built-in 0.9 fallback on blur.
    fireEvent.change(scoreInput, { target: { value: '' } });
    fireEvent.blur(scoreInput);
    expect(scoreInput).toHaveValue(0.9);

    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { classifierMode: 'required' },
      sources: { 'github-pr': { maxInputChars: 50000 } },
    }));
  });

  it('preserves a screening limit override on malformed native input while still allowing true deletion and Reset', async () => {
    getSettings.mockResolvedValueOnce({ untrustedContent: {
      defaults: { classifierMode: 'required' },
      sources: {
        'github-pr': {
          minBenignScore: 0.98,
          maxInputChars: 50000,
        },
      },
    } });
    render(<UntrustedContentPolicyPanel />);
    fireEvent.change(await screen.findByLabelText('Source'), { target: { value: 'github-pr' } });
    await openDisclosure('Advanced screening limits');

    const scoreInput = screen.getByLabelText('Minimum benign score');
    expect(scoreInput).toHaveValue(0.98);

    // Simulates typing "e" after "0.98": native number input reports value="" with validity.badInput=true.
    const badInput = vi.spyOn(scoreInput.validity, 'badInput', 'get').mockReturnValue(true);
    fireEvent.input(scoreInput, { target: { value: '' } });
    fireEvent.change(scoreInput, { target: { value: '' } });
    badInput.mockRestore();

    // Override must remain intact and form must not become dirty from malformed input.
    expect(screen.getByRole('button', { name: 'Reset minimum benign score' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save content policies' })).toBeDisabled();

    // Blurring restores the preserved 0.98 override instead of falling back to inherited 0.9.
    fireEvent.blur(scoreInput);
    expect(scoreInput).toHaveValue(0.98);

    // Saving an unrelated setting preserves minBenignScore: 0.98.
    fireEvent.change(screen.getByLabelText('Classifier requirement'), { target: { value: 'optional' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('untrustedContent', {
      defaults: { classifierMode: 'required' },
      sources: {
        'github-pr': {
          classifierMode: 'optional',
          minBenignScore: 0.98,
          maxInputChars: 50000,
        },
      },
    }));

    // Genuine deletion (badInput=false) clears only minBenignScore while keeping sibling overrides.
    fireEvent.change(scoreInput, { target: { value: '' } });
    expect(screen.queryByRole('button', { name: 'Reset minimum benign score' })).not.toBeInTheDocument();
    fireEvent.blur(scoreInput);
    expect(scoreInput).toHaveValue(0.9);

    // Clicking Reset on another overridden limit still clears that override cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Reset input limit (characters)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save content policies' }));
    await waitFor(() => expect(patchSettingsSlice).toHaveBeenLastCalledWith('untrustedContent', {
      defaults: { classifierMode: 'required' },
      sources: { 'github-pr': { classifierMode: 'optional' } },
    }));
  });
});

it('asks before unsaved policies are left behind, but not when only the source changes', async () => {
  renderView(
    <MemoryRouter initialEntries={['/models/llms/abuse']}>
      <Link to="/models/status">Status</Link>
      <Routes>
        <Route path="/models/llms/abuse" element={<UntrustedContentPolicyPanel />} />
        <Route path="*" element={<p>Status page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  fireEvent.change(await screen.findByLabelText('Classifier requirement'), { target: { value: 'optional' } });
  fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'email' } });
  expect(screen.queryByRole('button', { name: 'Keep editing' })).not.toBeInTheDocument();
  await openDisclosure('Local decision scorer');
  // An unset mode is stored as "off", which the menu calls Shadow.
  expect(within(screen.getByLabelText('Local scorer')).getByRole('option', { name: 'Shadow · message defaults' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('link', { name: 'Status' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
  fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'defaults' } });
  expect(screen.getByLabelText('Classifier requirement')).toHaveValue('optional');

  fireEvent.click(screen.getByRole('link', { name: 'Status' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(await screen.findByText('Status page')).toBeInTheDocument();
  expect(patchSettingsSlice).not.toHaveBeenCalled();
});
