import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import socket from '../../services/socket';
import { developIdea } from '../../services/apiBrainThreads.js';
import toast from '../ui/Toast';
import IdeaFeed from './IdeaFeed';

const api = vi.hoisted(() => ({ listSketches: vi.fn(), getSketch: vi.fn(), rateSketch: vi.fn(), decideSketch: vi.fn(), deleteSketch: vi.fn() }));
vi.mock('../../services/apiCreativeSketches.js', () => api);
vi.mock('../../services/apiBrainThreads.js', () => ({ developIdea: vi.fn(), listThreads: vi.fn(async () => ({ threads: [] })) }));
vi.mock('../media/mediaDetail', async (original) => ({ ...(await original()), fetchMediaRecord: vi.fn(async () => ({ filename: 'a.png', prompt: 'The exact picture prompt.' })) }));
vi.mock('../../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}) }));
vi.mock('../ui/Toast');
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: Object.assign(new EventEmitter(), { connected: true }) };
});

const at = (minute) => `2026-01-02T12:${String(minute).padStart(2, '0')}:00.000Z`;
const sketch = (id, kind, title, extra = {}) => ({
  id, kind, title, source: 'commission', source_id: 'c-1', source_name: 'Morning set', status: 'ready', version: 1, premise: `${title} premise`,
  excerpt: null, seed: null, media_key: null, rating: null, note: null, rated_at: null, updated_at: at(5), audio_filename: null, ...extra,
});
const image = sketch('i-1', 'image', 'Paper boat', { media_key: 'image:a.png', run_id: 'run-1' });
const clip = sketch('c-1', 'clip', 'Slow ferry', { updated_at: at(4), media_key: 'video:v-1', source: 'mind', source_id: null, source_name: null });
const tune = sketch('t-1', 'synth', 'Ramp tune', { updated_at: at(3), media_key: 'track:tr-1', audio_filename: 'ramp.wav' });
const text = sketch('x-1', 'text', 'Small weather', { updated_at: at(2), excerpt: 'Steam, clearing by eight.' });

let where;
const Where = () => { where = useLocation(); return null; };
const show = async (path = '/creative-commission', props = {}) => {
  render(<MemoryRouter initialEntries={[path]}><Where /><IdeaFeed empty={<p>Nothing yet</p>} {...props} /></MemoryRouter>);
  await act(async () => {});
};
const cards = (options) => screen.getAllByRole('button', { name: /^Open /, ...options }).map((card) => card.getAttribute('aria-label').replace(/^Open (.*),.*$/, '$1'));
const card = (title) => screen.getByRole('button', { name: new RegExp(`^Open ${title}`) });

beforeEach(() => {
  vi.clearAllMocks();
  api.listSketches.mockResolvedValue([image, clip, tune, text]);
  api.getSketch.mockImplementation(async (id) => ({ ...[image, clip, tune, text].find((row) => row.id === id), request: { premise: 'p' }, output: text.excerpt, sent_prompt: null }));
  api.rateSketch.mockImplementation(async (id, body) => ({ id, rating: null, note: null, ...body, rated_at: at(9) }));
  api.deleteSketch.mockResolvedValue({ deleted: true });
  api.decideSketch.mockImplementation(async (id, { action }) => ({ id, status: { keep: 'kept', park: 'parked', restore: 'ready' }[action] }));
});

