import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import IdeaWorkbench, { DevelopIdeaButton } from './IdeaWorkbench';
import { developIdea, listThreads } from '../../services/apiBrainThreads.js';

const api = vi.hoisted(() => ({ getIdeaWorkbenchProviders: vi.fn(), queueIdeaWorkbenchDraft: vi.fn(), getIdeaWorkbenchWaiting: vi.fn() }));
const sketches = vi.hoisted(() => ({ listSketches: vi.fn(), getSketch: vi.fn(), rateSketch: vi.fn(), decideSketch: vi.fn() }));
vi.mock('../../services/apiBrain.js', () => api);
vi.mock('../../services/apiCreativeSketches.js', () => sketches);
vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn(), listThreads: vi.fn() }));
vi.mock('../ui/Toast');
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

const id = '00000000-0000-4000-8000-000000000001';
const next = '00000000-0000-4000-8000-000000000002';
const idea = { id: 'idea-1', title: 'A quiet room', oneLiner: 'An empty station' };
const draft = { id, source: 'idea', kind: 'story', idea_id: idea.id, version: 1, status: 'ready', output: 'Take a seat.', title: idea.title, updated_at: '2026-01-02T00:00:00.000Z', request: { model: 'good-model', idea }, sent_prompt: 'Exact test prompt.' };

beforeEach(() => {
  vi.clearAllMocks();
  api.getIdeaWorkbenchProviders.mockResolvedValue([{ id: 'local', name: 'Local', models: ['good-model'] }]);
  api.queueIdeaWorkbenchDraft.mockResolvedValue({ id });
  api.getIdeaWorkbenchWaiting.mockResolvedValue({ waitingFor: null });
  sketches.listSketches.mockResolvedValue([{ ...draft, output: undefined, excerpt: draft.output }]);
  sketches.getSketch.mockImplementation(async draftId => draftId === next ? { ...draft, id: next, version: 2, status: 'queued', parent_id: id, output: null } : draft);
  sketches.decideSketch.mockResolvedValue({ id: next });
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

  it.each([
    ['off', /Brain automation is off/], ['dry-run', /on Dry-run/], ['budget', /wait for the next day/],
  ])('says in the drawer and the open idea that drafts wait (%s), with the setting linked', async (waitingFor, text) => {
    api.getIdeaWorkbenchWaiting.mockResolvedValue({ waitingFor });
    const drawer = render(<MemoryRouter><DevelopIdeaButton idea={idea} onQueued={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Draft in Workbench' }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Chief of Staff → Config' })).toHaveAttribute('href', '/cos/config');
    drawer.unmount();
    sketches.getSketch.mockResolvedValue({ ...draft, status: 'queued', output: null });
    render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&sketch=${id}`]}><IdeaWorkbench /></MemoryRouter>);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(text)).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Chief of Staff → Config' })).toHaveAttribute('href', '/cos/config');
  });

  it('says it could not check when the reason cannot be read', async () => {
    api.getIdeaWorkbenchWaiting.mockRejectedValue(new Error('unavailable'));
    render(<MemoryRouter><DevelopIdeaButton idea={idea} onQueued={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Draft in Workbench' }));
    expect(await screen.findByText(/Could not check whether anything is holding drafts/)).toBeInTheDocument();
  });

  it('shows why a failed draft did not finish', async () => {
    sketches.getSketch.mockResolvedValue({ ...draft, status: 'failed', output: null,
      failure_reason: 'Draft input is about 20000 tokens (80000 characters), over the 16000-token Workbench limit.' });
    render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&sketch=${id}`]}><IdeaWorkbench /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('about 20000 tokens (80000 characters), over the 16000-token Workbench limit');
  });

  it('offers parking, not a revision, when the draft itself is over the limit', async () => {
    sketches.getSketch.mockResolvedValue({ ...draft, status: 'failed', output: null, revisable: false,
      failure_reason: 'Draft input is about 20000 tokens (80000 characters), over the 16000-token Workbench limit. Park this draft, shorten the idea\'s notes or direction, then develop the idea again.' });
    render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&sketch=${id}`]}><IdeaWorkbench /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Park this draft');
    expect(screen.queryByLabelText('What should change')).toBeNull();
    expect(screen.getByRole('button', { name: 'Park' })).toBeInTheDocument();
  });

  it('lists the Brain\'s own drafts, opens one from an older link and queues a separate revision', async () => {
    render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&draft=${id}`]}><IdeaWorkbench /></MemoryRouter>);
    expect(await within(await screen.findByRole('dialog')).findByText('Take a seat.')).toBeInTheDocument();
    expect(sketches.listSketches).toHaveBeenCalledWith(expect.objectContaining({ source: 'idea', status: 'queued,running,ready,failed,kept' }), expect.anything());
    expect(screen.getByText('Exact test prompt.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('What should change'), { target: { value: 'Let the silence continue.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Queue for tonight' }));
    expect(await screen.findByText('Story treatment · v2')).toBeInTheDocument();
    expect(screen.getByText('Queued for a nightly slot.')).toBeInTheDocument();
    expect(sketches.decideSketch).toHaveBeenCalledExactlyOnceWith(id, { action: 'revise', feedback: 'Let the silence continue.' }, { silent: true });
  });

  const open = () => render(<MemoryRouter initialEntries={[`/brain/ideas?view=workbench&sketch=${id}`]}><IdeaWorkbench /></MemoryRouter>);

  it.each(['ready', 'kept'])('offers "Develop as…" on a %s draft and develops from the draft', async status => {
    sketches.getSketch.mockResolvedValue({ ...draft, status });
    developIdea.mockResolvedValue({ target: { openPath: '/music-video/mv-1/setup' } });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Develop as…' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Music Video/ }));
    await waitFor(() => expect(developIdea).toHaveBeenCalledWith({ kind: 'creative.sketch', id }, 'music-video'));
  });

  it.each(['queued', 'running', 'failed', 'parked'])('does not offer the menu on a %s draft', async status => {
    sketches.getSketch.mockResolvedValue({ ...draft, status, output: status === 'failed' ? null : draft.output });
    open();
    expect(await within(await screen.findByRole('dialog')).findByRole('heading', { name: 'A quiet room' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Develop as/ })).toBeNull();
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
