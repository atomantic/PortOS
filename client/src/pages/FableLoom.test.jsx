import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

vi.mock('../services/apiFableLoom.js', () => ({
  listLooms: vi.fn(),
  createLoom: vi.fn(),
  deleteLoom: vi.fn(),
  generateLoomSeriesPlan: vi.fn(),
}));
vi.mock('../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({
  listUniverseNames: vi.fn(),
}));
vi.mock('../services/apiNavNames.js', () => ({
  listPipelineSeriesNames: vi.fn(),
}));
vi.mock('../components/sharing/SyncToPeerButton', () => ({
  default: ({ recordKind, recordId }) => <button type="button">sync {recordKind} {recordId}</button>,
}));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => { socketHandlers.set(event, [...(socketHandlers.get(event) || []), fn]); },
    off: (event, fn) => { socketHandlers.set(event, (socketHandlers.get(event) || []).filter((h) => h !== fn)); },
    emit: vi.fn(),
  },
}));

const navigate = vi.fn();
vi.mock('../lib/router/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useNavigate: () => navigate };
});

import { listLooms, createLoom, generateLoomSeriesPlan, deleteLoom } from '../services/apiFableLoom.js';
import { listUniverseNames } from '../services/apiUniverseBuilder.js';
import { listPipelineSeriesNames } from '../services/apiNavNames.js';
import { getProviders } from '../services/apiProviders.js';
import FableLoom from './FableLoom';

// The list endpoint returns summaries, not the episode graphs.
const looms = [
  {
    id: 'loom-1',
    name: 'The Hollow Crown',
    logline: 'A crown that remembers.',
    universeId: 'uni-1',
    seriesId: null,
    participationMode: 'helper',
    updatedAt: '2026-08-20T00:00:00Z',
    episodeCount: 1,
    sceneCount: 3,
    endingCount: 2,
  },
];

const renderPage = async (entry = '/fableloom') => {
  const result = render(<MemoryRouter initialEntries={[entry]}><FableLoom /></MemoryRouter>);
  await act(async () => {});
  return result;
};

beforeEach(() => {
  vi.clearAllMocks();
  listLooms.mockResolvedValue(looms);
  listUniverseNames.mockResolvedValue([{ id: 'uni-1', name: 'Aria Verse' }]);
  listPipelineSeriesNames.mockResolvedValue([]);
  getProviders.mockResolvedValue({
    activeProvider: 'codex',
    providers: [{
      id: 'codex', name: 'Codex', enabled: true, command: 'codex',
      defaultModel: 'gpt-5.6', models: ['gpt-5.6'],
    }],
  });
});

