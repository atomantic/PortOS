import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ResearchSeedForm from './ResearchSeedForm.jsx';

const mocks = vi.hoisted(() => ({ handlers: new Set(), runs: vi.fn(), cancel: vi.fn() }));

vi.mock('../../hooks/useSocketEvent', () => ({
  subscribeSocketEvent: (_event, handler) => { mocks.handlers.add(handler); return () => mocks.handlers.delete(handler); },
}));
vi.mock('../../services/apiMusicVideoStories.js', () => ({
  getMusicVideoResearchRuns: (...args) => mocks.runs(...args),
  cancelMusicVideoResearch: (...args) => mocks.cancel(...args),
}));
vi.mock('../../hooks/useProviderModels.js', () => ({ default: () => ({ providers: [], availableModels: [] }) }));
vi.mock('../ProviderModelSelector.jsx', () => ({ default: () => null }));
vi.mock('../media/SentPromptPanel.jsx', () => ({ default: () => null }));

const emit = (event) => act(async () => { mocks.handlers.forEach((handler) => handler(event)); });
const form = () => render(
  <ResearchSeedForm projectId="mv-1" match={{ sceneId: 's1' }} start={vi.fn()} onSaved={vi.fn()} room={3} intro="they join the shot." />,
);

beforeEach(() => {
  mocks.handlers.clear();
  mocks.runs.mockReset().mockResolvedValue({ runs: [] });
  mocks.cancel.mockReset().mockResolvedValue({ ok: true });
});

describe('ResearchSeedForm cancel', () => {
  it('reattaches to a run found on load and cancels it by run id', async () => {
    mocks.runs.mockResolvedValue({ runs: [
      { runId: 'other', cameoId: 'c1', status: 'running' },
      { runId: 'run-1', sceneId: 's1', status: 'running' },
    ] });
    form();
    fireEvent.click(screen.getByRole('button', { name: /Research and seed/ }));
    const cancel = await screen.findByRole('button', { name: 'Cancel research' });
    await waitFor(() => expect(cancel).toBeEnabled());
    fireEvent.click(cancel);
    expect(mocks.cancel).toHaveBeenCalledWith('mv-1', 'run-1');
    expect(await screen.findByRole('button', { name: 'Canceling…' })).toBeDisabled();

    await emit({ projectId: 'mv-1', sceneId: 's1', runId: 'run-1', status: 'canceled' });
    expect(screen.queryByRole('button', { name: /Cancel|Canceling/ })).toBeNull();
    expect(screen.queryByText(/Searching for photos/)).toBeNull();
  });

  it('offers no Cancel when nothing is running for this target', async () => {
    form();
    expect(mocks.runs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Research and seed/ }));
    await waitFor(() => expect(mocks.runs).toHaveBeenCalledWith('mv-1', { silent: true }));
    expect(screen.queryByRole('button', { name: 'Cancel research' })).toBeNull();
  });
});
