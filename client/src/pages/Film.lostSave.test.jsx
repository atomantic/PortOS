// A script save can reach the server while its answer never reaches the page. These follow such a save, and the failures
// that must stay failures, against a stand-in for the server's stored draft that refuses a stale base.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { draft, editShot, openFilm, saveScript, saveScriptButton, settleFilm, slotsSaved } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing } from '../services/apiFilm.js';
import toast from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));

const SCRIPT = draft.activeDraftBody.replace('A door opens.', '[[TAKE cabin.mp4]]\nA door opens.');
const FADE = { transitionOut: 'fade' };
const lost = () => Object.assign(new Error('Server unreachable'), { code: 'SERVER_UNREACHABLE' });
let stored;
let revision;

const current = () => structuredClone({ ...draft, activeDraftBody: stored.body, activeDraftVersionId: 'one',
  drafts: [{ id: 'one', contentHash: stored.hash, finishing: stored.finishing }] });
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
  stored = { body: SCRIPT, hash: 'h0', finishing: { revision: 'f0', filmLook: null, shots: { pier: FADE } } };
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
  for (const mock of [getWritersRoomWork, saveWritersRoomDraft, saveWritersRoomFinishing]) mock.mockReset();
});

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
});