describe('FableLoom index', () => {
  it('lists looms with episode/scene/ending stats and the universe chip', async () => {
    await renderPage();
    await waitFor(() => expect(screen.getByText('The Hollow Crown')).toBeInTheDocument());
    expect(screen.getByText('1 episode')).toBeInTheDocument();
    expect(screen.getByText('3 scenes')).toBeInTheDocument();
    expect(screen.getByText('2 endings')).toBeInTheDocument();
    expect(screen.getByText('Audience helper')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'sync fableLoom loom-1' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Aria Verse')).toBeInTheDocument());
  });

  it('follows a loom renamed elsewhere', async () => {
    await renderPage();
    expect(await screen.findByText('The Hollow Crown')).toBeInTheDocument();

    listLooms.mockResolvedValue([{ ...looms[0], name: 'The Iron Crown' }]);
    await act(async () => { socketHandlers.get('fableloom:changed').forEach((fn) => fn({ id: 'loom-1' })); });

    expect(await screen.findByText('The Iron Crown', {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it('opens the loom by its link and keeps its action buttons outside the link', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<FableLoom />} />
          <Route path="/fableloom/loom-1" element={<h1>Loom editor</h1>} />
        </Routes>
      </MemoryRouter>,
    );

    const link = await screen.findByRole('link', { name: 'The Hollow Crown' });
    expect(link).toHaveAttribute('href', '/fableloom/loom-1');
    const sync = screen.getByRole('button', { name: 'sync fableLoom loom-1' });
    const remove = screen.getByRole('button', { name: 'Delete The Hollow Crown' });
    for (const action of [sync, remove]) {
      expect(action.parentElement.closest('a, [role="link"], [role="button"]')).toBeNull();
    }

    await user.click(sync);
    await user.click(remove);
    const confirm = screen.getByRole('button', { name: 'Delete' });
    expect(confirm.parentElement.closest('a, [role="link"], [role="button"]')).toBeNull();
    expect(link).toBeInTheDocument();

    link.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: 'Loom editor' })).toBeInTheDocument();
  });

  it('shows the empty state when there are no looms and demotes the header CTA to secondary', async () => {
    listLooms.mockResolvedValue([]);
    await renderPage();
    await waitFor(() => expect(screen.getByText(/No branching narratives yet/)).toBeInTheDocument());
    expect(screen.getByText('Branching narratives readers play through as a graph of scenes.')).toBeInTheDocument();
    const headerButton = screen.getByRole('button', { name: /New loom/ });
    const emptyButton = screen.getByRole('button', { name: /Create your first loom/ });
    expect(headerButton.className).toContain('port-btn-secondary');
    expect(headerButton.className).not.toContain('port-btn-primary');
    expect(emptyButton.className).toContain('port-btn-primary');
  });

  it('shows a retriable error instead of the empty copy when looms fail to load', async () => {
    listLooms.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    await renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load branching narratives');
    expect(screen.queryByText(/No branching narratives yet/)).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No branching narratives yet/)).toBeInTheDocument();
  });

  it('shows independent retry rows when universe or series picker options fail', async () => {
    listUniverseNames.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ id: 'uni-1', name: 'Aria Verse' }]);
    listPipelineSeriesNames.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ id: 'series-1', name: 'The Crown' }]);
    const user = userEvent.setup();
    await renderPage();
    await user.click(screen.getByRole('button', { name: /New loom/ }));

    await screen.findByText(/Could not load universes/);
    expect(screen.getByText(/Could not load universes/)).toBeInTheDocument();
    expect(screen.getByText(/Could not load series/)).toBeInTheDocument();
    const alerts = screen.getAllByRole('alert');
    await user.click(within(alerts.find((alert) => alert.textContent.includes('universes'))).getByRole('button', { name: 'Retry' }));
    await user.click(within(alerts.find((alert) => alert.textContent.includes('series'))).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(listUniverseNames).toHaveBeenCalledTimes(2);
      expect(listPipelineSeriesNames).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText(/Could not load universes/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not load series/)).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Aria Verse' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'The Crown' })).toBeInTheDocument();
  });

  it('opens the creation form from the empty-state action', async () => {
    listLooms.mockResolvedValue([]);
    const user = userEvent.setup();
    await renderPage();
    await waitFor(() => expect(screen.getByText(/No branching narratives yet/)).toBeInTheDocument());

    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Create your first loom/ }));
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
  });

  it('creates a loom and navigates to its editor', async () => {
    createLoom.mockResolvedValue({ id: 'loom-9' });
    const user = userEvent.setup();
    await renderPage();
    await waitFor(() => expect(screen.getByText('The Hollow Crown')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /New loom/ }));
    await user.type(screen.getByLabelText('Name'), 'Gate of Ash');
    await user.type(screen.getByLabelText('Audience communication medium'), 'A crystal radio.');
    await user.click(screen.getByRole('button', { name: 'Create loom' }));

    await waitFor(() => expect(createLoom).toHaveBeenCalledWith({
      name: 'Gate of Ash', logline: '', premise: '', styleNotes: '', format: 'prose',
      participationMode: 'helper', audienceCommunicationMedium: 'A crystal radio.',
      universeId: null, seriesId: null,
    }, { silent: true }));
    expect(navigate).toHaveBeenCalledWith('/fableloom/loom-9/plan');
    expect(generateLoomSeriesPlan).not.toHaveBeenCalled();
  });

  it('creates and drafts the full plan with the chosen provider, model, and effort', async () => {
    createLoom.mockResolvedValue({ id: 'loom-9' });
    generateLoomSeriesPlan.mockResolvedValue({ loom: { id: 'loom-9' }, runId: 'run-draft' });
    const user = userEvent.setup();
    await renderPage();
    await waitFor(() => expect(screen.getByText('The Hollow Crown')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /New loom/ }));
    await user.type(screen.getByLabelText('Name'), 'Gate of Ash');
    await user.type(screen.getByLabelText('Audience communication medium'), 'A crystal radio.');
    await user.selectOptions(await screen.findByLabelText('Plan AI provider'), 'codex');
    await user.selectOptions(screen.getByLabelText('Model'), 'gpt-5.6');
    await user.selectOptions(screen.getByLabelText('Thinking effort'), 'high');
    await user.click(screen.getByRole('button', { name: /Create & draft plan/ }));

    await waitFor(() => expect(generateLoomSeriesPlan).toHaveBeenCalledWith('loom-9', {
      providerId: 'codex', model: 'gpt-5.6', effort: 'high',
    }, { silent: true }));
    expect(navigate).toHaveBeenCalledWith('/fableloom/loom-9/plan');
  });

  it('opens the creation form with universe preselected when launched with ?universeId= and waits for async resolution', async () => {
    let resolveUniverses;
    listUniverseNames.mockImplementationOnce(() => new Promise((resolve) => { resolveUniverses = resolve; }));
    createLoom.mockResolvedValue({ id: 'loom-10' });
    const user = userEvent.setup();
    await renderPage('/fableloom?universeId=uni-1');

    const universeSelect = await screen.findByLabelText('Universe (canon + style for AI)');
    expect(universeSelect).toHaveValue('uni-1');
    expect(screen.getByRole('option', { name: 'Loading requested universe (uni-1)…' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('Name'), 'Echoes of Aria');
    await user.type(screen.getByLabelText('Audience communication medium'), 'A whispered signal.');
    expect(screen.getByRole('button', { name: 'Create loom' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Create & draft plan/ })).toBeDisabled();

    await act(async () => {
      resolveUniverses([{ id: 'uni-1', name: 'Aria Verse' }]);
    });

    await waitFor(() => expect(screen.getByRole('option', { name: 'Aria Verse' })).toBeInTheDocument());
    expect(universeSelect).toHaveValue('uni-1');
    expect(screen.getByRole('button', { name: 'Create loom' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Create loom' }));

    await waitFor(() => expect(createLoom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Echoes of Aria', universeId: 'uni-1' }),
      { silent: true },
    ));
  });

  it('blocks submission for a stale/unknown ?universeId= until the user picks another universe or No universe', async () => {
    createLoom.mockResolvedValue({ id: 'loom-11' });
    const user = userEvent.setup();
    await renderPage('/fableloom?universeId=uni-deleted');

    const universeSelect = await screen.findByLabelText('Universe (canon + style for AI)');
    expect(universeSelect).toHaveValue('uni-deleted');
    expect(screen.getByRole('option', { name: 'Unavailable universe (uni-deleted)' })).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent(/uni-deleted.*not found/i);

    await user.type(screen.getByLabelText('Name'), 'Orphan Thread');
    await user.type(screen.getByLabelText('Audience communication medium'), 'A cracked beacon.');
    expect(screen.getByRole('button', { name: 'Create loom' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Create & draft plan/ })).toBeDisabled();
    expect(createLoom).not.toHaveBeenCalled();

    // Explicitly choosing No universe clears the block and submits universeId: null.
    await user.selectOptions(universeSelect, '');
    expect(universeSelect).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create loom' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Create loom' }));
    await waitFor(() => expect(createLoom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Orphan Thread', universeId: null }),
      { silent: true },
    ));
  });

  it('keeps ?universeId= visible and blocks submission when universes fail to load until retry resolves or No universe is chosen', async () => {
    listUniverseNames
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 'uni-1', name: 'Aria Verse' }]);
    createLoom.mockResolvedValue({ id: 'loom-12' });
    const user = userEvent.setup();
    await renderPage('/fableloom?universeId=uni-1');

    const universeSelect = await screen.findByLabelText('Universe (canon + style for AI)');
    expect(universeSelect).toHaveValue('uni-1');
    expect(await screen.findByRole('option', { name: 'Unverified universe (uni-1)' })).toBeInTheDocument();
    expect(screen.getByText(/Could not load universes/)).toBeInTheDocument();

    await user.type(screen.getByLabelText('Name'), 'Signal Lost');
    await user.type(screen.getByLabelText('Audience communication medium'), 'A shortwave transceiver.');
    expect(screen.getByRole('button', { name: 'Create loom' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Create & draft plan/ })).toBeDisabled();
    expect(createLoom).not.toHaveBeenCalled();

    // Retrying resolves the universe list and unblocks creation with the intended universe.
    const universeAlert = screen.getAllByRole('alert').find((alert) => alert.textContent.includes('universes'));
    await user.click(within(universeAlert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(screen.getByRole('option', { name: 'Aria Verse' })).toBeInTheDocument());
    expect(universeSelect).toHaveValue('uni-1');
    expect(screen.getByRole('button', { name: 'Create loom' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Create loom' }));
    await waitFor(() => expect(createLoom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Signal Lost', universeId: 'uni-1' }),
      { silent: true },
    ));
  });

  it('deletes a loom after inline confirmation', async () => {
    deleteLoom.mockResolvedValue({});
    const user = userEvent.setup();
    await renderPage();
    await waitFor(() => expect(screen.getByText('The Hollow Crown')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Delete The Hollow Crown' }));
    await user.click(screen.getByRole('button', { name: /^Delete$/ }));

    await waitFor(() => expect(deleteLoom).toHaveBeenCalledWith('loom-1'));
    await waitFor(() => expect(screen.queryByText('The Hollow Crown')).not.toBeInTheDocument());
  });
});
