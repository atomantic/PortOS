import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../../../lib/router/index.js';
import MemoryTab from './MemoryTab';
import socket from '../../../services/socket';

const api = vi.hoisted(() => ({
  getBrainMemories: vi.fn(), getBrainMemory: vi.fn(), updateBrainMemory: vi.fn(),
  getBrainPeople: vi.fn(), updateBrainPerson: vi.fn(), createBrainPerson: vi.fn(),
  getBrainProjects: vi.fn(), updateBrainProject: vi.fn(), createBrainProject: vi.fn(),
  getMemoryBackendStatus: vi.fn(),
}));
vi.mock('../../../services/apiBrain.js', () => ({
  getBrainMemories: api.getBrainMemories,
  getBrainMemory: api.getBrainMemory,
  updateBrainMemory: api.updateBrainMemory,
  getBrainPeople: api.getBrainPeople,
  updateBrainPerson: api.updateBrainPerson,
  createBrainPerson: api.createBrainPerson,
  getBrainProjects: api.getBrainProjects,
  updateBrainProject: api.updateBrainProject,
  createBrainProject: api.createBrainProject,
}));
vi.mock('../../../services/apiMemory.js', () => ({ getMemoryBackendStatus: api.getMemoryBackendStatus }));
vi.mock('../../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../ui/Toast');

const memory = (id, extra = {}) => ({ id, title: `Example ${id}`, content: `Full body ${id}`, tags: [], ...extra });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
async function mount(rows) {
  api.getBrainMemories.mockResolvedValue(rows);
  render(<MemoryRouter initialEntries={['/brain/memory']}><Routes>
    <Route path="/brain/:tab/:recordType?/:recordId?" element={<MemoryTab />} />
  </Routes></MemoryRouter>);
  await screen.findByRole('button', { name: `Read ${rows[0].title}` });
}
function edit(title) {
  const row = screen.getByRole('button', { name: `Read ${title}` }).closest('.p-4');
  fireEvent.click(within(row).getByRole('button', { name: 'Edit', exact: true }));
}
beforeEach(() => {
  vi.resetAllMocks();
  api.getMemoryBackendStatus.mockResolvedValue({ backend: 'postgres' });
});
afterEach(() => cleanup());

