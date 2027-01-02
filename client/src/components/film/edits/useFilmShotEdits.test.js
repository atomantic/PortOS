import { expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { filmScript } from '../../../lib/filmScript.js';
import { saveWritersRoomFinishing, saveWritersRoomSoundtrack } from '../../../services/apiFilm';
import useFilmFinishing from '../useFilmFinishing.js';
import useFilmSoundtrack from '../useFilmSoundtrack.js';
import useFilmShotEdits from './useFilmShotEdits.js';

vi.mock('../../../services/apiSystem.js', () => ({ getSettings: async () => ({ videoAudioTrackLimit: 8 }) }));
vi.mock('../../../services/apiFilm', () => ({ saveWritersRoomFinishing: vi.fn(), saveWritersRoomSoundtrack: vi.fn() }));
vi.mock('../../../services/apiTracks', () => ({ uploadMusicLibraryFile: vi.fn() }));
vi.mock('../../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), dismiss: vi.fn() } }));

// Uniquely catches one of the three settings of a split missing from the script edit, where its Undo would leave it behind.
it('splits a shot as one edit that carries its finishing, followed sound and 3D blocking', async () => {
  const body = '[[SHOT a 4s]]\nOne.\n[[TAKE a.mp4 | Wide]]\n\n[[SHOT b 6s]]\nTwo.';
  const piece = { shotId: 'a', inSec: 5, durationSec: 4, clipStartSec: 1 };
  const track = { id: 'steps', role: 'effects', filename: 'a.wav', label: 'Steps', offsetSec: 0, gain: 1, muted: false, followShots: { pieces: [piece] } };
  const work = { id: 'example', activeDraftVersionId: 'v1', drafts: [{
    id: 'v1', contentHash: 'h', finishing: { revision: 1, shots: { a: { clipStartSec: 1, transitionOut: 'fade' } } }, soundtrack: { revision: 1, tracks: [track] },
  }] };
  saveWritersRoomFinishing.mockResolvedValue({ revision: 2 });
  saveWritersRoomSoundtrack.mockResolvedValue({ revision: 2, tracks: [] });
  const previz = { available: true, previz: { cast: [], shots: { a: { set: { kind: 'builtin', id: 'floor' }, blocking: [] } } }, commit: vi.fn() };
  const onReplaceBody = vi.fn();
  const { result } = renderHook(() => useFilmShotEdits({
    bodyRef: { current: body }, plan: filmScript(body), previz, onReplaceBody, reservedShotIds: () => [],
    finishing: useFilmFinishing({ work, onChange: vi.fn() }), soundtrack: useFilmSoundtrack({ work, onChange: vi.fn() }),
  }));

  act(() => { result.current.splitShot('a', 1); });

  const second = { shotId: 'a-2', inSec: 6, durationSec: 3, clipStartSec: 2 };
  expect(onReplaceBody).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'Split shot', { save: true, settings: {
    finishing: {
      a: { before: { transitionOut: 'fade' }, after: {} },
      'a-2': { before: {}, after: { clipStartSec: 2, transitionOut: 'fade' } },
    },
    soundtrack: { steps: { before: { followShots: { pieces: [piece] } }, after: { followShots: { pieces: [piece, second] } } } },
    blocking: { splits: [{ fromId: 'a', toId: 'a-2', ratio: 0.25 }] },
  } });
  expect(filmScript(onReplaceBody.mock.calls[0][0]).scenes.map((shot) => [shot.sceneId, shot.endSec - shot.startSec])).toEqual([['a', 1], ['a-2', 3], ['b', 6]]);
  await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledOnce());
  expect(saveWritersRoomFinishing.mock.calls[0][2].shots).toEqual({ a: { clipStartSec: 1 }, 'a-2': { clipStartSec: 2, transitionOut: 'fade' } });
  // Blocking is refused for a shot the saved script does not have yet, so it waits for that save.
  expect(previz.commit).not.toHaveBeenCalled();
});
