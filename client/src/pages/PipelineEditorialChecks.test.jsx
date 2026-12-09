import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
  listPipelineSeries: vi.fn(),
  getEditorialChecks: vi.fn(),
  getEditorialChecksRunStatus: vi.fn(),
  getPipelineManuscriptReview: vi.fn(),
  startEditorialChecksRun: vi.fn(),
}));

vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: (...args) => api.getSettings(...args),
}));
vi.mock('../services/apiProviders.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: (...args) => api.getActiveProvider(...args),
}));
vi.mock('../services/apiPipeline.js', () => ({
  listPipelineSeries: (...args) => api.listPipelineSeries(...args),
  updatePipelineSeries: vi.fn(),
  getEditorialChecks: (...args) => api.getEditorialChecks(...args),
  patchEditorialCheck: vi.fn(),
  createEditorialCustomCheck: vi.fn(),
  updateEditorialCustomCheck: vi.fn(),
  deleteEditorialCustomCheck: vi.fn(),
  previewEditorialCustomCheck: vi.fn(),
  startEditorialChecksRun: (...args) => api.startEditorialChecksRun(...args),
  cancelEditorialChecksRun: vi.fn(),
  getEditorialChecksRunStatus: (...args) => api.getEditorialChecksRunStatus(...args),
  editorialChecksRunSseUrl: (id) => `/api/pipeline/series/${id}/editorial-checks/progress`,
  getPipelineManuscriptReview: (...args) => api.getPipelineManuscriptReview(...args),
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({ getUniverse: vi.fn() }));
vi.mock('../hooks/usePipelineProgress', () => ({
  usePipelineProgress: () => ({ latest: null, closed: false }),
}));
vi.mock('../components/pipeline/editorial/EditorialHealthPanel', () => ({ default: () => null }));
vi.mock('../components/ui/Toast');

import PipelineEditorialChecks from './PipelineEditorialChecks';

const renderPage = () => render(
  <MemoryRouter initialEntries={['/pipeline/editorial-checks?series=ser-1']}>
    <PipelineEditorialChecks />
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  api.getSettings.mockResolvedValue({});
  api.getActiveProvider.mockResolvedValue({ id: 'api-1', name: 'Example API' });
  api.listPipelineSeries.mockResolvedValue([{ id: 'ser-1', title: 'Example Series' }]);
  api.getEditorialChecks.mockResolvedValue({
    checks: [{ id: 'chk-1', label: 'Continuity', scope: 'series', category: 'continuity', enabled: true }],
  });
  api.getEditorialChecksRunStatus.mockResolvedValue({ active: false });
  api.getPipelineManuscriptReview.mockResolvedValue({ comments: [] });
  api.startEditorialChecksRun.mockResolvedValue({ started: true });
});

describe('PipelineEditorialChecks default model', () => {
  it('shows the chip and sends no provider in Auto mode, and sends the fixed selection when pinned', async () => {
    const view = renderPage();
    expect(await screen.findByRole('button', { name: /Default model: Auto/ })).toBeInTheDocument();
    const runBtn = await screen.findByRole('button', { name: /Run all enabled \(1\)/ });
    await waitFor(() => expect(runBtn).toBeEnabled());
    fireEvent.click(runBtn);
    await waitFor(() => expect(api.startEditorialChecksRun).toHaveBeenCalledWith('ser-1', {}, { silent: true }));
    view.unmount();

    api.getSettings.mockResolvedValue({
      defaultModel: { mode: 'fixed', providerId: 'api-1', model: 'editor-model', effort: 'high' },
    });
    renderPage();
    expect(await screen.findByRole('button', { name: /Default model: Example API · editor-model · high/ })).toBeInTheDocument();
    const pinnedBtn = await screen.findByRole('button', { name: /Run all enabled \(1\)/ });
    await waitFor(() => expect(pinnedBtn).toBeEnabled());
    fireEvent.click(pinnedBtn);
    await waitFor(() => expect(api.startEditorialChecksRun).toHaveBeenCalledWith(
      'ser-1',
      { providerId: 'api-1', model: 'editor-model' },
      { silent: true },
    ));
  });
});
