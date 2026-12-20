import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import IdeaWorkbench, { DevelopIdeaButton } from './IdeaWorkbench';
import { developIdea, listThreads } from '../../services/apiBrainThreads.js';

const api = vi.hoisted(() => ({
  getIdeaWorkbenchProviders: vi.fn(), queueIdeaWorkbenchDraft: vi.fn(), getIdeaWorkbenchDrafts: vi.fn(),
  getIdeaWorkbenchDraft: vi.fn(), decideIdeaWorkbenchDraft: vi.fn(),
}));
vi.mock('../../services/apiBrain.js', () => api);
vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn(), listThreads: vi.fn() }));
vi.mock('../ui/Toast');
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

const id = '00000000-0000-4000-8000-000000000001';
const next = '00000000-0000-4000-8000-000000000002';
const idea = { id: 'idea-1', title: 'A quiet room', oneLiner: 'An empty station' };
const draft = { id, idea_id: idea.id, version: 1, status: 'ready', output: 'Take a seat.', title: idea.title, request: { model: 'good-model', idea }, sent_prompt: 'Exact test prompt.' };

beforeEach(() => {
  vi.clearAllMocks();
  api.getIdeaWorkbenchProviders.mockResolvedValue([{ id: 'local', name: 'Local', models: ['good-model'] }]);
  api.queueIdeaWorkbenchDraft.mockResolvedValue({ id });
  api.getIdeaWorkbenchDrafts.mockResolvedValue([draft]);
  api.getIdeaWorkbenchDraft.mockImplementation(async draftId => draftId === next ? { ...draft, id: next, version: 2, status: 'queued', parent_id: id, output: null } : draft);
  api.decideIdeaWorkbenchDraft.mockResolvedValue({ id: next });
  listThreads.mockResolvedValue({ threads: [] });
});

describe('Idea Workbench', () => {
  it('does not queue from opening the drawer and requires a specific model', async () => {
    const onQueued = vi.fn();
    render(<MemoryRouter><DevelopIdeaButton idea={idea} onQueued={onQueued} /></MemoryRouter>);
    expect(api.getIdeaWorkbenchProviders).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Draft in Workbench' }));
    await screen.findByRole('option', { name: 'Local' });
    expect(screen.getByRole('button', { name: 'Queue nightly draft' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'local' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'good-model' } });
    fireEvent.change(screen.getByLabelText('Direction or pasted reference (optional)'), { target: { value: 'Make it hopeful.' } });
    expect(api.queueIdeaWorkbenchDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Queue nightly draft' }));
    await waitFor(() => expect(onQueued).toHaveBeenCalledWith(id));
    expect(api.queueIdeaWorkbenchDraft).toHaveBeenCalledExactlyOnceWith('idea-1', {
      providerId: 'local', model: 'good-model', direction: 'Make it hopeful.', kind: 'story',
    }, { silent: true });
  });

  it('shows why a failed draft did not finish', async () => {
    api.getIdeaWorkbenchDraft.mockResolvedValue({ ...draft, status: 'failed', output: null,
      failure_reason: 'Draft input is about 20000 tokens (80000 characters), over the 16000-token Workbench limit.' });
    render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&draft=${id}`]}><IdeaWorkbench /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('about 20000 tokens (80000 characters), over the 16000-token Workbench limit');
  });

  it('offers parking, not a revision, when the draft itself is over the limit', async () => {
    api.getIdeaWorkbenchDraft.mockResolvedValue({ ...draft, status: 'failed', output: null, revisable: false,
      failure_reason: 'Draft input is about 20000 tokens (80000 characters), over the 16000-token Workbench limit. Park this draft, shorten the idea\'s notes or direction, then develop the idea again.' });
    render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&draft=${id}`]}><IdeaWorkbench /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Park this draft');
    expect(screen.queryByRole('button', { name: 'Queue revision' })).toBeNull();
    expect(screen.queryByLabelText('Revision feedback')).toBeNull();
    expect(screen.getByRole('button', { name: 'Park' })).toBeInTheDocument();
  });

  it('opens the exact result from the Review Hub link and queues a separate revision', async () => {
    render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&draft=${id}`]}><IdeaWorkbench /></MemoryRouter>);
    expect(await screen.findByText('Take a seat.')).toBeInTheDocument();
    expect(screen.getByText('Exact test prompt.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Revision feedback'), { target: { value: 'Let the silence continue.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue revision' }));
    expect(await screen.findByRole('heading', { name: 'A quiet room · v2' })).toBeInTheDocument();
    expect(api.decideIdeaWorkbenchDraft).toHaveBeenCalledExactlyOnceWith(id, { action: 'revise', feedback: 'Let the silence continue.' }, { silent: true });
  });

  const open = () => render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&draft=${id}`]}><IdeaWorkbench /></MemoryRouter>);

  it.each(['ready', 'kept'])('offers "Develop this draft as…" on a %s draft and develops from the draft', async status => {
    api.getIdeaWorkbenchDraft.mockResolvedValue({ ...draft, status });
    developIdea.mockResolvedValue({ target: { openPath: '/music-video/mv-1/setup' } });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Develop this draft as…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Music Video/ }));
    await waitFor(() => expect(developIdea).toHaveBeenCalledWith({ kind: 'brain.workbench-draft', id }, 'music-video'));
  });

  it.each(['queued', 'running', 'failed', 'parked'])('does not offer the menu on a %s draft', async status => {
    api.getIdeaWorkbenchDraft.mockResolvedValue({ ...draft, status, output: status === 'failed' ? null : draft.output });
    open();
    expect(await screen.findByRole('heading', { name: 'A quiet room · v1' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Develop this draft as/ })).toBeNull();
  });

  it('shows the Developed as links of the parent idea on the draft', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't', refs: [
      { kind: 'brain.idea', id: idea.id, label: idea.title }, { kind: 'music-video', id: 'm1', label: 'Quiet MV' },
    ] }] });
    open();
    expect(await screen.findByRole('link', { name: 'Quiet MV' })).toHaveAttribute('href', '/music-video/m1/setup');
    expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({ refKind: 'brain.idea', refId: idea.id }), { silent: true });
  });
});
