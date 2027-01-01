import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ResearchSeedForm from './ResearchSeedForm.jsx';
import { ResearchRunsScope } from '../../hooks/useMusicVideoResearchRuns.js';

const mocks = vi.hoisted(() => ({ handlers: new Set(), runs: vi.fn(), cancel: vi.fn(), llm: {} }));

vi.mock('../../hooks/useSocketEvent', () => ({
  subscribeSocketEvent: (_event, handler) => { mocks.handlers.add(handler); return () => mocks.handlers.delete(handler); },
}));
vi.mock('../../services/apiMusicVideoStories.js', () => ({
  getMusicVideoResearchRuns: (...args) => mocks.runs(...args),
  cancelMusicVideoResearch: (...args) => mocks.cancel(...args),
}));
vi.mock('../../hooks/useProviderModels.js', () => ({ default: () => ({ providers: [], availableModels: [], ...mocks.llm }) }));
vi.mock('../ProviderModelSelector.jsx', () => ({ default: ({ hideExecutionOptions }) => (hideExecutionOptions ? null : <span>Execution options</span>) }));
vi.mock('../media/SentPromptPanel.jsx', () => ({ default: () => null }));

const emit = (event) => act(async () => { mocks.handlers.forEach((handler) => handler(event)); });
const scoped = (ui) => <ResearchRunsScope value="mv-1">{ui}</ResearchRunsScope>;
const form = () => render(scoped(
  <ResearchSeedForm projectId="mv-1" match={{ sceneId: 's1' }} start={vi.fn()} onSaved={vi.fn()} room={3} intro="they join the shot." />,
));

beforeEach(() => {
  mocks.handlers.clear();
  mocks.llm = {};
  mocks.runs.mockReset().mockResolvedValue({ runs: [] });
  mocks.cancel.mockReset().mockResolvedValue({ ok: true });
});

describe('ResearchSeedForm cancel', () => {
  it('shows and cancels a run found on load without opening the form', async () => {
    mocks.runs.mockResolvedValue({ runs: [
      { runId: 'other', cameoId: 'c1', status: 'running' },
      { runId: 'run-1', sceneId: 's1', status: 'running' },
    ] });
    form();
    const cancel = await screen.findByRole('button', { name: 'Cancel research' });
    expect(screen.getByRole('button', { name: /Research and seed/ })).toBeInTheDocument();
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
    await waitFor(() => expect(mocks.runs).toHaveBeenCalledWith('mv-1', { silent: true }));
    expect(screen.queryByRole('button', { name: 'Cancel research' })).toBeNull();
  });

  it('requests the project run list once however many forms render, and routes each run to its target', async () => {
    mocks.runs.mockResolvedValue({ runs: [{ runId: 'run-2', cameoId: 'c2', status: 'running' }] });
    render(scoped(
      <>
        {['s1', 's2', 's3'].map((sceneId) => <ResearchSeedForm key={sceneId} projectId="mv-1" match={{ sceneId }} start={vi.fn()} onSaved={vi.fn()} room={3} intro="x" />)}
        {['c1', 'c2'].map((cameoId) => <ResearchSeedForm key={cameoId} projectId="mv-1" match={{ cameoId }} start={vi.fn()} onSaved={vi.fn()} room={3} intro="x" />)}
      </>,
    ));
    expect(await screen.findAllByRole('button', { name: 'Cancel research' })).toHaveLength(1);
    expect(mocks.runs).toHaveBeenCalledTimes(1);
  });

  it('picks up a run that starts after load from the socket event', async () => {
    form();
    await waitFor(() => expect(mocks.runs).toHaveBeenCalledTimes(1));
    await emit({ projectId: 'mv-1', sceneId: 's1', runId: 'run-9', status: 'running' });
    expect(await screen.findByRole('button', { name: 'Cancel research' })).toBeInTheDocument();
    expect(mocks.runs).toHaveBeenCalledTimes(1);
  });
});

describe('ResearchSeedForm agent tools note', () => {
  const providers = [
    { id: 'claude-code', type: 'cli', webOnlyOneShot: true },
    { id: 'codex', type: 'cli', webOnlyOneShot: false },
  ];

  // Catches the picker promising a restriction the run does not have, or offering options the run ignores.
  it.each([
    ['claude-code', /web search and page reading only/, false],
    ['codex', /This agent keeps its other tools/, true],
    ['composed@example', /Any other agent keeps its other tools/, true],
  ])('says what %s can do while it reads pages', async (selectedProviderId, note, offersOptions) => {
    mocks.llm = { providers, selectedProviderId };
    form();
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /Research and seed/ }));
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.queryByText('Execution options') !== null).toBe(offersOptions);
  });
});

describe('ResearchSeedForm outside a project scope', () => {
  it('requests nothing, so an isolated form costs no run-list read', async () => {
    render(<ResearchSeedForm projectId="mv-1" match={{ sceneId: 's1' }} start={vi.fn()} onSaved={vi.fn()} room={3} intro="x" />);
    await act(async () => {});
    expect(mocks.runs).not.toHaveBeenCalled();
  });
});
