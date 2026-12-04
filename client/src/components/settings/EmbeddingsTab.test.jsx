import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';

vi.mock('../../services/apiSystem', () => ({
  getSettings: vi.fn().mockResolvedValue({ embeddings: { provider: 'ollama', model: '' } }),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm', () => ({
  getLocalLlmStatus: vi.fn()
    .mockResolvedValueOnce({ ollama: { models: [{ id: 'custom-embed:latest' }] }, lmstudio: { models: [] } })
    .mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { models: [] } })
    .mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { models: [{ id: 'example/custom-embedding' }] } }),
}));
vi.mock('../../services/apiCatalog', () => ({
  getCatalogStats: vi.fn().mockResolvedValue({ total: 120, withEmbeddings: 70 }),
  backfillCatalogEmbeddings: vi.fn(),
}));
vi.mock('../ui/Toast');

import EmbeddingsTab from './EmbeddingsTab.jsx';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem';
import { getLocalLlmStatus } from '../../services/apiLocalLlm';
import toast from '../ui/Toast';
import { backfillCatalogEmbeddings } from '../../services/apiCatalog';

describe('EmbeddingsTab', () => {
  it('reads installed embedding choices from the public models field for both backends', async () => {
    render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>);

    const datalist = () => document.getElementById('embeddings-model-options');
    await waitFor(() => expect(datalist().querySelector('option[value="custom-embed:latest"]')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(datalist().querySelector('option[value="custom-embed:latest"]')).toBeFalsy());
    expect(datalist().querySelector('option[value="nomic-embed-text"]')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'manual-embedding-model' } });
    expect(screen.getByLabelText('Model')).toHaveValue('manual-embedding-model');

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'lmstudio' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(datalist().querySelector('option[value="example/custom-embedding"]')).toBeTruthy());
  });

  it('blocks the form instead of showing "Disabled" when the settings read fails', async () => {
    getSettings.mockRejectedValueOnce(new Error('Server unavailable'));
    getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
    render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load embeddings settings');
    expect(screen.queryByText(/Saved: Disabled/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(patchSettingsSlice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Provider')).toHaveValue('ollama');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a failed installed-model read as a retryable error', async () => {
    getLocalLlmStatus.mockRejectedValueOnce(new Error('Ollama unreachable'))
      .mockResolvedValueOnce({ ollama: { models: [{ id: 'custom-embed:latest' }] }, lmstudio: { models: [] } });
    render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load installed models — Ollama unreachable');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(document.querySelector('option[value="custom-embed:latest"]')).toBeTruthy());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('keeps the last installed models and reports a backend whose model list failed', async () => {
    getLocalLlmStatus.mockResolvedValueOnce({ ollama: { models: [{ id: 'custom-embed:latest' }], modelsError: null }, lmstudio: { models: [] } })
      .mockResolvedValueOnce({ ollama: { models: [], modelsError: 'Ollama model list (/api/tags) returned no data' }, lmstudio: { models: [] } });
    render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>);
    await waitFor(() => expect(document.querySelector('option[value="custom-embed:latest"]')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load installed models — Ollama model list (/api/tags) returned no data');
    expect(document.querySelector('option[value="custom-embed:latest"]')).toBeTruthy();
  });
  it('treats a stopped backend as an unlisted one, not as having no models', async () => {
    getSettings.mockResolvedValueOnce({ embeddings: { provider: 'lmstudio', model: '' } });
    getLocalLlmStatus.mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { available: true, models: [{ id: 'example/custom-embedding' }], modelsError: null } })
      .mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { available: false, models: [], modelsError: null } });
    render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>);
    await waitFor(() => expect(document.querySelector('option[value="example/custom-embedding"]')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load installed models — LM Studio is not running');
    expect(document.querySelector('option[value="example/custom-embedding"]')).toBeTruthy();
  });

  describe('catalog backfill', () => {
    const renderTab = () => {
      getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
      return render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>);
    };

    it('shows coverage and drains batches until a short batch', async () => {
      backfillCatalogEmbeddings
        .mockResolvedValueOnce({ processed: 50, embedded: 50, failed: 0 })
        .mockResolvedValueOnce({ processed: 20, embedded: 20, failed: 0 });
      renderTab();
      expect(await screen.findByTestId('embedding-coverage')).toHaveTextContent('70 of 120');

      fireEvent.click(await screen.findByRole('button', { name: /Embed missing/ }));
      await waitFor(() => expect(backfillCatalogEmbeddings).toHaveBeenCalledTimes(2));
      expect(backfillCatalogEmbeddings).toHaveBeenCalledWith({ limit: 50, includeStale: false }, { silent: true });
    });

    it('requests stale rows and stops when a batch embeds nothing', async () => {
      backfillCatalogEmbeddings.mockReset();
      backfillCatalogEmbeddings.mockResolvedValueOnce({ processed: 50, embedded: 0, failed: 50 });
      renderTab();
      fireEvent.click(await screen.findByRole('button', { name: /Re-embed stale/ }));
      await waitFor(() => expect(backfillCatalogEmbeddings).toHaveBeenCalledTimes(1));
      expect(backfillCatalogEmbeddings).toHaveBeenCalledWith({ limit: 50, includeStale: true }, { silent: true });
    });

    it('disables backfill while the form has unsaved edits', async () => {
      renderTab();
      const button = await screen.findByRole('button', { name: /Embed missing/ });
      expect(button).toBeEnabled();
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'other-model' } });
      expect(button).toBeDisabled();
    });
  });

  describe('saving', () => {
    it('keeps the form dirty with the error when a save fails, and clears dirty on success', async () => {
      getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
      patchSettingsSlice.mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce({});
      render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>);
      fireEvent.change(await screen.findByLabelText('Model'), { target: { value: ' nomic-embed-text ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(patchSettingsSlice).toHaveBeenCalledWith('embeddings', { provider: 'ollama', model: 'nomic-embed-text' }, { silent: true }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('disk full')));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
      expect(screen.queryByText(/^Saved:/)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Saved: ollama · nomic-embed-text')).toBeInTheDocument();
      expect(screen.getByLabelText('Model')).toHaveValue('nomic-embed-text');
    });

    it('asks before navigating away with unsaved edits', async () => {
      getLocalLlmStatus.mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } });
      const router = createMemoryRouter([
        { path: '/settings/embeddings', element: <EmbeddingsTab /> },
        { path: '/elsewhere', element: <div>Elsewhere</div> },
      ], { initialEntries: ['/settings/embeddings'] });
      render(<RouterProvider router={router} />);
      fireEvent.change(await screen.findByLabelText('Model'), { target: { value: 'other-model' } });
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(screen.getByText('Discard your unsaved embeddings settings?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await screen.findByText('Elsewhere');
    });
  });
});
