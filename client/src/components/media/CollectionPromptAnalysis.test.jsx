import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import CollectionPromptAnalysis from './CollectionPromptAnalysis.jsx';

const mocks = vi.hoisted(() => ({ get: vi.fn(), start: vi.fn(), cancel: vi.fn() }));
vi.mock('../../services/apiMediaCollectionAnalysis.js', () => ({
  getCollectionPromptAnalysis: mocks.get, startCollectionPromptAnalysis: mocks.start, cancelCollectionPromptAnalysis: mocks.cancel,
}));
vi.mock('../../hooks/useProviderModels', () => ({ default: () => ({
  providers: [{ id: 'local', name: 'Local vision', type: 'api', enabled: true, models: ['vision'] }],
  selectedProviderId: 'local', selectedModel: 'vision', availableModels: ['vision'],
  setSelectedProviderId: vi.fn(), setSelectedModel: vi.fn(), loading: false,
}) }));
vi.mock('../../hooks/useVisionModelIds', () => ({ default: () => ({ idsByProvider: null, defaultBackend: null }) }));
vi.mock('../ProviderModelSelector', () => ({ default: ({ selectedProviderId, selectedModel }) => <span>{selectedProviderId} · {selectedModel}</span> }));
const running = { collectionId: 'collection-1', status: 'running', phase: 'analyzing', total: 3, done: 1, saved: 1, existing: 2, failures: 0, skipped: 0, unavailable: 0 };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.get.mockResolvedValue(null);
  mocks.start.mockImplementation(async () => { mocks.get.mockResolvedValue(running); return running; });
  mocks.cancel.mockImplementation(async () => { const job = { ...running, cancelRequested: true }; mocks.get.mockResolvedValue(job); return job; });
});
const open = (onProgress = vi.fn()) => render(<MemoryRouter><CollectionPromptAnalysis collectionId="collection-1" onProgress={onProgress} /></MemoryRouter>);
it('starts a collection-wide job with the visible provider and shows progress and stop', async () => {
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Analyze missing prompts' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Start analysis' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Start analysis' }));
  await waitFor(() => expect(mocks.start).toHaveBeenCalledWith('collection-1', { providerId: 'local', model: 'vision', effort: undefined }, { silent: true }));
  expect(await screen.findByText('1 saved · 2 already had prompts')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Stop after current item' }));
  await waitFor(() => expect(mocks.cancel).toHaveBeenCalledWith('collection-1', { silent: true }));
});
it('restores progress when reopening and reports failed and remote items', async () => {
  mocks.get.mockResolvedValue({ ...running, status: 'done', done: 3, failures: 1, unavailable: 2 });
  const refresh = vi.fn();
  open(refresh);
  expect(await screen.findByText(/1 failed.*2 unavailable/)).toBeInTheDocument();
  await waitFor(() => expect(refresh).toHaveBeenCalled());
});
