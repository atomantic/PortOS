import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiMemory', () => ({
  getEmbeddingConfig: vi.fn(),
}));

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../services/socket', () => ({ default: socket }));

import { getEmbeddingConfig } from '../../services/apiMemory';
import EmbeddingSourceNotice from './EmbeddingSourceNotice';

const handlers = new Map();
const dispatch = async (event, payload) => {
  await act(async () => {
    for (const handler of handlers.get(event) || []) handler(payload);
  });
};

describe('EmbeddingSourceNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    socket.on.mockImplementation((event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    });
    socket.off.mockImplementation((event, handler) => handlers.get(event)?.delete(handler));
  });

  it('refetches getEmbeddingConfig and updates provider/model on memory:models:changed', async () => {
    getEmbeddingConfig
      .mockResolvedValueOnce({ provider: 'ollama', model: 'nomic-embed-text' })
      .mockResolvedValueOnce({ provider: 'lmstudio', model: 'text-embedding-bge-m3' });

    render(
      <MemoryRouter>
        <EmbeddingSourceNotice />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Ollama')).toBeInTheDocument();
    expect(screen.getByText('nomic-embed-text')).toBeInTheDocument();
    expect(getEmbeddingConfig).toHaveBeenCalledTimes(1);

    await dispatch('memory:models:changed', {});

    await waitFor(() => expect(getEmbeddingConfig).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('LM Studio')).toBeInTheDocument();
    expect(screen.getByText('text-embedding-bge-m3')).toBeInTheDocument();
  });
});
