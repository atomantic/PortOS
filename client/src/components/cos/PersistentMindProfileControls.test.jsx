import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  updateCosConfig: vi.fn(),
}));
const localLlm = vi.hoisted(() => ({
  getLocalLlmStatus: vi.fn(),
  getToolUseModels: vi.fn(),
}));
const providerHook = vi.hoisted(() => ({
  setSelectedProviderId: vi.fn(),
  setSelectedModel: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('../../services/apiAgents.js', () => ({ updateCosConfig: api.updateCosConfig }));
vi.mock('../../services/apiLocalLlm', () => localLlm);
vi.mock('../../hooks/useProviderModels', () => ({
  default: () => ({
    providers: [{
      id: 'ollama',
      name: 'Ollama',
      type: 'api',
      endpoint: 'http://localhost:11434/v1',
      defaultModel: 'qwen3.6:35b',
      models: ['qwen3.6:35b', 'gemma3:4b'],
    }, {
      id: 'codex', name: 'Codex CLI', type: 'cli', toolFreeOneShot: false, authoringOneShot: true,
    }, {
      id: 'claude', name: 'Claude Code', type: 'cli', toolFreeOneShot: true, authoringOneShot: true, defaultModel: 'claude-example',
    }, {
      id: 'other-cli', name: 'Other CLI', type: 'cli', toolFreeOneShot: false, authoringOneShot: false,
    }],
    availableModels: ['qwen3.6:35b', 'gemma3:4b'],
    setSelectedProviderId: providerHook.setSelectedProviderId,
    setSelectedModel: providerHook.setSelectedModel,
  }),
}));
vi.mock('../ui/Toast', () => ({ default: toast }));

import PersistentMindProfileControls from './PersistentMindProfileControls.jsx';

describe('PersistentMindProfileControls', () => {
  it('offers Codex only with read-only provider tools enabled and retains a blocked pin', async () => {
    api.updateCosConfig.mockResolvedValue({});
    localLlm.getToolUseModels.mockResolvedValue({ models: [] });
    localLlm.getLocalLlmStatus.mockResolvedValue({});
    const profile = { enabled: true, providerId: 'ollama', model: 'qwen3.6:35b' };
    const { rerender } = render(<PersistentMindProfileControls profile={profile} />);
    const toggle = screen.getByRole('checkbox', { name: 'Allow read-only provider tools' });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole('option', { name: 'Codex CLI' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Claude Code' })).toBeEnabled();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindProfile: expect.objectContaining({ allowSandboxedProviderTools: true }),
    }, { silent: true });
    expect(screen.getByRole('option', { name: 'Codex CLI' })).toBeEnabled();
    expect(screen.queryByRole('option', { name: 'Other CLI' })).not.toBeInTheDocument();

    rerender(<PersistentMindProfileControls profile={{ ...profile, providerId: 'codex', allowSandboxedProviderTools: true }} />);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(screen.getByRole('combobox', { name: 'AI provider' })).toHaveValue('codex');
    expect(screen.getByRole('option', { name: /Codex CLI/ })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('The saved provider requires read-only provider tools');
  });

  it('pins the chosen provider\'s default model so a provider pick alone is runnable', async () => {
    api.updateCosConfig.mockResolvedValue({});
    localLlm.getToolUseModels.mockResolvedValue({ models: [] });
    localLlm.getLocalLlmStatus.mockResolvedValue({});
    render(<PersistentMindProfileControls profile={{ enabled: true, providerId: 'ollama', model: 'qwen3.6:35b' }} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'AI provider' }), { target: { value: 'claude' } });
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindProfile: expect.objectContaining({ providerId: 'claude', model: 'claude-example' }),
    }, { silent: true }));
  });

  it('saves wake cadence without sending resolved runtime status fields', async () => {
    api.updateCosConfig.mockClear();
    api.updateCosConfig.mockResolvedValue({});
    localLlm.getToolUseModels.mockResolvedValue({ models: [] });
    localLlm.getLocalLlmStatus.mockResolvedValue({});
    const onSaved = vi.fn();
    const stored = {
      schemaVersion: 1,
      enabled: true,
      providerId: 'ollama',
      model: 'qwen3.6:35b',
      effort: 'medium',
      thinkingInterface: 'text',
      allowSandboxedProviderTools: true,
      wakeIntervalMinutes: 30,
    };
    render(<PersistentMindProfileControls profile={{
      ...stored, effectiveModel: 'qwen3.6:35b', ready: true, readyError: null,
    }} onSaved={onSaved} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Wake cadence' }), { target: { value: '60' } });
    const expected = { ...stored, wakeIntervalMinutes: 60 };
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindProfile: expected,
    }, { silent: true }));
    expect(onSaved).toHaveBeenCalledWith(expected);
  });

  it('shows runtime capabilities and the local recommendation for the selected model', async () => {
    api.updateCosConfig.mockResolvedValue({ success: true });
    localLlm.getToolUseModels.mockResolvedValue({
      models: [{ providerId: 'ollama', id: 'qwen3.6:35b' }],
    });
    localLlm.getLocalLlmStatus.mockResolvedValue({
      ollama: {
        models: [{ id: 'qwen3.6:35b', capabilities: ['chat', 'tools', 'vision', 'reasoning'] }],
        recommendations: { editorial: { id: 'qwen3.6:35b', reason: 'Best fit for local text work.' } },
      },
      lmstudio: { models: [] },
    });

    render(
      <PersistentMindProfileControls
        profile={{ enabled: true, providerId: 'ollama', model: 'qwen3.6:35b', effort: 'medium', thinkingInterface: 'text' }}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('model-capability-summary')).toBeInTheDocument());
    expect(screen.getByLabelText('Chat')).toBeInTheDocument();
    expect(screen.getByLabelText('Tool use')).toBeInTheDocument();
    expect(screen.getByLabelText('Vision')).toBeInTheDocument();
    expect(screen.getByLabelText('Reasoning')).toBeInTheDocument();
    expect(screen.getByText('★ Recommended local model')).toBeInTheDocument();
    expect(screen.getByText('Best fit for local text work.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('option', { name: /qwen3\.6:35b.*tool use/i })).toBeInTheDocument());
  });

  it('keeps an unpinned model visibly unselected even when the provider has a default', async () => {
    localLlm.getToolUseModels.mockResolvedValue({ models: [] });
    localLlm.getLocalLlmStatus.mockResolvedValue({
      ollama: {
        models: [{ id: 'qwen3.6:35b', capabilities: ['chat', 'tools'] }],
        recommendations: { editorial: { id: 'qwen3.6:35b', reason: 'Best fit for local text work.' } },
      },
      lmstudio: { models: [] },
    });

    render(
      <PersistentMindProfileControls
        profile={{ enabled: true, providerId: 'ollama', model: '', effort: '', thinkingInterface: 'text' }}
      />,
    );

    await waitFor(() => expect(screen.getByText('Choose a provider and model to see capability badges and the available recommendation.')).toBeInTheDocument());
    expect(screen.queryByText('★ Recommended local model')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Tool use')).not.toBeInTheDocument();
  });
});
