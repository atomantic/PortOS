import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import MemoryTab from './MemoryTab';
import { listThreads } from '../../../services/apiBrainThreads.js';
import toast from '../../ui/Toast';

const api = vi.hoisted(() => ({
  getBrainMemories: vi.fn(), getBrainMemory: vi.fn().mockResolvedValue(null),
  getChatgptArchive: vi.fn(), openConversationStory: vi.fn(), deleteBrainMemory: vi.fn(),
  getBrainPeople: vi.fn().mockResolvedValue([]), getBrainProjects: vi.fn().mockResolvedValue([]),
  getBrainIdeas: vi.fn().mockResolvedValue([]), getBrainAdmin: vi.fn().mockResolvedValue([]),
  getBrainProject: vi.fn().mockResolvedValue(null), getBrainIdea: vi.fn().mockResolvedValue(null),
  createBrainPerson: vi.fn(), createBrainProject: vi.fn(), createBrainIdea: vi.fn(),
  createBrainAdminItem: vi.fn(), createBrainMemory: vi.fn(),
}));
// Socket connect fires a reconnect-reconciliation refresh in MemoryTab; mock it
// so an unrelated real socket connection can never add a surprise getBrainMemories
// call in this suite (see the socket-mock convention in AgendaTab.test.jsx).
const { socketMock } = vi.hoisted(() => ({ socketMock: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../../services/apiMemory.js', () => ({
  getMemoryBackendStatus: vi.fn().mockResolvedValue({ backend: 'postgres' }),
  getMemory: vi.fn(),
  getMemoryVersions: vi.fn().mockResolvedValue({ versions: [] }),
  getMemoryRuns: vi.fn().mockResolvedValue({ runs: [] }),
}));
import { getMemory } from '../../../services/apiMemory.js';
vi.mock('../../../services/apiBrain', () => api);
// Idea cards look up the threads that developed them.
vi.mock('../../../services/apiBrainThreads.js', () => ({ listThreads: vi.fn().mockResolvedValue({ threads: [] }), attachToThread: vi.fn(), developIdea: vi.fn() }));
vi.mock('../../../services/apiBrainIdeas.js', () => ({ getIdeaMatches: vi.fn().mockResolvedValue({ matches: [] }) }));
vi.mock('../../../services/socket', () => ({ default: socketMock }));
vi.mock('../../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });
function Location() { return <output data-testid="location">{useLocation().pathname}{useLocation().search}</output>; }
function mount(path = '/brain/memory', fixedType = null) {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  return render(<MemoryRouter initialEntries={[path]}><Location /><Routes>
    <Route path="/brain/:tab/:recordType?/:recordId?" element={<MemoryTab fixedType={fixedType} />} />
  </Routes></MemoryRouter>);
}

describe('Brain memory reader', () => {
  it('refreshes a filtered project list and open clean preview when its record changes', async () => {
    const project = { id: 'proj', name: 'Example project', status: 'active', notes: 'Original action', nextAction: 'Original action' };
    api.getBrainProjects.mockResolvedValue([project]);
    api.getBrainProject.mockResolvedValue(project);
    mount('/brain/memory/projects/proj');
    await screen.findByRole('complementary');
    const search = screen.getByRole('searchbox', { name: 'Search projects' });
    fireEvent.change(search, { target: { value: 'Example' } });
    await waitFor(() => expect(api.getBrainProjects).toHaveBeenCalledWith(expect.objectContaining({ search: 'Example' })));
    const entries = screen.getByRole('region', { name: 'Memory entries' });
    entries.scrollTop = 300;
    const updated = { ...project, notes: 'Updated action', nextAction: 'Updated action' };
    api.getBrainProjects.mockResolvedValue([updated]);
    api.getBrainProject.mockResolvedValue(updated);
    const changed = socketMock.on.mock.calls.find(([event]) => event === 'brain:changed')[1];
    await act(async () => changed({ type: 'projects', id: 'proj' }));
    expect(within(screen.getByRole('complementary')).getByText(/Updated action/)).toBeTruthy();
    expect(api.getBrainProjects).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'Example', cursor: null }));
    expect(screen.getByRole('region', { name: 'Memory entries' })).toBe(entries);
    expect(entries.scrollTop).toBe(300);
    expect(search.value).toBe('Example');
  });

  it('refreshes Ideas and ignores unrelated changes', async () => {
    api.getBrainIdeas.mockResolvedValue([{ id: 'idea', title: 'Original idea', oneLiner: 'Insight' }]);
    mount('/brain/ideas', 'ideas');
    await screen.findByRole('button', { name: 'Read Original idea' });
    expect(screen.getByText('Develop as…')).toBeInTheDocument();
    const changed = socketMock.on.mock.calls.find(([event]) => event === 'brain:changed')[1];
    const calls = api.getBrainIdeas.mock.calls.length;
    await act(async () => changed({ type: 'links', id: 'link' }));
    expect(api.getBrainIdeas).toHaveBeenCalledTimes(calls);
    api.getBrainIdeas.mockResolvedValue([{ id: 'idea', title: 'Updated idea', oneLiner: 'Insight' }]);
    await act(async () => changed({ type: 'ideas', id: 'idea' }));
    expect(await screen.findByRole('button', { name: 'Read Updated idea' })).toBeTruthy();
  });

  it('reads idea development threads once for all idea cards and refreshes on thread changes', async () => {
    api.getBrainIdeas.mockResolvedValue([1, 2, 3].map((n) => ({ id: `idea-${n}`, title: `Idea ${n}`, oneLiner: 'Insight' })));
    listThreads.mockResolvedValue({ threads: [{ id: 't1', refs: [
      { kind: 'brain.idea', id: 'idea-2', label: 'Idea 2' }, { kind: 'work', id: 'w1', label: 'Lighthouse' },
    ] }] });
    mount('/brain/ideas', 'ideas');
    expect(await screen.findByRole('link', { name: 'Lighthouse' })).toHaveAttribute('href', '/film/w1');
    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(listThreads).toHaveBeenCalledWith({ refKind: 'brain.idea', resolve: 'links' }, { silent: true });
    listThreads.mockResolvedValue({ threads: [{ id: 't1', refs: [
      { kind: 'brain.idea', id: 'idea-2', label: 'Idea 2' }, { kind: 'work', id: 'w2', label: 'Harbor' },
    ] }] });
    const changed = socketMock.on.mock.calls.find(([event]) => event === 'brain:threads:changed')[1];
    await act(async () => changed({}));
    expect(await screen.findByRole('link', { name: 'Harbor' })).toHaveAttribute('href', '/film/w2');
    expect(listThreads.mock.calls.every(([filters]) => filters.refId === undefined)).toBe(true);
  });

  it('gates every create form on the required fields before requests can run', async () => {
    api.getBrainMemories.mockResolvedValue([]);
    const mounted = mount();
    await screen.findByRole('button', { name: 'Add' });
    const forms = [
      { tab: 'People', required: [['Name', 'Sample person']] },
      { tab: 'Projects', required: [['Project name', 'Sample project'], ['Next action (concrete, actionable step)', 'Sample action']] },
      { tab: 'Admin', required: [['Title', 'Sample task']] },
      { tab: 'Memories', required: [['Title (e.g. \'DnD session tonight\')', 'Sample memory']] },
    ];
    for (const { tab, required } of forms) {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: tab })); });
      await screen.findByRole('searchbox', { name: `Search ${tab.toLowerCase()}` });
      fireEvent.click(screen.getByRole('button', { name: 'Add' }));
      await screen.findByRole('heading', { name: `Add ${tab}` });
      const create = screen.getByRole('button', { name: 'Create' });
      expect(create).toBeDisabled();
      fireEvent.click(create);
      for (const [placeholder, value] of required) {
        fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
      }
      expect(create).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    }
    expect(api.createBrainPerson).not.toHaveBeenCalled();
    expect(api.createBrainProject).not.toHaveBeenCalled();
    expect(api.createBrainIdea).not.toHaveBeenCalled();
    expect(api.createBrainAdminItem).not.toHaveBeenCalled();
    expect(api.createBrainMemory).not.toHaveBeenCalled();
    mounted.unmount();
    mount('/brain/ideas', 'ideas');
    await screen.findByRole('searchbox', { name: 'Search ideas' });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const createIdea = screen.getByRole('button', { name: 'Create' });
    expect(createIdea).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('Title'), { target: { value: 'Sample idea' } });
    fireEvent.change(screen.getByPlaceholderText('One-liner (core insight)'), { target: { value: 'Sample insight' } });
    expect(createIdea).toBeEnabled();
    expect(api.createBrainIdea).not.toHaveBeenCalled();
    await act(async () => {});
  });
  it('opens a CoS memory search link against the CoS store', async () => {
    api.getBrainMemories.mockResolvedValue([]);
    getMemory.mockResolvedValue({ id: 'cos-1', content: 'Saved CoS detail', type: 'fact', version: 1 });
    mount('/brain/memory/memories/cos-1?source=cos');
    const dialog = await screen.findByRole('dialog', { name: 'Edit Memory' });
    expect(await within(dialog).findByDisplayValue('Saved CoS detail')).toBeTruthy();
    expect(getMemory).toHaveBeenCalledWith('cos-1', expect.objectContaining({ silent: true }));
    expect(api.getBrainMemory).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close edit memory' }));
    });
    expect(screen.getByTestId('location').textContent).toBe('/brain/memory');
  });

  it('previews images, opens rendered handwritten content through a record URL, and closes', async () => {
    api.getBrainMemories.mockResolvedValue([{ id: 'note-1', title: 'Example note', content: '# Heading\n\n**Important**\n\n![Sketch](https://example.com/sketch.png)' }]);
    mount();
    expect(await screen.findByAltText('Sketch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Read Example note' }));
    expect(screen.getByTestId('location').textContent).toBe('/brain/memory/memories/note-1');
    expect(await screen.findByRole('heading', { name: 'Heading' })).toBeTruthy();
    expect(screen.getByText('Important').tagName).toBe('STRONG');
    fireEvent.click(screen.getByRole('button', { name: 'Close entry reader' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.getChatgptArchive).not.toHaveBeenCalled();
  });

  it('loads archive-only thumbnails and the complete transcript from a direct URL', async () => {
    api.getBrainMemories.mockResolvedValue([{ id: 'import-1', title: 'Example import', source: 'chatgpt-import', sourceRef: 'example.json', content: 'Short preview' }]);
    api.getChatgptArchive.mockImplementation((_ref, options) => Promise.resolve(options?.preview
      ? { images: [{ src: '/data/brain-imports/example.png', alt: 'Archive thumbnail' }] }
      : { transcript: '# Complete conversation\n\n![Full image](/data/brain-imports/example.png)' }));
    mount('/brain/memory/memories/import-1');
    expect(await screen.findByRole('heading', { name: 'Complete conversation' })).toBeTruthy();
    expect(await screen.findByAltText('Archive thumbnail')).toBeTruthy();
    expect(screen.getByAltText('Full image')).toBeTruthy();
  });

  it('opens a search match at its message and leaves that message out of the list address', async () => {
    const memory = { id: 'import-1', title: 'Example import', source: 'chatgpt-import', sourceRef: 'example.json', content: 'Short preview' };
    api.getBrainMemories.mockResolvedValue({
      items: [{ ...memory, textMatch: { messageId: 'm2', snippet: '...a lighthouse above...' } }],
      total: 1, nextCursor: null, fullTextUnavailable: false,
    });
    api.getChatgptArchive.mockImplementation((_ref, options) => Promise.resolve(options?.preview ? { images: [] } : {
      transcript: 'All of it',
      messages: [{ id: 'm1', role: 'user', text: 'The beginning' }, { id: 'm2', role: 'assistant', text: 'There is a lighthouse above' }],
    }));
    // jsdom lays nothing out: give the message a position inside its scrolling box.
    Object.defineProperties(HTMLLIElement.prototype, {
      offsetTop: { configurable: true, get: () => 480 },
      offsetParent: { configurable: true, get() { return this.parentElement.parentElement; } },
    });
    mount();
    expect(await screen.findByText(/Match in the conversation: \.\.\.a lighthouse above/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Read Example import' }));

    const reader = await screen.findByRole('complementary', { name: 'Preview: Example import' });
    const match = await within(reader).findByText('There is a lighthouse above', { exact: false });
    const message = match.closest('li');
    expect(message).toHaveAttribute('aria-current', 'location');
    expect(message.parentElement.parentElement.scrollTop).toBe(480);
    delete HTMLLIElement.prototype.offsetTop;
    delete HTMLLIElement.prototype.offsetParent;

    fireEvent.click(within(reader).getByRole('button', { name: 'Close entry reader' }));
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.getByTestId('location').textContent).toBe('/brain/memory');
  });

  describe('a search match in a large conversation, which arrives as words', () => {
    const memory = { id: 'import-1', title: 'Example import', source: 'chatgpt-import', sourceRef: 'example.json', content: 'Short preview' };
    const messages = [
      { id: 'm1', role: 'user', text: 'A light in the window' },
      { id: 'm2', role: 'assistant', text: 'The lighthouse stands above the café & harbor' },
      { id: 'm3', role: 'user', text: 'The lighthouse again, above the café' },
    ];
    beforeEach(() => {
      api.getChatgptArchive.mockImplementation((_ref, options) => Promise.resolve(options?.preview ? { images: [] } : { transcript: 'All of it', messages }));
    });
    const current = async () => {
      const reader = await screen.findByRole('complementary', { name: 'Preview: Example import' });
      await within(reader).findByText('A light in the window', { exact: false });
      return reader.querySelector('[aria-current="location"]');
    };

    it('opens at the first message holding the words and drops them on close', async () => {
      api.getBrainMemories.mockResolvedValue({ items: [{ ...memory, textMatch: { find: 'café & lightho' } }], total: 1 });
      mount();
      fireEvent.click(await screen.findByRole('button', { name: 'Read Example import' }));
      expect(screen.queryByText(/Match in the conversation/)).toBeNull();
      expect(screen.getByTestId('location').textContent).toContain('?find=');

      expect(await current()).toHaveTextContent('The lighthouse stands above');

      fireEvent.click(screen.getByRole('button', { name: 'Close entry reader' }));
      expect(screen.getByTestId('location').textContent).toBe('/brain/memory');
    });

    it.each([
      ['a named message wins over the words', 'message=m3&find=harbor', 'The lighthouse again'],
      ['an unknown message id leaves the words', 'message=gone&find=harbor', 'The lighthouse stands'],
      ['words that no one message holds together open where one of them is', 'find=window+harbor', 'A light in the window'],
      ['words that no message holds show the conversation from the top', 'find=volcano', null],
      ['text with no word shows the conversation from the top', 'find=%21%21', null],
    ])('%s', async (_name, query, opened) => {
      api.getBrainMemories.mockResolvedValue([memory]);
      mount(`/brain/memory/memories/import-1?${query}`);
      if (opened) {
        expect(await current()).toHaveTextContent(opened);
      } else {
        const reader = await screen.findByRole('complementary', { name: 'Preview: Example import' });
        expect(await within(reader).findByText('All of it')).toBeTruthy();
        expect(reader.querySelector('[aria-current]')).toBeNull();
      }
    });
  });

  it('says when the full text of imported conversations could not be searched', async () => {
    api.getBrainMemories.mockResolvedValue({ items: [], total: 0, nextCursor: null, fullTextUnavailable: true });
    mount();
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search memories' }), { target: { value: 'harbor' } });
    expect(await screen.findByText(/could not be searched/)).toBeTruthy();
  });

  describe('opening the story of an imported conversation', () => {
    const memory = { id: 'import-1', title: 'Story: The Salt Clock', source: 'chatgpt-import', sourceRef: 'salt.json', content: 'Short preview' };
    const text = (name, words) => Array.from({ length: words }, (_, n) => `${name}${n}`).join(' ');
    const FIRST = text('tide', 300);
    const openPicker = async (messages) => {
      listThreads.mockResolvedValue({ threads: [] });
      api.getBrainMemories.mockResolvedValue([memory]);
      api.getChatgptArchive.mockImplementation((_ref, options) => Promise.resolve(options?.preview ? { images: [] } : { transcript: 'All of it', messages }));
      mount('/brain/memory/memories/import-1');
      fireEvent.click(await screen.findByRole('button', { name: 'Open in Writers Room' }));
    };
    const checked = () => screen.getAllByRole('checkbox', { checked: true }).filter((box) => box.id !== 'memory-your-writing')
      .map((box) => box.closest('label').textContent);

    it('offers the final version of the user\'s text, takes another choice, and goes to the work', async () => {
      api.openConversationStory.mockResolvedValue({ created: true, openPath: '/brain/opened/wr-work-1', work: { id: 'wr-work-1', title: 'The Salt Clock' } });
      await openPicker([
        { id: 'm1', role: 'user', text: FIRST },
        { id: 'm2', role: 'assistant', text: text('note', 500) },
        { id: 'm3', role: 'user', text: 'Here is the new version' },
        { id: 'm4', role: 'user', text: `${FIRST} ${text('harbor', 900)}` },
      ]);

      expect(checked()).toEqual([expect.stringContaining('You · 1,200 words')]);
      expect(screen.getByText(/an earlier version of a later message/)).toBeTruthy();
      expect(screen.getByText('1,200 words in 1 message by you. Not chosen: 2 more by you, 305 words.')).toBeTruthy();

      fireEvent.click(screen.getByRole('checkbox', { name: /Here is the new version/ }));
      fireEvent.click(within(screen.getByRole('region', { name: 'Choose the story' })).getByRole('button', { name: 'Open in Writers Room' }));

      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/brain/opened/wr-work-1'));
      expect(api.openConversationStory).toHaveBeenCalledWith('import-1', { messageIds: ['m3', 'm4'], besides: [] }, { silent: true });
    });

    it('chooses the whole story, not a passage of it that was pasted again later', async () => {
      const story = text('mist', 3000);
      await openPicker([
        { id: 'm1', role: 'user', text: story },
        { id: 'm2', role: 'assistant', text: 'Which part?' },
        { id: 'm3', role: 'user', text: `This part: ${story.split(' ').slice(500, 800).join(' ')}` },
      ]);
      expect(checked()).toEqual([expect.stringContaining('You · 3,000 words')]);
      expect(screen.getByText(/repeats a part of an earlier message/)).toBeTruthy();
      expect(screen.getByText('3,000 words in 1 message by you. Not chosen: 1 more by you, 302 words.')).toBeTruthy();
    });

    it('names the works it already has when the user starts another, and says when one was opened instead', async () => {
      api.openConversationStory.mockResolvedValue({ created: false, openPath: '/brain/opened/wr-work-2', work: { id: 'wr-work-2', title: 'Second clock' } });
      api.getBrainMemories.mockResolvedValue([memory]);
      api.getChatgptArchive.mockImplementation((_ref, options) => Promise.resolve(options?.preview ? { images: [] } : { transcript: 'All of it', messages: [{ id: 'm1', role: 'user', text: FIRST }] }));
      listThreads.mockResolvedValue({ threads: [{ id: 't', status: 'open', refs: [{ kind: 'brain.memory', id: 'import-1' }, { kind: 'work', id: 'wr-work-1', label: 'The Salt Clock' }] }] });
      mount('/brain/memory/memories/import-1');
      fireEvent.click(await screen.findByRole('button', { name: 'Start another work' }));
      fireEvent.click(within(screen.getByRole('region', { name: 'Choose the story' })).getByRole('button', { name: 'Open in Writers Room' }));
      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/brain/opened/wr-work-2'));
      expect(api.openConversationStory).toHaveBeenLastCalledWith('import-1', { messageIds: ['m1'], besides: ['wr-work-1'] }, { silent: true });
      expect(toast).toHaveBeenCalledWith(expect.stringContaining('already has a work'));
    });

    it('offers ChatGPT\'s text when ChatGPT told the story', async () => {
      await openPicker([
        { id: 'm1', role: 'user', text: 'Tell me a story about a kettle' },
        { id: 'm2', role: 'assistant', text: text('kettle', 800) },
        { id: 'm3', role: 'user', text: 'Go on' },
        { id: 'm4', role: 'assistant', text: 'Shall I?' },
      ]);
      expect(checked()).toEqual([expect.stringContaining('ChatGPT · 800 words')]);
      fireEvent.click(screen.getByRole('button', { name: 'Your writing' }));
      expect(checked()).toHaveLength(2);
      fireEvent.click(screen.getByRole('button', { name: 'None' }));
      expect(within(screen.getByRole('region', { name: 'Choose the story' })).getByRole('button', { name: 'Open in Writers Room' })).toBeDisabled();
    });

    it('links the work this conversation already has', async () => {
      listThreads.mockResolvedValue({ threads: [{ id: 't', status: 'done', refs: [
        { kind: 'brain.memory', id: 'import-1', label: memory.title }, { kind: 'work', id: 'wr-work-1', label: 'Old title' }, { kind: 'work', id: 'wr-work-2', label: 'Deleted' },
      ], resolvedRefs: [{ resolved: true, label: memory.title }, { resolved: true, label: 'The Salt Clock' }, { resolved: false, reason: 'missing-target' }] }] });
      api.getBrainMemories.mockResolvedValue([memory]);
      api.getChatgptArchive.mockRejectedValue(new Error('Not found'));
      mount('/brain/memory/memories/import-1');
      expect(await screen.findByRole('link', { name: 'The Salt Clock' })).toHaveAttribute('href', '/writers-room/works/wr-work-1');
      expect(screen.queryByText('Deleted')).toBeNull();
      // No archive on this machine: the link stays, but there is no text to choose from.
      expect(screen.queryByRole('button', { name: /Writers Room|another work/ })).toBeNull();
    });
  });

  it('asks the server for the user\'s own writing and keeps the filter in the URL', async () => {
    api.getBrainMemories.mockResolvedValue({ items: [{ id: 'import-1', title: 'The Salt Clock', content: 'Preview', longestMessageWords: 4824 }], total: 1 });
    mount('/brain/memory?writing=1');
    expect(await screen.findByText(/your longest message: 4,824 words/)).toBeTruthy();
    expect(api.getBrainMemories).toHaveBeenLastCalledWith(expect.objectContaining({ yourWriting: true }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Your writing' }));
    await waitFor(() => expect(api.getBrainMemories.mock.lastCall[0]).not.toHaveProperty('yourWriting'));
  });

  it('renders saved markdown when an archive is unavailable and identifies stale record URLs', async () => {
    api.getBrainMemories.mockResolvedValue([{ id: 'import-1', title: 'Example import', source: 'chatgpt-import', sourceRef: 'missing.json', content: '**Saved preview**' }]);
    api.getChatgptArchive.mockRejectedValue(new Error('Not found'));
    const view = mount('/brain/memory/memories/import-1');
    await waitFor(() => expect(screen.getByText('Saved preview', { selector: 'strong' }).tagName).toBe('STRONG'));
    expect(screen.getByText(/Couldn't load the full transcript/)).toBeTruthy();
    view.unmount();
    mount('/brain/memory/memories/deleted');
    expect(await screen.findByText('Entry not found')).toBeTruthy();
  });

  it('offers Retry after a failed deep-link read but keeps a 404 as not found', async () => {
    api.getBrainMemories.mockResolvedValue([]);
    api.getBrainMemory.mockRejectedValueOnce(Object.assign(new Error('Service unavailable'), { status: 503 }));
    const view = mount('/brain/memory/memories/note-9');
    expect(await screen.findByText("Couldn't load this entry")).toBeTruthy();
    expect(screen.queryByText('Entry not found')).toBeNull();
    api.getBrainMemory.mockResolvedValueOnce({ id: 'note-9', title: 'Recovered note', content: 'Recovered body' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Recovered body')).toBeTruthy();
    view.unmount();
    api.getBrainMemory.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
    mount('/brain/memory/memories/gone');
    expect(await screen.findByText('Entry not found')).toBeTruthy();
  });

  it('follows a link to an entry that was merged into another copy', async () => {
    api.getBrainMemories.mockResolvedValue([]);
    const survivor = { id: 'kept', title: 'Kept note', content: 'Kept body', conversationMerge: { ids: ['old'] } };
    api.getBrainMemory.mockResolvedValue(survivor);
    mount('/brain/memory/memories/old');
    expect(await screen.findByText('Kept body')).toBeTruthy();
    expect(api.getBrainMemory).toHaveBeenLastCalledWith('kept', expect.anything());
  });

  it('renders preview in a sidebar aside area without popping a modal dialog', async () => {
    api.getBrainMemories.mockResolvedValue([
      { id: 'mem-1', title: 'First memory', content: 'First memory full content', mood: 'reflective' },
      { id: 'mem-2', title: 'Second memory', content: 'Second memory full content', mood: 'energetic' },
    ]);
    mount('/brain/memory');
    expect(await screen.findByText('First memory')).toBeTruthy();
    expect(screen.getByText('Second memory')).toBeTruthy();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();

    // Selecting from a scrolled list keeps that same independent scroll region.
    const entries = screen.getByRole('region', { name: 'Memory entries' });
    expect(entries.className).toContain('overflow-y-auto');
    entries.scrollTop = 800;

    // Click to read full entry
    fireEvent.click(screen.getByRole('button', { name: 'Read First memory' }));
    expect(screen.getByTestId('location').textContent).toBe('/brain/memory/memories/mem-1');

    // Sidebar aside preview appears, NO modal dialog
    const sidebar = await screen.findByRole('complementary', { name: 'Preview: First memory' });
    expect(sidebar).toBeTruthy();
    expect(sidebar.className).toContain('h-full');
    expect(screen.getByRole('region', { name: 'Memory entries' })).toBe(entries);
    expect(entries.scrollTop).toBe(800);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(sidebar).getByText('First memory full content')).toBeTruthy();
    expect(screen.getByText('Viewing')).toBeTruthy();

    // Switch selection to second memory directly
    fireEvent.click(screen.getByRole('button', { name: 'Read Second memory' }));
    expect(screen.getByTestId('location').textContent).toBe('/brain/memory/memories/mem-2');
    const secondSidebar = await screen.findByRole('complementary', { name: 'Preview: Second memory' });
    expect(secondSidebar).toBeTruthy();
    expect(within(secondSidebar).getByText('Second memory full content')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();

    // Close preview
    fireEvent.click(screen.getByRole('button', { name: 'Close entry reader' }));
    expect(screen.getByTestId('location').textContent).toBe('/brain/memory');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Brain memory collection paging', () => {
  it('requests the first page with a null cursor and follows the first-page envelope continuation to the rest', async () => {
    // Shapes mirror GET /api/brain/memories?cursor=&limit=25 (cursor mode): rows plus total and nextCursor.
    const row = i => ({ id: `mem-${i}`, title: `Example memory ${i}`, content: 'Short', contentTruncated: false });
    api.getBrainMemories
      .mockResolvedValueOnce({ memories: [row(1), row(2)], items: [row(1), row(2)], total: 3, nextCursor: 'cursor-after-2' })
      .mockResolvedValueOnce({ memories: [row(3)], items: [row(3)], total: 3, nextCursor: null });
    mount();
    expect(await screen.findByText('Example memory 3')).toBeTruthy();
    expect(screen.getByText('Example memory 1')).toBeTruthy();
    expect(api.getBrainMemories).toHaveBeenCalledTimes(2);
    expect(api.getBrainMemories.mock.calls[0][0]).toMatchObject({ cursor: null, limit: 25 });
    expect(api.getBrainMemories.mock.calls[1][0]).toMatchObject({ cursor: 'cursor-after-2', limit: 25 });
  });
});


describe('Brain deletion preserves the list', () => {
  it('waits for success, collapses only the deleted row and keeps search and siblings mounted', async () => {
    let resolveDelete;
    api.deleteBrainMemory.mockImplementation(() => new Promise(resolve => { resolveDelete = resolve; }));
    api.getBrainMemories.mockResolvedValue([
      { id: 'example-a', title: 'Example first' }, { id: 'example-b', title: 'Example second' }
    ]);
    mount();
    const first = await screen.findByRole('button', { name: 'Read Example first' });
    const second = screen.getByRole('button', { name: 'Read Example second' });
    const region = screen.getByRole('region', { name: 'Memory entries' });
    const search = screen.getByRole('searchbox', { name: /Search/ });
    fireEvent.change(search, { target: { value: 'Example' } });
    // The 250ms search debounce triggers a legitimate reload; under full-suite
    // load that reload can land after the naive baseline snapshot below and
    // show up as an "extra" getBrainMemories call the deletion never made
    // (#8186). Settle it explicitly before recording the baseline.
    await waitFor(() => expect(api.getBrainMemories).toHaveBeenCalledWith(expect.objectContaining({ search: 'Example' })));
    const callsBeforeDelete = api.getBrainMemories.mock.calls.length;
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete', exact: true })[0]);
    const confirm = screen.getByTitle('Confirm delete');
    confirm.focus();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(api.deleteBrainMemory).toHaveBeenCalledTimes(1);
    expect(first.isConnected).toBe(true);
    resolveDelete({});
    await waitFor(() => expect(first.closest('[inert]')).toBeTruthy());
    expect(second.isConnected).toBe(true);
    await waitFor(() => expect(first.isConnected).toBe(false));
    expect(document.activeElement.contains(second)).toBe(true);
    expect(screen.getByRole('region', { name: 'Memory entries' })).toBe(region);
    expect(screen.getByRole('button', { name: 'Read Example second' })).toBe(second);
    expect(search.value).toBe('Example');
    // Deletion collapses the row locally without triggering an additional fetch from the server
    expect(api.getBrainMemories).toHaveBeenCalledTimes(callsBeforeDelete);
  });

  it('keeps a failed deletion visible and allows retry with reduced motion', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    api.getBrainMemories.mockResolvedValue([{ id: 'example-a', title: 'Example first' }]);
    api.deleteBrainMemory.mockRejectedValueOnce(new Error('Example failure')).mockResolvedValueOnce({});
    mount();
    await screen.findByRole('button', { name: 'Read Example first' });
    fireEvent.click(screen.getByRole('button', { name: 'Delete', exact: true }));
    fireEvent.click(screen.getByTitle('Confirm delete'));
    await waitFor(() => expect(api.deleteBrainMemory).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Read Example first' }).closest('[inert]')).toBeNull();
    fireEvent.click(screen.getByTitle('Confirm delete'));
    await waitFor(() => expect(screen.getByText(/No memories yet/)).toBeTruthy());
    expect(api.getBrainMemories).toHaveBeenCalledTimes(1);
  });
});
