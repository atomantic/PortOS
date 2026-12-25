import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';

vi.mock('../../services/apiSystem', () => ({
  getSettings: vi.fn().mockResolvedValue({ embeddings: { provider: 'ollama', model: '' } }),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm', () => ({
  getLocalLlmStatus: vi.fn().mockResolvedValue({ ollama: { models: [] }, lmstudio: { models: [] } }),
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

// Settings load triggers a second effect for installed models. Settle both,
// along with the independent catalog stats read, before interacting with the form.
const renderTab = async () => {
  await act(async () => { render(<MemoryRouter><EmbeddingsTab /></MemoryRouter>); });
};

describe('EmbeddingsTab', () => {
  it('reads installed embedding choices from the public models field for both backends', async () => {
    getLocalLlmStatus
      .mockResolvedValueOnce({ ollama: { models: [{ id: 'custom-embed:latest' }] }, lmstudio: { models: [] } })
      .mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { models: [] } })
      .mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { models: [{ id: 'example/custom-embedding' }] } });
    await renderTab();

    const datalist = () => document.getElementById('embeddings-model-options');
    expect(datalist().querySelector('option[value="custom-embed:latest"]')).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });
    expect(datalist().querySelector('option[value="custom-embed:latest"]')).toBeFalsy();
    expect(datalist().querySelector('option[value="nomic-embed-text"]')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'manual-embedding-model' } });
    expect(screen.getByLabelText('Model')).toHaveValue('manual-embedding-model');

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'lmstudio' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });
    expect(datalist().querySelector('option[value="example/custom-embedding"]')).toBeTruthy();
  });

  it('blocks the form instead of showing "Disabled" when the settings read fails', async () => {
    getSettings.mockRejectedValueOnce(new Error('Server unavailable'));
    await renderTab();

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load embeddings settings');
    expect(screen.queryByText(/Saved: Disabled/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(patchSettingsSlice).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByLabelText('Provider')).toHaveValue('ollama');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a failed installed-model read as a retryable error', async () => {
    getLocalLlmStatus.mockRejectedValueOnce(new Error('Ollama unreachable'))
      .mockResolvedValueOnce({ ollama: { models: [{ id: 'custom-embed:latest' }] }, lmstudio: { models: [] } });
    await renderTab();

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load installed models — Ollama unreachable');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(document.querySelector('option[value="custom-embed:latest"]')).toBeTruthy();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('keeps the last installed models and reports a backend whose model list failed', async () => {
    getLocalLlmStatus.mockResolvedValueOnce({ ollama: { models: [{ id: 'custom-embed:latest' }], modelsError: null }, lmstudio: { models: [] } })
      .mockResolvedValueOnce({ ollama: { models: [], modelsError: 'Ollama model list (/api/tags) returned no data' }, lmstudio: { models: [] } });
    await renderTab();
    expect(document.querySelector('option[value="custom-embed:latest"]')).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load installed models — Ollama model list (/api/tags) returned no data');
    expect(document.querySelector('option[value="custom-embed:latest"]')).toBeTruthy();
  });
  it('treats a stopped backend as an unlisted one, not as having no models', async () => {
    getSettings.mockResolvedValueOnce({ embeddings: { provider: 'lmstudio', model: '' } });
    getLocalLlmStatus.mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { available: true, models: [{ id: 'example/custom-embedding' }], modelsError: null } })
      .mockResolvedValueOnce({ ollama: { models: [] }, lmstudio: { available: false, models: [], modelsError: null } });
    await renderTab();
    expect(document.querySelector('option[value="example/custom-embedding"]')).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load installed models — LM Studio is not running');
    expect(document.querySelector('option[value="example/custom-embedding"]')).toBeTruthy();
  });

  it('warns when Ollama or LM Studio has no installed embedding models', async () => {
    await renderTab();

    const warningLink = () => screen.getByRole('link', { name: 'Model Library' });
    expect(warningLink()).toHaveAttribute('href', '/models/llms?source=recommended');
    expect(warningLink().parentElement).toHaveTextContent('No installed embedding models detected on ollama.');
    expect(document.querySelector('option[value="nomic-embed-text"]')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'lmstudio' } });
    expect(warningLink()).toHaveAttribute('href', '/models/llms?source=recommended');
    expect(warningLink().parentElement).toHaveTextContent('No installed embedding models detected on lmstudio.');
  });

  it('hides the empty-model warning when an embedding model is installed', async () => {
    getLocalLlmStatus.mockResolvedValueOnce({
      ollama: { models: [{ id: 'custom-embed:latest' }] },
      lmstudio: { models: [{ id: 'example/custom-embedding' }] },
    });
    await renderTab();

    expect(screen.queryAllByText(/No installed embedding models detected/)).toHaveLength(0);
    expect(document.querySelector('option[value="custom-embed:latest"]')).toBeTruthy();
    expect(document.querySelector('option[value="nomic-embed-text"]')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'lmstudio' } });
    expect(screen.queryAllByText(/No installed embedding models detected/)).toHaveLength(0);
    expect(document.querySelector('option[value="example/custom-embedding"]')).toBeTruthy();
  });

  describe('catalog backfill', () => {
    it('shows coverage and drains batches until a short batch', async () => {
      backfillCatalogEmbeddings
        .mockResolvedValueOnce({ processed: 50, embedded: 50, failed: 0 })
        .mockResolvedValueOnce({ processed: 20, embedded: 20, failed: 0 });
      await renderTab();
      expect(screen.getByTestId('embedding-coverage')).toHaveTextContent('70 of 120');

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Embed missing/ })); });
      expect(backfillCatalogEmbeddings).toHaveBeenCalledTimes(2);
      expect(backfillCatalogEmbeddings).toHaveBeenCalledWith({ limit: 50, includeStale: false }, { silent: true });
    });

    it('requests stale rows and stops when a batch embeds nothing', async () => {
      backfillCatalogEmbeddings.mockReset();
      backfillCatalogEmbeddings.mockResolvedValueOnce({ processed: 50, embedded: 0, failed: 50 });
      await renderTab();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Re-embed stale/ })); });
      expect(backfillCatalogEmbeddings).toHaveBeenCalledTimes(1);
      expect(backfillCatalogEmbeddings).toHaveBeenCalledWith({ limit: 50, includeStale: true }, { silent: true });
    });

    it('disables backfill while the form has unsaved edits', async () => {
      await renderTab();
      const button = screen.getByRole('button', { name: /Embed missing/ });
      expect(button).toBeEnabled();
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'other-model' } });
      expect(button).toBeDisabled();
    });
  });

  describe('saving', () => {
    it('keeps the form dirty with the error when a save fails, and clears dirty on success', async () => {
      patchSettingsSlice.mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce({});
      await renderTab();
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: ' nomic-embed-text ' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      expect(patchSettingsSlice).toHaveBeenCalledWith('embeddings', { provider: 'ollama', model: 'nomic-embed-text' }, { silent: true });
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('disk full'));
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      expect(screen.queryByText(/^Saved:/)).not.toBeInTheDocument();

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
      expect(screen.getByText('Saved: ollama · nomic-embed-text')).toBeInTheDocument();
      expect(screen.getByLabelText('Model')).toHaveValue('nomic-embed-text');
    });

    it('asks before navigating away with unsaved edits', async () => {
      const router = createMemoryRouter([
        { path: '/settings/embeddings', element: <EmbeddingsTab /> },
        { path: '/elsewhere', element: <div>Elsewhere</div> },
      ], { initialEntries: ['/settings/embeddings'] });
      await act(async () => { render(<RouterProvider router={router} />); });
      fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'other-model' } });
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(screen.getByText('Discard your unsaved embeddings settings?')).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
      expect(screen.getByText('Elsewhere')).toBeInTheDocument();
    });
  });
});
