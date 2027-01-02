// A script save can reach the server while its answer never reaches the page. These follow such a save, and the failures
// that must stay failures, against a stand-in for the server's stored draft that refuses a stale base.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { draft, editShot, openFilm, pushWorkChanged, saveScript, saveScriptButton, settleFilm, slotsSaved } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, snapshotWritersRoomDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing } from '../services/apiFilm.js';
import toast from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));

const SCRIPT = draft.activeDraftBody.replace('A door opens.', '[[TAKE cabin.mp4]]\nA door opens.');
const FADE = { transitionOut: 'fade' };
const lost = () => Object.assign(new Error('Server unreachable'), { code: 'SERVER_UNREACHABLE' });
let stored;
let revision;

const current = () => structuredClone({ ...draft, activeDraftBody: stored.body, activeDraftVersionId: stored.id,
  drafts: [{ id: stored.id, contentHash: stored.hash, finishing: stored.finishing }] });
const store = (body, baseDraft) => {
  if (baseDraft.contentHash !== stored.hash) throw Object.assign(new Error('Changed elsewhere'), { status: 409, code: 'DRAFT_CONFLICT' });
  stored.body = body;
  stored.hash = `h${++revision}`;
};
const answer = async (_id, body, { baseDraft }) => { store(body, baseDraft); return current(); };
/** The next save is stored, and its answer never arrives. */
const loseNextAnswer = () => saveWritersRoomDraft.mockImplementationOnce(async (_id, body, { baseDraft }) => {
  store(body, baseDraft);
  throw lost();
});

beforeEach(() => {
  revision = 0;
  stored = { id: 'one', body: SCRIPT, hash: 'h0',finishing: { revision: 'f0', filmLook: null, shots: { pier: FADE } } };
  getWritersRoomWork.mockImplementation(async () => current());
  saveWritersRoomDraft.mockImplementation(answer);
  saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { baseRevision, ...finishing }) => {
    stored.finishing = { ...structuredClone(finishing), revision: `f${++revision}` };
    return structuredClone(stored.finishing);
  });
  vi.spyOn(toast, 'error');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const mock of [getWritersRoomWork, saveWritersRoomDraft, snapshotWritersRoomDraft, saveWritersRoomFinishing]) mock.mockReset();
});

/** Types a change, moves the saved script elsewhere and chooses to keep both, so the typed text goes to a new version. */
const keepBoth = async (save) => {
  await openFilm(undefined, '/film/example/script/pier');
  fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
  stored.body = SCRIPT.replace('A boat drifts.', 'A boat sinks.');
  stored.hash = 'elsewhere';
  await pushWorkChanged({ draftId: 'one', part: 'body' });
  snapshotWritersRoomDraft.mockImplementation(async () => { stored.id = 'two'; return current(); });
  saveWritersRoomDraft.mockImplementationOnce(save);
  const compare = await screen.findByRole('button', { name: 'Compare' });
  await waitFor(() => expect(compare).toBeEnabled());
  await act(async () => { fireEvent.click(compare); });
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Keep both: save mine as a new version' })); });
};
/** Saves a further change and returns the base it was sent against. */
const nextSave = async () => {
  const sends = saveWritersRoomDraft.mock.calls.length;
  fireEvent.change(editShot(), { target: { value: 'A boat turns.' } });
  saveScript();
  await waitFor(() => expect(stored.body).toContain('A boat turns.'));
  await settled();
  expect(saveWritersRoomDraft.mock.calls).toHaveLength(sends + 1);
  return saveWritersRoomDraft.mock.calls.at(-1)[2].baseDraft;
};

const key = (init) => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, ...init })); });
const settled = async () => { await slotsSaved(); await settleFilm(); };

describe('Film script save whose answer is lost (#28476)', () => {
  it('ends as saved, and the shot settings follow the script through Undo and Redo', async () => {
    await openFilm(undefined, '/film/example/shot/pier');
    loseNextAnswer();
    await act(async () => { timeline.props.onSplitShot('pier', 2); });
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier-2 2s]]'));
    await settled();
    expect(saveScriptButton()).not.toBeInTheDocument();
    const halves = structuredClone(stored.finishing.shots);
    expect(halves['pier-2']).toMatchObject(FADE);

    loseNextAnswer();
    await key();
    await waitFor(() => expect(stored.body).toBe(SCRIPT));
    await settled();
    expect(saveScriptButton()).not.toBeInTheDocument();
    expect(stored.finishing.shots).toEqual({ pier: FADE });

    await key({ shiftKey: true });
    await waitFor(() => expect(stored.body).toContain('[[SHOT pier-2 2s]]'));
    await settled();
    expect(stored.finishing.shots).toEqual(halves);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ['answered with an HTTP status although the text was stored', async (_id, body, { baseDraft }) => {
      store(body, baseDraft);
      throw Object.assign(new Error('Server error'), { status: 500 });
    }, 'Save failed: Server error'],
    ['lost before the text was stored', async () => { throw lost(); }, 'Save failed: Server unreachable'],
  ])('stays a failure when %s', async (_case, fail, message) => {
    await openFilm(undefined, '/film/example/script/pier');
    fireEvent.change(editShot(), { target: { value: 'A boat sails.' } });
    saveWritersRoomDraft.mockImplementationOnce(fail);
    saveScript();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
    await waitFor(() => expect(saveScriptButton()).toBeEnabled());
    await settleFilm();
    const sends = saveWritersRoomDraft.mock.calls.length;
    saveScript();
    await waitFor(() => expect(saveWritersRoomDraft.mock.calls).toHaveLength(sends + 1));
    expect(saveWritersRoomDraft.mock.calls.at(-1)[2].baseDraft).toEqual({ id: 'one', contentHash: 'h0' });
  });

  it('ends as saved when the new version that keeps both texts is stored', async () => {
    vi.spyOn(toast, 'success');
    await keepBoth(async (_id, body, { baseDraft }) => { store(body, baseDraft); throw lost(); });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved as a new version'));
    await settled();
    expect(saveScriptButton()).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    expect(await nextSave()).toEqual({ id: 'two', contentHash: 'h1' });
  });

  it('stays a failure when the new version was not stored, and keeps the text it was copied with as the base', async () => {
    await keepBoth(async () => { throw lost(); });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Save failed: Server unreachable'));
    await waitFor(() => expect(saveScriptButton()).toBeEnabled());
    await settleFilm();
    expect(stored.body).toContain('A boat sinks.');
    expect(await nextSave()).toEqual({ id: 'two', contentHash: 'elsewhere' });
  });
});
