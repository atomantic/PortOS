import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import CollectionPromptAnalysis from './CollectionPromptAnalysis.jsx';

const mocks = vi.hoisted(() => ({ get: vi.fn(), start: vi.fn(), cancel: vi.fn() }));
vi.mock('../../services/apiMediaCollectionAnalysis.js', () => ({
  getCollectionPromptAnalysis: mocks.get, startCollectionPromptAnalysis: mocks.start, cancelCollectionPromptAnalysis: mocks.cancel,
}));
vi.mock('../../services/apiCore.js', async (importOriginal) => ({
  ...await importOriginal(), request: vi.fn().mockResolvedValue({ options: [] }),
}));
vi.mock('../../services/apiProviders.js', async (importOriginal) => ({
  ...await importOriginal(), getProviders: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm.js', () => ({ getVisionModels: vi.fn(), getToolUseModels: vi.fn() }));
import { getProviders } from '../../services/apiProviders.js';
import { getVisionModels } from '../../services/apiLocalLlm.js';
const opaqueModel = `local-gguf-${'a'.repeat(64)}`;
const splash = {
  id: 'splash-8010-claude', name: 'Splash custom', enabled: true, type: 'cli', command: 'claude', splashBacked: true,
  endpoint: 'http://127.0.0.1:8010/v1', defaultModel: opaqueModel, models: [opaqueModel, `local/${opaqueModel}`],
  splashServing: { available: true, models: [opaqueModel, `local/${opaqueModel}`] },
};
const running = { collectionId: 'collection-1', status: 'running', phase: 'analyzing', total: 3, done: 1, saved: 1, existing: 2, failures: 0, skipped: 0, unavailable: 0 };
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  getProviders.mockResolvedValue({ providers: [{ id: 'local', name: 'Local vision', type: 'api', enabled: true, defaultModel: 'vision', models: ['vision'] }] });
  getVisionModels.mockResolvedValue({ models: [] });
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

it('selects the actual custom Splash model after per-slot vision discovery, not a primary model or stale preference', async () => {
  localStorage.setItem('portos:collectionPromptAnalysisSelection', JSON.stringify({ providerId: splash.id, model: 'inkling2-mini' }));
  getProviders.mockResolvedValue({ providers: [splash] });
  let resolveVision;
  getVisionModels.mockImplementation(() => new Promise(resolve => { resolveVision = resolve; }));
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Analyze missing prompts' }));
  const start = screen.getByRole('button', { name: 'Start analysis' });
  await screen.findByText('Checking image-capable models…');
  expect(start).toBeDisabled();
  resolveVision({ models: [
    { backend: 'splash', providerId: splash.id, id: opaqueModel },
    { backend: 'splash', providerId: splash.id, id: `local/${opaqueModel}` },
  ], disabledProviderIds: ['primary-splash'] });
  await waitFor(() => expect(start).toBeEnabled());
  expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue(opaqueModel);
  fireEvent.click(start);
  await waitFor(() => expect(mocks.start).toHaveBeenCalledWith('collection-1', { providerId: splash.id, model: opaqueModel, effort: undefined }, { silent: true }));
});

it('explains why analysis is blocked if the custom slot reports no vision', async () => {
  getProviders.mockResolvedValue({ providers: [splash] });
  getVisionModels.mockResolvedValue({ models: [{ backend: 'splash', providerId: 'primary-splash', id: opaqueModel }], disabledProviderIds: [splash.id] });
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Analyze missing prompts' }));
  expect(await screen.findByText(/No image-capable model is available/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Start analysis' })).toBeDisabled();
  expect(mocks.start).not.toHaveBeenCalled();
});
