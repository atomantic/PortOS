import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import toast, { Toaster } from '../components/ui/Toast';
import { request } from '../services/apiCore.js';
import Pipeline from './Pipeline';

vi.mock('../services/apiCore.js', async (importOriginal) => ({
  ...await importOriginal(),
  request: vi.fn(),
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({
  listUniverseNames: async () => [{ id: 'world-1', name: 'Example World' }],
  getUniverse: async () => ({}),
  WORLD_LOGLINE_MAX: 400,
  WORLD_PREMISE_MAX: 2000,
  WORLD_STYLE_NOTES_MAX: 2000,
}));
vi.mock('../services/apiFableLoom.js', () => ({ listLooms: async () => [] }));
vi.mock('../hooks/useSyncIntegrity', () => ({
  useSyncIntegrity: () => ({ integrity: null }),
  syncBadgeStatus: () => 'not-syncing',
}));
vi.mock('../components/sharing/ShareToButton', () => ({ default: () => null }));
vi.mock('../components/sharing/SyncToPeerButton', () => ({ default: () => null }));
vi.mock('../components/moodBoard/MoodBoardReferenceStrip', () => ({ default: () => null }));

const series = { id: 'series-1', name: 'Example Series', universeId: 'world-1' };
const createPath = '/pipeline/series';
const logoPath = '/pipeline/series/series-1/generate-title-logo';
const seriesSummaryReads = () => request.mock.calls.filter(([path]) => path === '/pipeline/series/summaries');
const postPaths = () => request.mock.calls.filter(([, options]) => options?.method === 'POST').map(([path]) => path);

async function openSeriesForm() {
  render(<MemoryRouter initialEntries={['/pipeline']}><Pipeline /><Toaster /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'New Series' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: series.name } });
  await screen.findByRole('option', { name: 'Example World' });
}

async function submitSeries() {
  await openSeriesForm();
  fireEvent.change(screen.getByLabelText(/Universe \(required\)/), { target: { value: series.universeId } });
  const submit = screen.getByRole('button', { name: 'Create', exact: true });
  await waitFor(() => expect(submit).toBeEnabled());
  request.mockClear();
  fireEvent.click(submit);
  await screen.findByText('Created "Example Series"');
}

describe('Pipeline series title logo', () => {
  let created;
  let generateLogo;

  beforeEach(() => {
    created = series;
    generateLogo = vi.fn();
    request.mockImplementation(async (path) => {
      if (path === createPath) return created;
      if (path === logoPath) return generateLogo();
      return [];
    });
  });

  afterEach(() => {
    act(() => toast.dismiss());
    request.mockReset();
  });

  it('designs a title logo only after the toast action and applies the response without refetching', async () => {
    let finishLogo;
    generateLogo.mockImplementation(() => new Promise((resolve) => { finishLogo = resolve; }));
    await submitSeries();
    expect(postPaths()).toEqual([createPath]);

    fireEvent.click(screen.getByRole('button', { name: 'Design title logo' }));
    expect(screen.getByText('Designing title logo for "Example Series"…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Design title logo' })).toBeNull();
    expect(postPaths()).toEqual([createPath, logoPath]);
    expect(request).toHaveBeenCalledWith(logoPath, { method: 'POST', body: '{}', silent: true });

    await act(async () => finishLogo({ series: { ...series, titleLogo: 'Lettering brief', logline: 'Updated series logline' } }));
    expect(screen.getByText('Title logo designed for "Example Series"')).toBeInTheDocument();
    const row = screen.getByRole('link', { name: /Example Series/ });
    expect(within(row).getByText('Updated series logline')).toBeInTheDocument();
    expect(seriesSummaryReads()).toHaveLength(0);
  });

  it('replaces progress with one series-specific error and points to the series page', async () => {
    generateLogo.mockRejectedValue(new Error('Provider unavailable'));
    await submitSeries();
    fireEvent.click(screen.getByRole('button', { name: 'Design title logo' }));

    expect(await screen.findByText('Could not design the title logo for "Example Series". You can design it from the series page.')).toBeInTheDocument();
    expect(screen.queryByText(/Designing title logo/)).toBeNull();
    expect(screen.queryByText('Provider unavailable')).toBeNull();
    expect(postPaths()).toEqual([createPath, logoPath]);
  });

  it('shows only the creation confirmation if the returned series has no universe', async () => {
    created = { ...series, universeId: null };
    await submitSeries();
    expect(screen.queryByRole('button', { name: 'Design title logo' })).toBeNull();
    expect(postPaths()).toEqual([createPath]);
  });

  it('still requires a universe in the creation form', async () => {
    await openSeriesForm();
    expect(screen.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
    expect(postPaths()).toEqual([]);
  });
});
