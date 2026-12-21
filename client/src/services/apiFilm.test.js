import { describe, expect, it, vi } from 'vitest';

const request = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('./apiCore.js', () => ({ request }));

const { saveWritersRoomFinishing } = await import('./apiFilm.js');

describe('saveWritersRoomFinishing', () => {
  // The route replaces the whole finishing slot, so a part left out of the body would be cleared on the server.
  it('sends the frame and camera setups with the look and shots', async () => {
    const cameras = { setups: [{ id: 'cam-pov', name: 'POV' }], defaultId: 'cam-pov' };
    await saveWritersRoomFinishing('w', 'd', { filmLook: null, frame: { aspect: '4:3', height: 720 }, shots: {}, cameras, baseRevision: 'r1' }, { silent: true });
    const [url, options] = request.mock.calls[0];
    expect(url).toBe('/writers-room/works/w/versions/d/finishing');
    expect(JSON.parse(options.body)).toEqual({ filmLook: null, frame: { aspect: '4:3', height: 720 }, shots: {}, cameras, baseRevision: 'r1' });
    expect(options.silent).toBe(true);
  });
});
