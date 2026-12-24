import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  listUniverseSummaries: vi.fn(),
  listPipelineSeriesSummaries: vi.fn(),
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({ listUniverseSummaries: api.listUniverseSummaries }));
vi.mock('../services/apiPipeline.js', () => ({ listPipelineSeriesSummaries: api.listPipelineSeriesSummaries }));

const importerApi = vi.hoisted(() => ({
  analyzeImport: vi.fn(), classifyImport: vi.fn(), commitImport: vi.fn(), retryImporterIssues: vi.fn(),
  getImporterConfig: vi.fn(), IMPORTER_CONTENT_TYPES: ['short-story', 'novel', 'screenplay', 'comic-script'],
  IMPORTER_SOURCE_CHAR_LIMIT_FALLBACK: 100_000, CLASSIFY_SOURCE_HEAD_CHARS: 10_000,
}));
vi.mock('../services/apiImporter', () => importerApi);
const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings }));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({ ...(await importOriginal()), getActiveProvider }));
vi.mock('../hooks/useImporterProgress', () => ({
  useImporterProgress: () => ({ stages: null, reset: vi.fn() }),
  stageStatusIcon: () => null,
}));
vi.mock('../components/ui/Toast');

import Importer from './Importer';

describe('Importer list reads', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    api.listUniverseSummaries.mockRejectedValueOnce(new Error('universe offline')).mockResolvedValueOnce([]);
    api.listPipelineSeriesSummaries.mockRejectedValueOnce(new Error('series offline')).mockResolvedValueOnce([]);
    importerApi.getImporterConfig.mockResolvedValue({ sourceCharLimit: 100_000, arcRoles: [], arcShapeIds: null });
  });

  it('shows a retry row for both failed picker lists and retries each independently', async () => {
    render(<MemoryRouter><Importer /></MemoryRouter>);
    expect(await screen.findByText(/Could not load universes/)).toBeInTheDocument();
    expect(screen.getByText(/Could not load series/)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/Could not load universes/).closest('[role="alert"]').querySelector('button'));
    await waitFor(() => expect(screen.queryByText(/Could not load universes/)).toBeNull());
    fireEvent.click(screen.getByText(/Could not load series/).closest('[role="alert"]').querySelector('button'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(api.listUniverseSummaries).toHaveBeenCalledTimes(2);
    expect(api.listPipelineSeriesSummaries).toHaveBeenCalledTimes(2);
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    api.listUniverseSummaries.mockReset().mockResolvedValue([]);
    api.listPipelineSeriesSummaries.mockReset().mockResolvedValue([]);
    importerApi.analyzeImport.mockResolvedValue(null);
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));

    const { unmount } = render(<MemoryRouter><Importer /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Universe Name'), { target: { value: 'Test U' } });
    fireEvent.change(screen.getByLabelText('Series Name'), { target: { value: 'Test S' } });
    fireEvent.change(screen.getByLabelText('Source Text'), { target: { value: 'Once upon a time' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    await waitFor(() => expect(importerApi.analyzeImport).toHaveBeenCalledWith(
      expect.objectContaining({ providerOverride: 'llm', modelOverride: 'model-a', effortOverride: 'high' }),
      { silent: true },
    ));
    unmount();

    importerApi.analyzeImport.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<MemoryRouter><Importer /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Universe Name'), { target: { value: 'Test U' } });
    fireEvent.change(screen.getByLabelText('Series Name'), { target: { value: 'Test S' } });
    fireEvent.change(screen.getByLabelText('Source Text'), { target: { value: 'Once upon a time' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    await waitFor(() => expect(importerApi.analyzeImport).toHaveBeenCalledTimes(1));
    expect(importerApi.analyzeImport.mock.calls[0][0]).not.toHaveProperty('providerOverride');
    expect(importerApi.analyzeImport.mock.calls[0][0]).not.toHaveProperty('modelOverride');
  });
});
