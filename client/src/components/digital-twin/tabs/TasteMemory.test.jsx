import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  addTasteEntry: vi.fn(), deleteTasteEntry: vi.fn(), getTasteMemory: vi.fn(), learnTasteMemory: vi.fn(), updateTasteEntry: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: vi.fn(async () => ({ providers: [] })) }));
vi.mock('../../../services/apiSystem.js', () => ({ patchSettingsSlice: vi.fn(async () => ({})) }));
vi.mock('../../../services/socket', () => ({ default: { connected: false, on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: ({ label }) => <p>{label} the default model</p> }));
vi.mock('../../../hooks/useDefaultModel', async (original) => ({ ...await original(), default: vi.fn(() => ({ source: 'system' })) }));
vi.mock('../../ui/Toast');

import { addTasteEntry, deleteTasteEntry, getTasteMemory, learnTasteMemory, updateTasteEntry } from '../../../services/apiDigitalTwin.js';
import { patchSettingsSlice } from '../../../services/apiSystem.js';
import useDefaultModel from '../../../hooks/useDefaultModel';
import toast from '../../ui/Toast';
import socket from '../../../services/socket';
import TasteMemory from './TasteMemory';
import { pressControl } from '../../../test/pressControl.js';

const entry = (id, over) => ({
  id, kind: 'like', domain: 'image', text: `Entry ${id}`, evidence: [{ key: `e-${id}`, link: `/mood-boards/${id}`, at: '2026-01-02T00:00:00.000Z', label: `Choice ${id}` }],
  confidence: 2, source: 'learned', pinned: false, updatedAt: '2026-01-02T00:00:00.000Z', deletedAt: null, ...over,
});
const settings = { enabled: false, recurrence: { frequency: 'weekly', interval: 1, weekdays: [0], time: '05:00' }, providerId: null, model: null };
const memory = (over) => ({ entries: [], learnedAt: null, evidenceThrough: null, learning: false, settings, lastRun: null, ...over });
const show = async (over) => {
  getTasteMemory.mockResolvedValue(memory(over));
  render(<MemoryRouter><TasteMemory changedTexts={[]} onTextChanged={vi.fn()} /></MemoryRouter>);
  await screen.findByRole('button', { name: 'Learn now' });
};

describe('TasteMemory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDefaultModel.mockReturnValue({ source: 'system' });
  });

  it('groups entries by domain and edits one in place, with its evidence only while open', async () => {
    updateTasteEntry.mockImplementation(async (id, patch) => entry(id, { ...patch, source: 'owner' }));
    await show({ entries: [entry('a'), entry('b', { domain: 'music', kind: 'dislike' }), entry('c', { domain: 'from-a-newer-version' })] });
    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['Everything', 'Images', 'Music']);
    expect(screen.queryByRole('link', { name: 'Choice a' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /Entry a/ }));
    expect(screen.getByRole('link', { name: 'Choice a' })).toHaveAttribute('href', '/mood-boards/a');
    const text = screen.getByRole('textbox', { name: 'What you like or avoid' });
    await userEvent.clear(text);
    await userEvent.type(text, 'Low, warm side light');
    await userEvent.click(screen.getByRole('button', { name: 'Avoid' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(updateTasteEntry).toHaveBeenCalledWith('a', { kind: 'dislike', domain: 'image', text: 'Low, warm side light' }, { silent: true });
    expect(await screen.findByRole('button', { name: /Low, warm side light/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('marks an entry that found no room (#26794)', async () => {
    await show({ entries: [entry('a'), entry('b')], unusedIds: ['b'] });
    expect(screen.getByRole('button', { name: /Entry b.*Not used: no room/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Entry a/ })).not.toHaveTextContent('Not used');
  });

  it('keeps the open draft when a save fails', async () => {
    updateTasteEntry.mockRejectedValue(new Error('disk is full'));
    await show({ entries: [entry('a')] });
    await userEvent.click(screen.getByRole('button', { name: /Entry a/ }));
    await userEvent.type(screen.getByRole('textbox', { name: 'What you like or avoid' }), ' at dusk');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('disk is full'));
    expect(screen.getByRole('textbox', { name: 'What you like or avoid' })).toHaveValue('Entry a at dusk');
  });

  it('turns an open question into an entry with one tap, and drops a dismissed one', async () => {
    updateTasteEntry.mockImplementation(async (id, answer) => entry(id, { ...answer, source: 'owner' }));
    deleteTasteEntry.mockResolvedValue({});
    await show({ entries: [
      entry('q1', { kind: 'question', text: 'Grain in stills only?', answers: [{ kind: 'like', text: 'Grain in still pictures.' }] }),
      entry('q2', { kind: 'question', text: 'Slow or fast cuts?', why: 'It decides the pace of the next clip.' }),
    ] });
    await userEvent.click(screen.getByRole('button', { name: /Grain in still pictures/ }));
    expect(updateTasteEntry).toHaveBeenCalledWith('q1', { kind: 'like', text: 'Grain in still pictures.' }, { silent: true });
    await waitFor(() => expect(screen.queryByText('Grain in stills only?')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Images' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Why PortOS asks' }));
    expect(screen.getByText('It decides the pace of the next clip.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Do not ask again' }));
    await waitFor(() => expect(screen.queryByText('Slow or fast cuts?')).toBeNull());
  });

  it('answers a question about an entry on that entry', async () => {
    updateTasteEntry.mockImplementation(async (_id, answer) => entry('a', { ...answer, source: 'owner' }));
    deleteTasteEntry.mockResolvedValue({});
    const about = (id, over) => entry(id, { kind: 'question', about: 'a', text: `Still true, ${id}?`, ...over });
    await show({ entries: [entry('a'), entry('b'), about('q1', { answers: [{ kind: 'like', text: 'Softer grain.' }] }), about('q2')] });

    await userEvent.click(screen.getAllByRole('button', { name: 'Keep it as it is' })[1]);
    await waitFor(() => expect(screen.queryByText('Still true, q2?')).toBeNull());
    expect(deleteTasteEntry).toHaveBeenCalledWith('q2', { silent: true });

    await userEvent.click(screen.getByRole('button', { name: /Softer grain/ }));
    await waitFor(() => expect(screen.queryByText('Still true, q1?')).toBeNull());
    expect(updateTasteEntry).toHaveBeenCalledWith('q1', { kind: 'like', text: 'Softer grain.' }, { silent: true });
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByText('Entry a')).toBeNull();
  });

  it('removes the entry a question is about, and the question with it', async () => {
    deleteTasteEntry.mockResolvedValue({});
    await show({ entries: [entry('a'), entry('q1', { kind: 'question', about: 'a', text: 'Still true?' })] });
    await userEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    await waitFor(() => expect(screen.queryByText('Entry a')).toBeNull());
    expect(deleteTasteEntry).toHaveBeenCalledWith('a', { silent: true });
    expect(screen.queryByText('Still true?')).toBeNull();
  });

  it('adds an entry', async () => {
    addTasteEntry.mockImplementation(async (draft) => entry('new', { ...draft, source: 'owner', evidence: [] }));
    await show();
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    const form = screen.getByRole('textbox', { name: 'What you like or avoid' }).closest('form');
    await userEvent.type(within(form).getByRole('textbox'), 'A dry, close vocal');
    await userEvent.selectOptions(within(form).getByRole('combobox', { name: 'Applies to' }), 'music');
    await userEvent.click(within(form).getByRole('button', { name: 'Add' }));
    expect(addTasteEntry).toHaveBeenCalledWith({ kind: 'like', domain: 'music', text: 'A dry, close vocal' }, { silent: true });
    expect(await screen.findByRole('heading', { name: 'Music' })).toBeInTheDocument();
  });

  it('learns with the model picked in this browser, else leaves the choice to the server', async () => {
    learnTasteMemory.mockResolvedValue({ learning: true });
    useDefaultModel.mockReturnValue({ source: 'browser', providerId: 'p1', model: 'small', effort: '' });
    await show();
    await userEvent.click(screen.getByRole('button', { name: 'Learn now' }));
    expect(learnTasteMemory).toHaveBeenCalledWith({ providerId: 'p1', model: 'small' }, { silent: true });
    expect(await screen.findByRole('button', { name: /Learning/ })).toBeDisabled();
  });

  it('says that a failed run changed nothing', async () => {
    await show({ lastRun: { at: '2026-01-02T00:00:00.000Z', status: 'failed', newReactions: 9, error: 'The provider timed out.' } });
    expect(screen.getByRole('alert')).toHaveTextContent('The last run changed nothing. The provider timed out.');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('writes the end of a run into a live region that was already there, also when two runs end the same', async () => {
    learnTasteMemory.mockResolvedValue({ learning: true });
    await show();
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    const finish = async (lastRun) => {
      getTasteMemory.mockResolvedValue(memory({ lastRun: { at: '2026-01-02T00:00:00.000Z', ...lastRun } }));
      await act(async () => socket.on.mock.calls.filter(([event]) => event === 'digital-twin:changed').forEach(([, listener]) => listener({})));
    };
    for (const [lastRun, text] of [
      [{ status: 'too-few', newReactions: 2 }, '2 new choices since the last run. Learning needs at least 5.'],
      [{ status: 'too-few', newReactions: 2 }, '2 new choices since the last run. Learning needs at least 5.'],
      [{ status: 'learned', newReactions: 9, counts: { added: 1 } }, 'from 9 new choices: 1 added.'],
    ]) {
      await userEvent.click(screen.getByRole('button', { name: 'Learn now' }));
      expect(region).toBeEmptyDOMElement();
      await finish(lastRun);
      expect(region).toBeInTheDocument();
      expect(region).toHaveTextContent(text);
      expect(screen.queryByRole('alert')).toBeNull();
    }
  });

  it('saves the schedule only when the user turns it on', async () => {
    await show();
    await userEvent.click(screen.getByRole('button', { name: /Schedule and model/ }));
    expect(patchSettingsSlice).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Learn on a schedule' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patchSettingsSlice).toHaveBeenCalledWith('tasteMemory', { ...settings, enabled: true }, { silent: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patchSettingsSlice).toHaveBeenCalledTimes(1);
  });
});

describe('TasteMemory keyboard focus', () => {
  const button = (name) => screen.getByRole('button', { name });

  it('returns to Add after a cancel', async () => {
    const user = userEvent.setup();
    await show();
    await pressControl(user, button('Add'));
    await pressControl(user, button('Cancel'));
    expect(button('Add')).toHaveFocus();
  });

  it('stays on Save after the learning settings are saved, and says so', async () => {
    const user = userEvent.setup();
    await show();
    await pressControl(user, button(/Schedule and model/));
    await pressControl(user, screen.getByRole('checkbox', { name: 'Learn on a schedule' }), ' ');
    await pressControl(user, button('Save'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Learning settings saved'));
    expect(button('Save')).toHaveFocus();
  });

  it('returns to Something else when an own answer to a question is cancelled', async () => {
    const user = userEvent.setup();
    await show({ entries: [entry('q1', { kind: 'question', text: 'Fog?', answers: [{ kind: 'like', text: 'Fog.' }] })] });
    await pressControl(user, button('Something else'));
    await pressControl(user, button('Cancel'));
    expect(button('Something else')).toHaveFocus();
  });

  it('returns to the entry after a cancel and goes to the list after a delete or a move', async () => {
    deleteTasteEntry.mockResolvedValue({});
    updateTasteEntry.mockImplementation(async (id, patch) => entry(id, { ...patch, source: 'owner' }));
    const user = userEvent.setup();
    await show({ entries: [entry('a'), entry('b')] });
    await pressControl(user, button(/Entry a/));
    await pressControl(user, button('Cancel'));
    expect(button(/Entry a/)).toHaveFocus();
    await user.keyboard('{Enter}');
    await pressControl(user, button('Delete'));
    await pressControl(user, button('Delete'));
    await waitFor(() => expect(screen.queryByText('Entry a')).toBeNull());
    expect(screen.getByRole('group', { name: 'Likes and things to avoid' })).toHaveFocus();

    await pressControl(user, button(/Entry b/));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Applies to' }), 'music');
    await pressControl(user, button('Save'));
    expect(await screen.findByRole('heading', { name: 'Music' })).toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });

  it('goes to the questions after an answer, and to the heading after the last one', async () => {
    updateTasteEntry.mockImplementation(async (id, answer) => entry(id, { ...answer, source: 'owner' }));
    const question = (id, text) => entry(id, { kind: 'question', text: `About ${text}?`, answers: [{ kind: 'like', text }] });
    const user = userEvent.setup();
    await show({ entries: [question('q1', 'Grain'), question('q2', 'Haze')] });
    await pressControl(user, button(/Grain/));
    await waitFor(() => expect(screen.queryByText('About Grain?')).toBeNull());
    expect(screen.getByRole('group', { name: 'Open questions' })).toHaveFocus();
    await pressControl(user, button(/Haze/));
    await waitFor(() => expect(screen.queryByText('About Haze?')).toBeNull());
    expect(screen.getByRole('heading', { name: 'What you like and avoid' })).toHaveFocus();
  });
});
