import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  getVoiceLlmResidency: vi.fn(),
  preloadVoiceLlm: vi.fn(),
  socketHandlers: new Map(),
}));

vi.mock('../services/apiVoice', () => ({
  getVoiceLlmResidency: mocks.getVoiceLlmResidency,
  preloadVoiceLlm: mocks.preloadVoiceLlm,
}));

vi.mock('../services/socket', () => ({
  default: {
    connected: true,
    emit: vi.fn(),
    on: (event, fn) => {
      if (!mocks.socketHandlers.has(event)) mocks.socketHandlers.set(event, new Set());
      mocks.socketHandlers.get(event).add(fn);
    },
    off: (event, fn) => mocks.socketHandlers.get(event)?.delete(fn),
  },
}));

import useVoiceLlmResidency from './useVoiceLlmResidency';

function Probe(props) {
  const state = useVoiceLlmResidency(props);
  return <span data-testid="residency">{state ?? 'null'}</span>;
}

const emit = (event) => {
  for (const fn of [...(mocks.socketHandlers.get(event) || [])]) fn();
};
const settle = () => act(async () => {});

describe('useVoiceLlmResidency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.socketHandlers.clear();
    mocks.preloadVoiceLlm.mockResolvedValue({ preloading: true });
  });

  it('preloads an unloaded local model immediately when autoPreload is enabled, and only once per model choice', async () => {
    mocks.getVoiceLlmResidency.mockResolvedValue({ state: 'unloaded', runtime: 'ollama', model: 'gemma4:26b' });
    const { rerender } = render(<Probe provider="ollama" model="gemma4:26b" stage="idle" autoPreload />);
    await settle();

    expect(screen.getByTestId('residency')).toHaveTextContent('unloaded');
    expect(mocks.preloadVoiceLlm).toHaveBeenCalledTimes(1);
    expect(mocks.preloadVoiceLlm).toHaveBeenCalledWith({ silent: true });

    // Re-rendering with the same unloaded model does not spam preload requests.
    rerender(<Probe provider="ollama" model="gemma4:26b" stage="idle" autoPreload />);
    await settle();
    expect(mocks.preloadVoiceLlm).toHaveBeenCalledTimes(1);

    // Switching to another channel/model that is also unloaded preloads it immediately.
    mocks.getVoiceLlmResidency.mockResolvedValue({ state: 'unloaded', runtime: 'ollama', model: 'qwen3:14b' });
    rerender(<Probe provider="ollama" model="qwen3:14b" stage="idle" autoPreload />);
    await settle();
    expect(mocks.preloadVoiceLlm).toHaveBeenCalledTimes(2);
  });

  it('skips preload when autoPreload is off or when the model is already loaded or offline', async () => {
    mocks.getVoiceLlmResidency.mockResolvedValue({ state: 'unloaded', runtime: 'ollama', model: 'gemma4:26b' });
    const first = render(<Probe provider="ollama" model="gemma4:26b" stage="idle" />);
    await settle();
    expect(mocks.preloadVoiceLlm).not.toHaveBeenCalled();
    first.unmount();

    mocks.getVoiceLlmResidency.mockResolvedValue({ state: 'loaded', runtime: 'ollama', model: 'gemma4:26b' });
    const second = render(<Probe provider="ollama" model="gemma4:26b" stage="idle" autoPreload />);
    await settle();
    expect(mocks.preloadVoiceLlm).not.toHaveBeenCalled();

    mocks.getVoiceLlmResidency.mockResolvedValue({ state: 'offline', runtime: 'ollama', model: 'qwen3:14b' });
    second.rerender(<Probe provider="ollama" model="qwen3:14b" stage="idle" autoPreload />);
    await settle();
    expect(mocks.preloadVoiceLlm).not.toHaveBeenCalled();
  });

  it('does not reload on idle eviction alone, but warms again when the user opens the mic', async () => {
    mocks.getVoiceLlmResidency.mockResolvedValueOnce({ state: 'unloaded', runtime: 'ollama', model: 'gemma4:26b' });
    const { rerender } = render(<Probe provider="ollama" model="gemma4:26b" stage="idle" autoPreload />);
    await settle();
    expect(mocks.preloadVoiceLlm).toHaveBeenCalledTimes(1);

    // Model finishes loading into memory.
    mocks.getVoiceLlmResidency.mockResolvedValueOnce({ state: 'loaded', runtime: 'ollama', model: 'gemma4:26b' });
    act(() => emit('voice:llm:residency:changed'));
    await settle();
    expect(screen.getByTestId('residency')).toHaveTextContent('loaded');

    // Idle timeout evicts the model later while the handset sits idle: do not fight eviction.
    mocks.getVoiceLlmResidency.mockResolvedValueOnce({ state: 'unloaded', runtime: 'ollama', model: 'gemma4:26b' });
    act(() => emit('loaded-models:changed'));
    await settle();
    expect(screen.getByTestId('residency')).toHaveTextContent('unloaded');
    expect(mocks.preloadVoiceLlm).toHaveBeenCalledTimes(1);

    // Once the user opens the mic to speak, warm the evicted model right away.
    rerender(<Probe provider="ollama" model="gemma4:26b" stage="listening" autoPreload />);
    await settle();
    expect(mocks.preloadVoiceLlm).toHaveBeenCalledTimes(2);
  });
});
