import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiFableLoom.js', () => ({
  listLooms: vi.fn(),
  createLoom: vi.fn(),
}));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, fn) => { socketHandlers.set(event, [...(socketHandlers.get(event) || []), fn]); },
    off: (event, fn) => { socketHandlers.set(event, (socketHandlers.get(event) || []).filter((h) => h !== fn)); },
    emit: vi.fn(),
  },
}));

const navigate = vi.fn();
vi.mock('../../lib/router/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useNavigate: () => navigate };
});

import { listLooms, createLoom } from '../../services/apiFableLoom.js';
import SeriesLoomsPanel, { deriveLoomName } from './SeriesLoomsPanel';

const series = { id: 'ser-1', name: 'Example Series', universeId: 'uni-1', logline: 'A quiet town keeps a loud secret.' };

const summary = {
  id: 'loom-1',
  name: 'Example Series — branching narrative',
  logline: 'A quiet town keeps a loud secret.',
  seriesId: 'ser-1',
  updatedAt: '2026-08-20T00:00:00Z',
  episodeCount: 1,
  sceneCount: 4,
  endingCount: 2,
};

const renderPanel = async (props = {}) => {
  const result = render(<MemoryRouter><SeriesLoomsPanel series={series} {...props} /></MemoryRouter>);
  await act(async () => {});
  return result;
};

beforeEach(() => {
  vi.clearAllMocks();
  listLooms.mockResolvedValue([summary]);
});

describe('SeriesLoomsPanel', () => {
  it('lists the series-scoped looms with their counts and a link to the editor', async () => {
    await renderPanel();
    await waitFor(() => expect(screen.getByText('Example Series — branching narrative')).toBeInTheDocument());
    expect(listLooms).toHaveBeenCalledWith({ seriesId: 'ser-1', silent: true });
    expect(screen.getByText('1 episode')).toBeInTheDocument();
    expect(screen.getByText('4 scenes')).toBeInTheDocument();
    expect(screen.getByText('2 endings')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Example Series — branching narrative/ }))
      .toHaveAttribute('href', '/fableloom/loom-1');
  });

  it('follows a loom renamed elsewhere, still scoped to the series', async () => {
    await renderPanel();
    expect(await screen.findByText('Example Series — branching narrative')).toBeInTheDocument();

    listLooms.mockResolvedValue([{ ...summary, name: 'Renamed narrative' }]);
    await act(async () => { socketHandlers.get('fableloom:changed').forEach((fn) => fn({ id: 'loom-1' })); });

    expect(await screen.findByText('Renamed narrative', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(listLooms).toHaveBeenLastCalledWith({ seriesId: 'ser-1', silent: true });
  });

  it('shows a load error with Retry, not "None yet", when the loom read fails', async () => {
    listLooms.mockRejectedValueOnce(new Error('Looms unavailable'));
    await renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load branching narratives — Looms unavailable');
    expect(screen.queryByText(/None yet/)).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Series — branching narrative')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an empty state when nothing links to the series', async () => {
    listLooms.mockResolvedValue([]);
    await renderPanel();
    await waitFor(() => expect(screen.getByText(/None yet/)).toBeInTheDocument());
  });

  it('creates a loom pre-linked to the series and its universe, then opens the editor', async () => {
    createLoom.mockResolvedValue({ id: 'loom-9' });
    const user = userEvent.setup();
    await renderPanel();
    await waitFor(() => expect(screen.getByText('Example Series — branching narrative')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /New branching narrative/ }));
    await user.type(screen.getByLabelText('Communication medium'), 'A crystal radio.');
    await user.click(screen.getByRole('button', { name: 'Create narrative' }));
    await waitFor(() => expect(createLoom).toHaveBeenCalledWith({
      name: 'Example Series — branching narrative',
      logline: 'A quiet town keeps a loud secret.',
      participationMode: 'helper',
      audienceCommunicationMedium: 'A crystal radio.',
      universeId: 'uni-1',
      seriesId: 'ser-1',
    }, { silent: true }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/fableloom/loom-9'));
  });

  it('passes null (not an empty string) for a series with no universe', async () => {
    listLooms.mockResolvedValue([]);
    createLoom.mockResolvedValue({ id: 'loom-9' });
    const user = userEvent.setup();
    await renderPanel({ series: { id: 'ser-2', name: 'Bare Series' } });
    await waitFor(() => expect(screen.getByText(/None yet/)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /New branching narrative/ }));
    await user.selectOptions(screen.getByLabelText('Audience role'), 'protagonist');
    await user.click(screen.getByRole('button', { name: 'Create narrative' }));
    await waitFor(() => expect(createLoom).toHaveBeenCalledWith(
      expect.objectContaining({
        participationMode: 'protagonist', audienceCommunicationMedium: '',
        universeId: null, seriesId: 'ser-2',
      }),
      { silent: true },
    ));
  });

  it('renders nothing without a series id', () => {
    const { container } = render(<MemoryRouter><SeriesLoomsPanel series={null} /></MemoryRouter>);
    expect(container).toBeEmptyDOMElement();
    expect(listLooms).not.toHaveBeenCalled();
  });
});

describe('deriveLoomName', () => {
  it('suffixes the series name and clamps to the server name cap', () => {
    expect(deriveLoomName('Example Series')).toBe('Example Series — branching narrative');
    expect(deriveLoomName('  ')).toBe('Untitled series — branching narrative');
    expect(deriveLoomName('x'.repeat(400))).toHaveLength(200);
  });
});
