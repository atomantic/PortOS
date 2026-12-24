import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { useState } from 'react';

vi.mock('../../services/apiFableLoom.js', () => ({
  cancelLoomEditorialAutopilot: vi.fn(),
  feedbackLoomSeriesPlan: vi.fn(),
  generateLoomSeriesPlan: vi.fn(),
  getLoom: vi.fn(),
  getLoomEditorialAutopilotStatus: vi.fn(),
  remediateLoomEditorial: vi.fn(),
  reviewLoomPlaythroughs: vi.fn(),
  reviewLoomSeriesPlan: vi.fn(),
  reviewLoomTeleplay: vi.fn(),
  startLoomEditorialAutopilot: vi.fn(),
  updateLoom: vi.fn(),
  validateLoomSeriesOutlines: vi.fn(),
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'writer', name: 'Writer' }),
}));
vi.mock('../../hooks/useProviderModels', () => ({
  default: () => ({ providers: [], activeProviderId: null, loading: false }),
}));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));

import { getLoom, getLoomEditorialAutopilotStatus, updateLoom } from '../../services/apiFableLoom.js';
import LoomSeriesPlan from './LoomSeriesPlan';

const story = (seriesPlan = {}) => ({
  id: 'loom-1',
  name: 'Example Loom',
  episodes: [{ id: 'ep-1', number: 1, title: 'Pilot', nodes: [] }],
  seriesPlan: {
    storyArc: 'An old arc.',
    plotPoints: [{ id: 'plot-1', kind: 'beat', title: 'The turn', description: 'Everything changes.', episodeId: 'ep-1' }],
    sideQuests: [],
    ...seriesPlan,
  },
});

function StatefulPlan() {
  const [record, setRecord] = useState(story());
  return <LoomSeriesPlan loom={record} onLoomUpdate={setRecord} />;
}

describe('LoomSeriesPlan with a finished editorial autopilot', () => {
  it('keeps unsaved typing, and saves it together with what the autopilot changed', async () => {
    getLoomEditorialAutopilotStatus.mockResolvedValue({ run: {
      id: 'editorial-1', loomId: 'loom-1', status: 'completed', mode: 'planning', round: 1, maxRounds: 3, revision: 4,
      createdAt: '2026-01-01T00:00:00.000Z', rounds: [], residualFindings: [], message: 'Series planning complete.',
    } });
    getLoom.mockResolvedValue(story({
      plotPoints: [{ id: 'plot-1', kind: 'beat', title: 'The sharper turn', description: 'Everything changes.', episodeId: 'ep-1' }],
    }));
    updateLoom.mockImplementation(async (_id, { seriesPlan }) => story(seriesPlan));
    render(<RouterProvider router={createMemoryRouter([
      { path: '/', element: <StatefulPlan /> },
    ], { initialEntries: ['/'] })} />);

    fireEvent.change(screen.getByRole('textbox', { name: /story arc/i }), { target: { value: 'My unsaved arc.' } });
    fireEvent.click(screen.getByRole('tab', { name: 'AI editor' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Plot & challenges' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Plot points 1 title', hidden: true })).toHaveValue('The sharper turn'));
    fireEvent.click(screen.getByRole('tab', { name: 'Story arc' }));
    expect(screen.getByRole('textbox', { name: /story arc/i })).toHaveValue('My unsaved arc.');

    fireEvent.click(screen.getByRole('button', { name: /save plan/i }));
    await waitFor(() => expect(updateLoom).toHaveBeenCalledWith('loom-1', { seriesPlan: expect.objectContaining({
      storyArc: 'My unsaved arc.', plotPoints: [expect.objectContaining({ title: 'The sharper turn' })],
    }) }, { silent: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: /save plan/i })).toBeDisabled());
  });
});