describe('Ideas feed', () => {
  it('shows every kind from every source, and rates each with one tap', async () => {
    await show();
    expect(api.listSketches).toHaveBeenCalledWith({ source: null, kind: null, status: 'ready,failed,kept', limit: 12, before: null }, expect.objectContaining({ silent: true }));
    expect(cards()).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Play Ramp tune' })).toBeInTheDocument();
    for (const [title, id] of [['Paper boat', 'i-1'], ['Slow ferry', 'c-1'], ['Ramp tune', 't-1'], ['Small weather', 'x-1']]) {
      fireEvent.click(screen.getByRole('button', { name: `Like ${title}` }));
      expect(api.rateSketch).toHaveBeenLastCalledWith(id, { rating: 'good' }, { silent: true });
      await waitFor(() => expect(screen.getByRole('button', { name: `Like ${title}` })).toHaveAttribute('aria-pressed', 'true'));
    }
  });

  it('rates and keeps the focused card by key, and takes a rating back with the same key', async () => {
    await show();
    fireEvent.keyDown(card('Paper boat'), { key: 'd' });
    expect(api.rateSketch).toHaveBeenLastCalledWith('i-1', { rating: 'bad' }, { silent: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Dislike Paper boat' })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.keyDown(card('Paper boat'), { key: 'D' });
    expect(api.rateSketch).toHaveBeenLastCalledWith('i-1', { rating: null }, { silent: true });
    fireEvent.keyDown(card('Small weather'), { key: 'k' });
    expect(api.decideSketch).not.toHaveBeenCalled();
    fireEvent.keyDown(card('Slow ferry'), { key: 'k' });
    expect(api.decideSketch).toHaveBeenCalledExactlyOnceWith('c-1', { action: 'keep' }, { silent: true });
    expect(await screen.findByRole('img', { name: 'Kept' })).toBeInTheDocument();
  });

  it('puts a judged card behind the others of its day, and moves none while the user rates', async () => {
    api.listSketches.mockResolvedValue([{ ...image, rating: 'good', updated_at: at(8) }, clip, text]);
    await show();
    const before = cards();
    expect(before.at(-1)).toBe('Paper boat');
    fireEvent.click(screen.getByRole('button', { name: `Like ${before[0]}` }));
    await waitFor(() => expect(screen.getByRole('button', { name: `Like ${before[0]}` })).toHaveAttribute('aria-pressed', 'true'));
    expect(cards()).toEqual(before);
  });

  it('saves a note that is still in its field when the user goes to the next idea', async () => {
    await show('/creative-commission?sketch=i-1');
    fireEvent.change(await screen.findByLabelText('Feedback note for Paper boat'), { target: { value: 'More fog ' } });
    expect(api.rateSketch).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Next media' })[0]);
    await waitFor(() => expect(where.search).not.toContain('i-1'));
    expect(api.rateSketch).toHaveBeenCalledExactlyOnceWith('i-1', { rating: null, note: 'More fog' }, { silent: true });
  });

  it('takes a rating back when the server refuses it', async () => {
    api.rateSketch.mockRejectedValue(new Error('Refused'));
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Like Paper boat' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Refused'));
    expect(screen.getByRole('button', { name: 'Like Paper boat' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps the last choice when the answer to an earlier one arrives late', async () => {
    const answers = [];
    api.rateSketch.mockImplementation((id, body) => new Promise((resolve) => { answers.push(() => resolve({ id, note: null, ...body, rated_at: at(9) })); }));
    await show();
    const like = screen.getByRole('button', { name: 'Like Paper boat' });
    fireEvent.click(like);
    fireEvent.click(like);
    expect(api.rateSketch.mock.calls.map(([, body]) => body.rating)).toEqual(['good', null]);
    await act(async () => { answers[0](); });
    expect(like).toHaveAttribute('aria-pressed', 'false');
    await act(async () => { answers[1](); });
    expect(like).toHaveAttribute('aria-pressed', 'false');
  });

  it('says below the day what did not finish and why, and lets the user put it away', async () => {
    await show();
    expect(screen.queryByText(/did not finish/)).toBeNull();
    const failed = sketch('f-1', 'image', 'Glass orchard', { status: 'failed', failure_reason: 'The image model is not installed.', updated_at: at(9) });
    api.listSketches.mockResolvedValue([failed, image, clip, tune, text]);
    api.deleteSketch.mockImplementationOnce(async () => { api.listSketches.mockResolvedValue([image, clip, tune, text]); return { deleted: true }; });
    api.getSketch.mockImplementation(async (id) => ({ ...[failed, image, clip, tune, text].find(row => row.id === id), request: {}, output: id === 'x-1' ? text.excerpt : null }));
    await act(async () => { socket.emit('creative-sketch:changed', { ids: ['f-1'] }); });
    expect(cards()).toHaveLength(4);
    fireEvent.click(screen.getByText('1 idea did not finish'));
    fireEvent.click(screen.getByRole('button', { name: /Glass orchard.*The image model is not installed\./ }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(await dialog.findByRole('alert')).toHaveTextContent('The image model is not installed.');
    fireEvent.click(dialog.getByRole('button', { name: 'Delete sketch' }));
    await act(async () => { fireEvent.click(within(dialog.getByRole('group', { name: 'Confirm sketch deletion' })).getByRole('button', { name: 'Delete sketch' })); });
    expect(api.deleteSketch).toHaveBeenCalledExactlyOnceWith('f-1', { silent: true });
    await waitFor(() => expect(screen.queryByText('1 idea did not finish')).toBeNull());
  });

  describe('an idea that did not finish', () => {
    const reason = 'The image model is not installed.';
    const failed = sketch('f-1', 'image', 'Glass orchard', { status: 'failed', failure_reason: reason, updated_at: at(9) });
    const open = async (row) => {
      api.listSketches.mockResolvedValue([row, text]);
      api.getSketch.mockResolvedValue({ ...row, request: {}, output: null });
      await show(`/creative-commission?sketch=${row.id}`);
      return within(await screen.findByRole('dialog'));
    };

    it('is made again on request, leaves the page meanwhile, and comes back as a card', async () => {
      const dialog = await open(failed);
      let answer;
      api.decideSketch.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      fireEvent.click(dialog.getByRole('button', { name: 'Try again' }));
      expect(api.decideSketch).toHaveBeenCalledExactlyOnceWith('f-1', { action: 'retry' }, { silent: true });
      expect(screen.queryByText('1 idea did not finish')).toBeNull();
      expect(dialog.getByRole('status')).toHaveTextContent('Being made.');
      expect(dialog.queryByRole('button', { name: 'Try again' })).toBeNull();
      await act(async () => { answer({ ...failed, status: 'queued', failure_reason: null, request: {}, output: null }); });
      expect(cards({ hidden: true })).toEqual(['Small weather']);

      const ready = { ...failed, status: 'ready', failure_reason: null, media_key: 'image:orchard.png', updated_at: at(20) };
      api.listSketches.mockResolvedValue([ready, text]);
      api.getSketch.mockResolvedValue({ ...ready, request: {}, output: null });
      await act(async () => { socket.emit('creative-sketch:changed', { ids: ['f-1'] }); }); // The echo of the press.
      await act(async () => { socket.emit('creative-sketch:changed', { ids: ['f-1'] }); });
      expect(await screen.findByText('The exact picture prompt.')).toBeInTheDocument();
      expect(cards({ hidden: true })).toEqual(['Glass orchard', 'Small weather']);
    });

    it('is offered for a tune, with what its code was sent', async () => {
      const codePrompts = [{ sentPrompt: 'Write the tune.', promptAdditions: [] }, { sentPrompt: 'Fix the tune.', promptAdditions: [] }];
      const row = { ...failed, kind: 'synth' };
      api.listSketches.mockResolvedValue([row, text]);
      api.getSketch.mockResolvedValue({ ...row, request: { codePrompts }, output: null });
      await show(`/creative-commission?sketch=${row.id}`);
      const dialog = within(await screen.findByRole('dialog'));
      expect(await dialog.findByText('Exact prompt that asked for a correction')).toBeInTheDocument();
      expect(dialog.getByText('Fix the tune.')).toBeInTheDocument();
      api.decideSketch.mockImplementation(() => new Promise(() => {}));
      fireEvent.click(dialog.getByRole('button', { name: 'Try again' }));
      expect(api.decideSketch).toHaveBeenCalledExactlyOnceWith('f-1', { action: 'retry' }, { silent: true });
      expect(dialog.getByRole('status')).toHaveTextContent('Being made.');
    });

    it('comes back with the new reason when it cannot start, beside what the try before ended with', async () => {
      const dialog = await open(failed);
      api.decideSketch.mockResolvedValue({ ...failed, failure_reason: 'The Codex backend is off.', updated_at: at(20), output: null, request: { attempts: [{ failedAt: at(9), failureReason: reason, jobId: null }] } });
      fireEvent.click(dialog.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent('The Codex backend is off.'));
      expect(dialog.getByText(/^Tried before, .*The image model is not installed\.$/)).toBeInTheDocument();
      expect(screen.getByText('1 idea did not finish')).toBeInTheDocument();
    });

    it('follows another screen that was faster', async () => {
      const dialog = await open(failed);
      api.decideSketch.mockRejectedValue(new Error('This sketch changed and no longer allows that. Reload it.'));
      api.getSketch.mockImplementation(() => new Promise((resolve) => { setTimeout(() => resolve({ ...failed, status: 'queued', failure_reason: null, request: {}, output: null })); }));
      fireEvent.click(dialog.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByText('1 idea did not finish')).toBeNull());
      expect(dialog.getByRole('status')).toHaveTextContent('Being made.');
    });

    it('stays as it was when the server refuses', async () => {
      const dialog = await open(failed);
      api.decideSketch.mockRejectedValue(new Error('Refused'));
      fireEvent.click(dialog.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Refused'));
      expect(dialog.getByRole('alert')).toHaveTextContent(reason);
      expect(screen.getByText('1 idea did not finish')).toBeInTheDocument();
    });

    it.each([
      ['a text', { kind: 'text' }], ['the image of a deleted commission', { source_name: null }],
      ['an image of the Mind', { source: 'mind', source_id: null, source_name: null }],
    ])('cannot be tried again when it is %s', async (_name, patch) => {
      const dialog = await open({ ...failed, ...patch });
      expect(await dialog.findByRole('button', { name: patch.source === 'mind' ? 'Park' : 'Delete sketch' })).toBeInTheDocument();
      expect(dialog.queryByRole('button', { name: 'Try again' })).toBeNull();
    });
  });

  it('shows a new sketch, and a rating from another screen, when the server announces them; its own echo reads nothing', async () => {
    await show();
    api.listSketches.mockResolvedValue([sketch('n-1', 'text', 'New one', { updated_at: at(9), excerpt: 'Just now.' }), image, clip, tune, text]);
    await act(async () => { socket.emit('creative-sketch:changed', { ids: ['n-1'] }); });
    expect(cards()[0]).toBe('New one');

    api.getSketch.mockResolvedValue({ ...text, rating: 'good', output: text.excerpt, request: {} });
    await act(async () => { socket.emit('creative-sketch:changed', { ids: ['x-1'] }); });
    expect(screen.getByRole('button', { name: 'Like Small weather' })).toHaveAttribute('aria-pressed', 'true');

    const reads = api.listSketches.mock.calls.length + api.getSketch.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Like Paper boat' }));
    await act(async () => { socket.emit('creative-sketch:changed', { ids: ['i-1'] }); });
    expect(api.listSketches.mock.calls.length + api.getSketch.mock.calls.length).toBe(reads);
  });

  it('opens a picture in the lightbox with its exact prompt, and steps on to the next idea', async () => {
    await show();
    fireEvent.click(card('Paper boat'));
    expect(await screen.findByText('The exact picture prompt.')).toBeInTheDocument();
    expect(screen.getByText('Idea')).toBeInTheDocument();
    expect(screen.queryByText('Image settings')).toBeNull();
    expect(where.search).toBe('?sketch=i-1');
    expect(screen.getByRole('link', { name: 'Morning set' })).toHaveAttribute('href', '/creative-commission/c-1?run=run-1');
    fireEvent.click(screen.getAllByRole('button', { name: 'Next media' })[0]);
    await act(async () => {});
    expect(where.search).toBe('?sketch=c-1');
  });

  it.each([['Paper boat', 'Mood board'], ['Slow ferry', 'Mood board'], ['Ramp tune', 'Music Video'], ['Small weather', 'Screenplay']])('develops %s, with %s first', async (title, first) => {
    developIdea.mockResolvedValue({ target: { openPath: '/made' } });
    await show();
    fireEvent.click(card(title));
    fireEvent.click(await screen.findByRole('button', { name: 'Develop as…' }));
    const items = await screen.findAllByRole('menuitem');
    expect(items).toHaveLength(title === 'Slow ferry' ? 8 : 7);
    expect(items[0]).toHaveTextContent(first);
    fireEvent.click(items[0]);
    await waitFor(() => expect(where.pathname).toBe('/made'));
  });

  it('distinguishes commission history from an explicit Catalog save', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/catalog/idea/cat-idea-sketch' } });
    await show('/creative-commission?sketch=x-1');
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/Delete removes the sketch/)).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Keep' })).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Park' })).toBeNull();
    expect(dialog.getByRole('button', { name: 'Delete sketch' })).toBeInTheDocument();
    expect(developIdea).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Save to Creative Catalog' }));
    expect(developIdea).toHaveBeenCalledExactlyOnceWith({ kind: 'creative.sketch', id: 'x-1' }, 'catalog-idea');
    expect(await dialog.findByRole('link', { name: 'Open in Creative Catalog' })).toHaveAttribute('href', '/catalog/idea/cat-idea-sketch');
  });

  it('rates first, confirms delete without catalog save, and keeps the archive reachable', async () => {
    api.listSketches.mockResolvedValue([text]);
    await show('/creative-commission?sketch=x-1');
    const dialog = within(await screen.findByRole('dialog'));
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: /Dislike/ })); });
    fireEvent.click(dialog.getByRole('button', { name: 'Delete sketch' }));
    expect(api.deleteSketch).not.toHaveBeenCalled();
    const confirm = within(dialog.getByRole('group', { name: 'Confirm sketch deletion' }));
    await act(async () => { fireEvent.click(confirm.getByRole('button', { name: 'Delete sketch' })); });
    expect(api.deleteSketch).toHaveBeenCalledWith('x-1', { silent: true });
    expect(developIdea).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^Open Small weather/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'View parked ideas' })).toBeInTheDocument();
  });

  it('shows that a preexisting Catalog link was reused without changing its tags', async () => {
    developIdea.mockResolvedValue({ target: { openPath: '/catalog/idea/old-idea' }, legacyCatalogLink: true });
    await show('/creative-commission?sketch=x-1');
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Save to Creative Catalog' }));
    expect(await dialog.findByText(/contents and tags were left unchanged/)).toBeInTheDocument();
    expect(dialog.getByRole('link', { name: 'Open in Creative Catalog' })).toHaveAttribute('href', '/catalog/idea/old-idea');
  });

  it('does not add commission-specific actions to a Mind sketch', async () => {
    await show('/creative-commission?sketch=c-1');
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.queryByRole('button', { name: 'Save to Creative Catalog' })).toBeNull();
    expect(dialog.queryByText(/Delete removes the sketch/)).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Delete sketch' })).toBeNull();
  });

  it('parks the open idea, goes to its neighbor, and brings it back', async () => {
    const mindText = { ...text, source: 'mind', source_id: null, source_name: null };
    api.listSketches.mockResolvedValue([mindText]);
    api.getSketch.mockResolvedValue({ ...mindText, output: text.excerpt, request: {} });
    await show('/creative-commission?sketch=x-1');
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Park' }));
    await waitFor(() => expect(where.search).toBe(''));
    expect(screen.queryByRole('button', { name: /^Open Small weather/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Filter ideas' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View parked ideas' })).toBeInTheDocument();
    const { onUndo } = toast.mock.calls[0][0]({ id: 'toast' }).props;
    await act(async () => { await onUndo(); });
    expect(api.decideSketch).toHaveBeenLastCalledWith('x-1', { action: 'restore' }, { silent: true });
    expect(card('Small weather')).toBeInTheDocument();
  });

  it('can recover an archive when the active feed starts empty', async () => {
    const parked = { ...text, status: 'parked' };
    api.listSketches.mockImplementation(async ({ status }) => status === 'parked' ? [parked] : []);
    api.getSketch.mockResolvedValue({ ...parked, output: text.excerpt, request: {} });
    await show();
    expect(screen.getByText('Nothing yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter ideas' }));
    expect(screen.getByLabelText('Show')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'View parked ideas' }));
    expect(await screen.findByRole('button', { name: /^Open Small weather/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Show')).toHaveValue('parked');
    expect(where.search).toContain('show=parked');
    fireEvent.click(card('Small weather'));
    const dialog = within(await screen.findByRole('dialog'));
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Bring back' })); });
    expect(api.decideSketch).toHaveBeenCalledWith('x-1', { action: 'restore' }, { silent: true });
    expect(await dialog.findByRole('button', { name: 'Delete sketch' })).toBeInTheDocument();
  });

  it('brings a legacy parked picture that failed back to where it can be tried again', async () => {
    const failed = sketch('f-9', 'image', 'Lost kite', { status: 'failed', failure_reason: 'The renderer was off.' });
    api.decideSketch.mockImplementation(async (id) => ({ id, status: 'failed' }));
    const parked = { ...failed, status: 'parked' };
    api.listSketches.mockResolvedValue([parked]);
    api.getSketch.mockResolvedValue({ ...parked, request: {}, output: null, sent_prompt: null });
    await show('/creative-commission?show=parked&sketch=f-9');
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Bring back' }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('uses an earlier version again and puts it on the page', async () => {
    const earlier = { ...text, id: 'x-0', title: 'First weather', source: 'idea', idea_id: 'idea-1', status: 'superseded' };
    api.getSketch.mockResolvedValue({ ...earlier, request: {}, output: 'Rain.', sent_prompt: null });
    await show('/creative-commission?sketch=x-0');
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Use this version' }));
    expect(api.decideSketch).toHaveBeenCalledWith('x-0', { action: 'restore' }, { silent: true });
    expect(await within(screen.getByRole('dialog')).findByRole('button', { name: 'Keep' })).toBeInTheDocument();
    // The open window hides the page behind it from the accessibility tree.
    await waitFor(() => expect(cards({ hidden: true })).toContain('First weather'));
  });

  it('opens a linked idea that is not on the page, and says when it is gone', async () => {
    api.listSketches.mockResolvedValue([]);
    await show('/creative-commission?sketch=x-1');
    expect(await screen.findByRole('heading', { name: 'Small weather' })).toBeInTheDocument();
    api.getSketch.mockRejectedValue(Object.assign(new Error('Sketch not found.'), { status: 404 }));
    await show('/creative-commission?sketch=gone');
    expect(await screen.findByText('This idea is no longer here.')).toBeInTheDocument();
  });

  it('does not reopen a deleted sketch from a delayed read of its former contents', async () => {
    let resolveStale;
    api.listSketches.mockResolvedValue([text]);
    api.getSketch.mockImplementationOnce(() => new Promise(resolve => { resolveStale = resolve; }));
    await show('/creative-commission?sketch=x-1');
    api.getSketch.mockRejectedValue(Object.assign(new Error('Sketch not found.'), { status: 404 }));
    await act(async () => { socket.emit('creative-sketch:changed', { ids: ['x-1'] }); });
    expect(await screen.findByText('This idea is no longer here.')).toBeInTheDocument();
    await act(async () => { resolveStale({ ...text, output: text.excerpt, request: {} }); });
    expect(screen.getByText('This idea is no longer here.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Small weather' })).toBeNull();
  });

  it('keeps its filters in the URL', async () => {
    await show('/creative-commission?source=mind&kind=bogus');
    expect(api.listSketches).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'mind', kind: null }), expect.anything());
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'clip' } });
    await waitFor(() => expect(api.listSketches).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'mind', kind: 'clip' }), expect.anything()));
    expect(where.search).toBe('?source=mind&kind=clip');
  });
});