describe('Brain record editor ownership', () => {
  it('refreshes memories without replacing an inline edit draft', async () => {
    const original = memory('a');
    await mount([original]);
    edit('Example a');
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Local draft' } });
    api.getBrainMemories.mockResolvedValue([memory('a', { title: 'External title' }), memory('b')]);
    const changed = socket.on.mock.calls.find(([event]) => event === 'brain:changed')[1];
    await act(async () => changed({ type: 'memories', id: 'a' }));
    expect(await screen.findByRole('button', { name: 'Read Example b' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Local draft');
  });

  it('retains a saved body across an older reconnect read and a subsequent title-only save', async () => {
    const stale = deferred();
    const replay = deferred();
    const original = memory('a');
    const saved = memory('a', { content: 'Confirmed new body' });
    await mount([original]);
    api.getBrainMemories.mockReturnValueOnce(stale.promise).mockReturnValueOnce(replay.promise);
    const reconnect = socket.on.mock.calls.find(([event]) => event === 'connect')[1];
    act(() => reconnect());
    const staleSignal = api.getBrainMemories.mock.calls[1][0].signal;
    edit('Example a');
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened' }), { target: { value: saved.content } });
    api.updateBrainMemory.mockResolvedValue(saved);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
    await act(async () => { stale.resolve([original]); });
    expect(screen.getByRole('button', { name: 'Read Example a' })).toHaveTextContent(saved.content);
    expect(staleSignal.aborted).toBe(true);
    await act(async () => { replay.resolve([saved]); });
    edit('Example a');
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Renamed memory' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
    expect(api.updateBrainMemory).toHaveBeenLastCalledWith('a', { title: 'Renamed memory' }, { silent: true });
  });

  it('cannot save a truncated preview, and offers retry before editing after a failed full read', async () => {
    const full = deferred();
    api.getBrainMemory.mockReturnValueOnce(full.promise).mockResolvedValueOnce(memory('a'));
    await mount([memory('a', { content: 'Preview only', contentTruncated: true })]);
    edit('Example a');
    expect(screen.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    expect(screen.queryByRole('textbox', { name: 'What happened' })).toBeNull();
    await act(async () => { full.reject(new Error('Read failed')); });
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this entry for editing");
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    expect(api.updateBrainMemory).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByRole('textbox', { name: 'What happened' })).toHaveValue('Full body a');
    api.updateBrainMemory.mockResolvedValue(memory('a', { content: 'Complete edited body' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened' }), { target: { value: 'Complete edited body' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
    expect(api.updateBrainMemory).toHaveBeenCalledWith('a', expect.objectContaining({ content: 'Complete edited body' }), { silent: true });
    expect(screen.getByRole('button', { name: 'Read Example a' })).toHaveTextContent('Complete edited body');
  });

  it('ignores an older hydration response after another record is edited', async () => {
    const full = deferred();
    api.getBrainMemory.mockReturnValueOnce(full.promise);
    await mount([memory('a', { content: 'Preview only', contentTruncated: true }), memory('b')]);
    edit('Example a');
    edit('Example b');
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened' }), { target: { value: 'New body b' } });
    await act(async () => { full.resolve(memory('a')); });
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Example b');
    expect(screen.getByRole('textbox', { name: 'What happened' })).toHaveValue('New body b');
    api.updateBrainMemory.mockResolvedValue(memory('b', { content: 'New body b' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
    expect(api.updateBrainMemory).toHaveBeenCalledWith('b', expect.objectContaining({ content: 'New body b' }), { silent: true });
  });

  it('keeps a newer editing session when an older save finishes', async () => {
    const saved = deferred();
    api.updateBrainMemory.mockReturnValueOnce(saved.promise).mockResolvedValueOnce(memory('b', { content: 'New body b' }));
    await mount([memory('a'), memory('b')]);
    edit('Example a');
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    edit('Example b');
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened' }), { target: { value: 'New body b' } });
    expect(screen.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    await act(async () => { saved.resolve(memory('a')); });
    expect(screen.getByRole('textbox', { name: 'What happened' })).toHaveValue('New body b');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
    expect(api.updateBrainMemory).toHaveBeenLastCalledWith('b', expect.objectContaining({ content: 'New body b' }), { silent: true });
  });

  it('does not restore a canceled hydration after reopening the same record', async () => {
    const older = deferred();
    const newer = deferred();
    api.getBrainMemory.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await mount([memory('a', { contentTruncated: true })]);
    edit('Example a');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    edit('Example a');
    await act(async () => { newer.resolve(memory('a', { content: 'Current body' })); });
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened' }), { target: { value: 'New unsaved body' } });
    await act(async () => { older.resolve(memory('a')); });
    expect(screen.getByRole('textbox', { name: 'What happened' })).toHaveValue('New unsaved body');
  });

  it('disables the submitted form while saving and preserves it after failure', async () => {
    const saved = deferred();
    api.updateBrainMemory.mockReturnValueOnce(saved.promise);
    await mount([memory('a')]);
    edit('Example a');
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened' }), { target: { value: 'Unsaved body' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    expect(screen.getByRole('textbox', { name: 'What happened' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    expect(api.updateBrainMemory).toHaveBeenCalledTimes(1);
    await act(async () => { saved.reject(new Error('Write failed')); });
    expect(screen.getByRole('textbox', { name: 'What happened' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'What happened' })).toHaveValue('Unsaved body');
    expect(screen.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
  });

  it('invalidates a hydration across a type change even when record IDs coincide', async () => {
    const full = deferred();
    api.getBrainMemory.mockReturnValueOnce(full.promise);
    api.getBrainPeople.mockResolvedValue([{ id: 'a', name: 'Example person', context: 'Person context' }]);
    await mount([memory('a', { contentTruncated: true })]);
    edit('Example a');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'People' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Edit', exact: true }));
    await act(async () => { full.resolve(memory('a')); });
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Example person');
    expect(screen.getByRole('textbox', { name: /Context/ })).toHaveValue('Person context');
  });

  it('removes an edited project from the active filter without resetting the list or filter', async () => {
    let project = { id: 'project-a', name: 'Example project', status: 'active', nextAction: 'Example action' };
    api.getBrainProjects.mockImplementation(({ status }) => {
      const items = !status || project.status === status ? [project] : [];
      return Promise.resolve({ items, total: items.length, nextCursor: null });
    });
    api.updateBrainProject.mockImplementation((_id, patch) => {
      project = { ...project, ...patch };
      return Promise.resolve(project);
    });
    await mount([memory('a')]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Projects' })); });
    await act(async () => { fireEvent.change(screen.getByRole('combobox', { name: 'Filter by status' }), { target: { value: 'active' } }); });
    const list = screen.getByRole('region', { name: 'Memory entries' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit', exact: true }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Status', exact: true }), { target: { value: 'done' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
    expect(api.updateBrainProject).toHaveBeenCalledWith('project-a', expect.objectContaining({ status: 'done' }), { silent: true });
    expect(screen.queryByText('Example project')).toBeNull();
    expect(screen.getByRole('region', { name: 'Memory entries' })).toBe(list);
    expect(screen.getByRole('combobox', { name: 'Filter by status' })).toHaveValue('active');
  });

  it('leaves a project done that was marked done while its form was open', async () => {
    let project = { id: 'project-a', name: 'Example project', status: 'active', nextAction: 'Example action', tags: ['one', 'two'] };
    api.getBrainProjects.mockImplementation(async () => ({ items: [project], total: 1, nextCursor: null }));
    api.updateBrainProject.mockImplementation(async (_id, patch) => { project = { ...project, ...patch }; return project; });
    await mount([memory('a')]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Projects' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Edit', exact: true }));
    project = { ...project, status: 'done' };
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Example notes' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
    expect(api.updateBrainProject).toHaveBeenCalledWith('project-a', { notes: 'Example notes' }, { silent: true });
    expect(project.status).toBe('done');
  });

  it('sends an edited or cleared comma list as a list, and an untouched one not at all', async () => {
    api.getBrainPeople.mockResolvedValue([{ id: 'p1', name: 'Example person', context: 'Neighbor', followUps: ['Send book', 'call back'], tags: ['one'] }]);
    api.updateBrainPerson.mockResolvedValue({ id: 'p1', name: 'Example person' });
    await mount([memory('a')]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^People/ })); });
    for (const [typed, followUps] of [['Send book, call back ', undefined], ['Send book', ['Send book']], ['', []]]) {
      api.getBrainPeople.mockResolvedValue([]);
      fireEvent.click(screen.getByRole('button', { name: 'Edit', exact: true }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Follow-ups' }), { target: { value: typed } });
      api.updateBrainPerson.mockResolvedValue({ id: 'p1', name: 'Example person', followUps: ['Send book', 'call back'] });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
      expect(api.updateBrainPerson).toHaveBeenLastCalledWith('p1', followUps ? { followUps } : {}, { silent: true });
    }
  });

  it('keeps typed commas in a person\'s follow-ups and creates one record for a double click', async () => {
    api.getBrainPeople.mockResolvedValue([]);
    await mount([memory('a')]);
    fireEvent.click(screen.getByRole('button', { name: /^People/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add', exact: true }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Example person' } });
    const input = screen.getByRole('textbox', { name: 'Follow-ups' });
    for (const typed of ['Send book,', 'Send book, ', 'Send book, call back']) {
      fireEvent.change(input, { target: { value: typed } });
      expect(input).toHaveValue(typed);
    }
    const created = deferred();
    api.createBrainPerson.mockReturnValue(created.promise);
    const create = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    expect(api.createBrainPerson).toHaveBeenCalledTimes(1);
    expect(api.createBrainPerson.mock.calls[0][0]).toEqual({ name: 'Example person', followUps: ['Send book', 'call back'] });
    await act(async () => { created.resolve({ id: 'p1', name: '' }); });
  });

  it('closes and clears the Add form when switching type tabs', async () => {
    api.getBrainPeople.mockResolvedValue([]);
    api.getBrainProjects.mockResolvedValue({ items: [], total: 0, nextCursor: null });
    await mount([memory('a')]);
    fireEvent.click(screen.getByRole('button', { name: /^People/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add', exact: true }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Example person' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Projects/ })); });
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add', exact: true }));
    expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('');
  });

  it('keeps a newer tab\'s Add form when an older create finishes', async () => {
    const created = deferred();
    api.createBrainPerson.mockReturnValue(created.promise);
    api.getBrainPeople.mockResolvedValue([]);
    api.getBrainProjects.mockResolvedValue({ items: [], total: 0, nextCursor: null });
    await mount([memory('a')]);
    fireEvent.click(screen.getByRole('button', { name: /^People/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add', exact: true }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Example person' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Projects/ })); });
    fireEvent.click(screen.getByRole('button', { name: 'Add', exact: true }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name' }), { target: { value: 'Example project' } });
    const calls = api.getBrainProjects.mock.calls.length;
    await act(async () => { created.resolve({ id: 'p1', name: 'Example person' }); });
    expect(screen.getByRole('textbox', { name: 'Project name' })).toHaveValue('Example project');
    expect(api.getBrainProjects.mock.calls.length).toBe(calls);
  });

  it('sends one mark-done request for a double click', async () => {
    const done = deferred();
    api.getBrainProjects.mockResolvedValue({ items: [{ id: 'p1', name: 'Example project', status: 'active' }], total: 1, nextCursor: null });
    api.updateBrainProject.mockReturnValue(done.promise);
    await mount([memory('a')]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Projects/ })); });
    const mark = await screen.findByRole('button', { name: 'Mark done' });
    fireEvent.click(mark);
    fireEvent.click(mark);
    expect(api.updateBrainProject).toHaveBeenCalledTimes(1);
    await act(async () => { done.resolve({ id: 'p1', status: 'done' }); });
  });
});
