import { describe, expect, it, vi, afterAll } from 'vitest';
import { rm } from 'node:fs/promises';
import { makePathsProxy, lazyTempDataRoot } from '../../lib/mockPathsDataRoot.js';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { filmLookPreset } from '../../lib/film/filmLook.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-finishing-') }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const { default: writersRoomRoutes } = await import('../writersRoom.js');
const { writersRoomEvents } = await import('../../services/writersRoomEvents.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use(errorMiddleware);

afterAll(() => rm(lazyTempDataRoot('portos-finishing-'), { recursive: true, force: true }));

describe('Film finishing (film look + start/mid/end shot effects)', () => {
  it('saves film look and per-shot effects per draft version and keeps them through saves, snapshots and version switches', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Reel', kind: 'screenplay' })).body;
    const first = work.activeDraftVersionId;
    const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const active = (data) => data.drafts.find((draft) => draft.id === data.activeDraftVersionId);
    const save = (draftId, payload) => request(app)
      .put(`/api/writers-room/works/${work.id}/versions/${draftId}/finishing`)
      .send(payload);

    expect(active(await read())).not.toHaveProperty('finishing');

    const vision500t = filmLookPreset('kodak-vision3-500t');
    const clean = filmLookPreset('none');
    const firstSave = await save(first, {
      baseRevision: null,
      filmLook: vision500t,
      shots: {
        A1: {
          transitionIn: 'camera-flash',
          wipeOut: { style: 'push-left', lengthSec: 0.4 },
          cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.6 },
          glitches: [{ atSec: 2.5, style: 'color-split', lengthSec: 0.5, strength: 0.8 }],
        },
        A2: {
          filmLook: clean,
        },
        A3: {},
      },
    });
    expect(firstSave.status).toBe(200);
    expect(firstSave.body.filmLook).toEqual(vision500t);
    expect(firstSave.body.shots).toEqual({
      A1: {
        transitionIn: 'camera-flash',
        wipeOut: { style: 'push-left', lengthSec: 0.4 },
        cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.6 },
        glitches: [{ atSec: 2.5, style: 'color-split', lengthSec: 0.5, strength: 0.8 }],
      },
      A2: { filmLook: clean },
    });

    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: 'EXT. PIER\n[[SHOT A1 8s | Wide]]\nFog rolls in.' });
    expect(active(await read()).finishing).toEqual(firstSave.body);

    await request(app).post(`/api/writers-room/works/${work.id}/versions`).send({});
    const second = (await read()).activeDraftVersionId;
    expect(active(await read()).finishing).toEqual(firstSave.body);

    // Clearing the film look collapses neutral to null without affecting draft 1.
    const cleared = await save(second, { baseRevision: firstSave.body.revision, filmLook: clean, shots: {} });
    expect(cleared.status).toBe(200);
    expect(cleared.body.filmLook).toBeNull();
    expect(cleared.body.shots).toEqual({});

    // Stale revision conflicts with 409.
    const conflict = await save(second, { baseRevision: firstSave.body.revision, filmLook: null, shots: {} });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('FINISHING_CONFLICT');

    // Switching back to draft 1 restores its independent finishing state.
    await request(app).patch(`/api/writers-room/works/${work.id}/versions/${first}`);
    expect(active(await read()).finishing).toEqual(firstSave.body);
  });

  it('stores a preset sent by name as that preset, for the film and for a shot (#28330)', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Tape', kind: 'screenplay' })).body;
    const saved = await request(app)
      .put(`/api/writers-room/works/${work.id}/versions/${work.activeDraftVersionId}/finishing`)
      .send({ baseRevision: null, filmLook: { preset: 'vhs' }, shots: { A1: { filmLook: { preset: 'vhs', grain: 0.1 } } } });

    expect(saved.status).toBe(200);
    expect(saved.body.filmLook).toEqual(filmLookPreset('vhs'));
    expect(saved.body.shots.A1.filmLook).toEqual({ ...filmLookPreset('vhs'), grain: 0.1 });
  });

  it('saves camera setups and shot assignments per draft version beside the grade, frame and shot settings (#25113)', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Ride', kind: 'screenplay' })).body;
    const first = work.activeDraftVersionId;
    const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const active = (data) => data.drafts.find((draft) => draft.id === data.activeDraftVersionId);
    const save = (draftId, payload) => request(app).put(`/api/writers-room/works/${work.id}/versions/${draftId}/finishing`).send(payload);
    const look = filmLookPreset('kodak-vision3-500t');
    const cameras = {
      setups: [
        { id: 'cam-pov', name: 'Low handheld POV', height: 'knee', angle: 'low', support: 'handheld', motion: { move: 'handheld' } },
        { id: 'cam-observer', name: 'Observer', height: 'eye', shotSize: 'wide', motion: { move: 'tilt-up', endFraming: 'wide' } },
      ],
      defaultId: 'cam-pov',
    };
    const shots = {
      b: { camera: { setupId: 'cam-observer', reason: 'show where the rider lands', overrides: { angle: 'high' } }, clipVolume: 0.4 },
      c: { camera: { setupId: 'cam-removed' } },
    };

    const saved = await save(first, { baseRevision: null, filmLook: look, frame: { aspect: '2.39:1', height: 1080 }, shots, cameras });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.cameras).toEqual(cameras);
    // An assignment to a setup that is gone is kept as written, so the editor can flag it rather than substitute another.
    expect(saved.body.shots).toEqual(shots);
    expect(saved.body.frame).toEqual({ aspect: '2.39:1', height: 1080 });
    expect(active(await read()).finishing).toEqual(saved.body);

    // A new version starts with the same setups; changing them there leaves the first version's alone.
    await request(app).post(`/api/writers-room/works/${work.id}/versions`).send({});
    const second = (await read()).activeDraftVersionId;
    const changed = await save(second, { baseRevision: saved.body.revision, filmLook: look, frame: saved.body.frame, shots: { b: { clipVolume: 0.4 } } });
    expect(changed.status).toBe(200);
    expect(changed.body).not.toHaveProperty('cameras');
    expect(changed.body.filmLook).toEqual(look);
    await request(app).patch(`/api/writers-room/works/${work.id}/versions/${first}`);
    expect(active(await read()).finishing).toEqual(saved.body);

    const bad = (payload) => save(first, { baseRevision: saved.body.revision, ...payload });
    expect((await bad({ cameras: { setups: [{ id: 'cam-x', name: 'X', height: 'rooftop' }] } })).status).toBe(400);
    expect((await bad({ cameras: { setups: [{ id: 'cam-x', name: 'X', motion: { move: 'levitate' } }] } })).status).toBe(400);
    expect((await bad({ shots: { b: { camera: { setupId: 'Observer' } } } })).status).toBe(400);
  });

  it('saves a shot\'s motion text and Motion from still apart from its visual prompt, per draft version (#25114)', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Cart', kind: 'screenplay' })).body;
    const first = work.activeDraftVersionId;
    const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
    const active = (data) => data.drafts.find((draft) => draft.id === data.activeDraftVersionId);
    const save = (draftId, payload) => request(app).put(`/api/writers-room/works/${work.id}/versions/${draftId}/finishing`).send(payload);

    const saved = await save(first, { baseRevision: null, shots: { A1: { prompt: 'A cart on the pier.', motionMode: true, motionPrompt: 'The wheel stops.', screenTravel: 'right' } } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.shots.A1).toEqual({ prompt: 'A cart on the pier.', motionMode: true, motionPrompt: 'The wheel stops.', screenTravel: 'right' });
    expect(active(await read()).finishing).toEqual(saved.body);

    // Reset motion clears only the motion text; turning the mode off keeps the text for later.
    const reset = await save(first, { baseRevision: saved.body.revision, shots: { A1: { prompt: 'A cart on the pier.', motionMode: true, motionPrompt: null } } });
    expect(reset.body.shots.A1).toEqual({ prompt: 'A cart on the pier.', motionMode: true });
    const off = await save(first, { baseRevision: reset.body.revision, shots: { A1: { prompt: 'A cart on the pier.', motionMode: false, motionPrompt: 'The wheel stops.' } } });
    expect(off.body.shots.A1).toEqual({ prompt: 'A cart on the pier.', motionPrompt: 'The wheel stops.' });

    // A new version carries it; restoring the first version restores its own.
    await request(app).post(`/api/writers-room/works/${work.id}/versions`).send({});
    const second = (await read()).activeDraftVersionId;
    expect(active(await read()).finishing.shots.A1).toEqual(off.body.shots.A1);
    await save(second, { baseRevision: off.body.revision, shots: { A1: { motionMode: true, motionPrompt: 'The wheel spins on.' } } });
    await request(app).patch(`/api/writers-room/works/${work.id}/versions/${first}`);
    expect(active(await read()).finishing.shots.A1).toEqual(off.body.shots.A1);

    const over = await save(first, { baseRevision: off.body.revision, shots: { A1: { motionPrompt: 'x'.repeat(4001) } } });
    expect(over.status).toBe(400);
    expect(JSON.stringify(over.body)).toContain('Shot prompt is 4001 characters; the limit is 4000.');
  });

  describe('PATCH (#28332)', () => {
    const script = 'EXT. PIER\n[[SHOT a 4s]]\nFog rolls in.\n\n[[SHOT kitchen-door 4s]]\nThe door opens.';
    const design = { active: 'v1', versions: [{ id: 'v1', code: 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }' }] };
    const setup = async () => {
      const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Door', kind: 'screenplay' })).body;
      await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: script });
      const url = `/api/writers-room/works/${work.id}/versions/${work.activeDraftVersionId}/finishing`;
      const put = await request(app).put(url).send({
        baseRevision: null,
        filmLook: filmLookPreset('vhs'),
        frame: { aspect: '4:3', height: 720 },
        cameras: { setups: [{ id: 'cam-a', name: 'Observer' }] },
        shots: { a: { clipVolume: 0.5, mirror: true, textEffect: { text: 'Before', design } }, 'kitchen-door': { reverse: true } },
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      const saved = put.body;
      const read = async () => (await request(app).get(`/api/writers-room/works/${work.id}`)).body.drafts[0].finishing;
      return { work, url, saved, read, patch: (body) => request(app).patch(url).send(body) };
    };

    it('changes only what was sent, clears with null and keeps a designed title', async () => {
      const { work, saved, read, patch } = await setup();
      const events = [];
      const onChanged = (event) => events.push(event);
      writersRoomEvents.on('work-changed', onChanged);
      const slowed = await patch({ shots: { a: { speedFps: -12 } } });
      writersRoomEvents.off('work-changed', onChanged);
      expect(slowed.status, JSON.stringify(slowed.body)).toBe(200);
      expect(slowed.body.changedShotIds).toEqual(['a']);
      expect(slowed.body.finishing).toEqual({
        ...saved, revision: slowed.body.finishing.revision, shots: { ...saved.shots, a: { ...saved.shots.a, speedFps: -12 } },
      });
      expect(await read()).toEqual(slowed.body.finishing);
      expect(events).toContainEqual({ workId: work.id, draftId: work.activeDraftVersionId, part: 'finishing' });

      const cleared = await patch({ filmLook: null, shots: { a: { mirror: null, textEffect: { text: 'After' } }, 'kitchen-door': null } });
      expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
      expect(cleared.body.changedShotIds).toEqual(['a', 'kitchen-door']);
      expect(cleared.body.finishing.filmLook).toBeNull();
      expect(cleared.body.finishing.frame).toEqual(saved.frame);
      expect(cleared.body.finishing.cameras).toEqual(saved.cameras);
      const { mirror: _mirror, ...kept } = slowed.body.finishing.shots.a;
      expect(cleared.body.finishing.shots).toEqual({ a: { ...kept, textEffect: { ...kept.textEffect, text: 'After' } } });

      // A missing film look keeps the saved one.
      const looked = await patch({ filmLook: { preset: 'vhs' } });
      expect(looked.body.finishing.filmLook).toEqual(filmLookPreset('vhs'));
      expect((await patch({ frame: null })).body.finishing).toMatchObject({ filmLook: filmLookPreset('vhs') });
      expect(await read()).not.toHaveProperty('frame');
    });

    it('lands two changes sent together and refuses a stale revision', async () => {
      const { saved, read, patch } = await setup();
      const both = await Promise.all([patch({ shots: { a: { speedFps: 24 } } }), patch({ shots: { 'kitchen-door': { mirror: true } } })]);
      expect(both.map((res) => res.status)).toEqual([200, 200]);
      expect((await read()).shots).toMatchObject({ a: { speedFps: 24 }, 'kitchen-door': { reverse: true, mirror: true } });

      const stale = await patch({ baseRevision: saved.revision, filmLook: null });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('FINISHING_CONFLICT');
    });

    it('refuses a shot id that is not in the script, and text fields for a shot with no text, saving nothing', async () => {
      const { read, patch } = await setup();
      const before = await read();
      const refused = await patch({ filmLook: null, shots: { a: { speedFps: 24 }, 2: { mirror: true } } });
      expect(refused.status).toBe(422);
      expect(refused.body.code).toBe('FINISHING_SHOT_UNKNOWN');
      expect(refused.body.error).toBe('There is no shot `2`. Shot number 2 is `kitchen-door`.');
      expect(refused.body.context).toMatchObject({ unknownShotIds: ['2'], shotIds: ['a', 'kitchen-door'] });
      expect((await patch({ shots: { 'kitchen-door': { textEffect: { position: 'center' } } } })).status).toBe(400);
      expect(await read()).toEqual(before);
    });
  });

  it('refuses an effect key it would drop and a text window that never shows, naming the field (#28337)', async () => {
    const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Refusals', kind: 'screenplay' })).body;
    await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body: 'INT. ROOM\n[[SHOT a 8s]]\nWait.' });
    const url = `/api/writers-room/works/${work.id}/versions/${work.activeDraftVersionId}/finishing`;
    const put = (shot) => request(app).put(url).send({ baseRevision: null, shots: { a: shot } });
    const patch = (shot) => request(app).patch(url).send({ shots: { a: shot } });

    for (const [shot, key] of [
      [{ glitches: [{ atSec: 1, style: 'color-split', lenghtSec: 2 }] }, 'lenghtSec'],
      [{ wipeIn: { style: 'push-left', length: 1 } }, 'length'],
      [{ cutEffect: { style: 'dissolve', overlap: 2 } }, 'overlap'],
    ]) {
      for (const send of [put, patch]) {
        const refused = await send(shot);
        expect(refused.status).toBe(400);
        expect(refused.body.context.details[0]).toMatchObject({ message: `Unrecognized key: "${key}"` });
        expect(refused.body.context.details[0].path).toMatch(/^shots\.a\./);
      }
    }

    const backwards = await put({ textEffect: { text: 'Later', startSec: 5, endSec: 1 } });
    expect(backwards.status).toBe(400);
    expect(JSON.stringify(backwards.body)).toContain('textEffect.endSec');
    expect(JSON.stringify(backwards.body)).toContain('endSec 1 is not after startSec 5');

    // A patch sends one end of the window; the other is the saved one.
    const saved = await put({ textEffect: { text: 'Later', startSec: 5, endSec: 7 } });
    expect(saved.body.shots.a.textEffect).toMatchObject({ startSec: 5, endSec: 7 });
    for (const textEffect of [{ endSec: 5 }, { startSec: 7 }]) {
      const refused = await patch({ textEffect });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain('shots.a.textEffect.endSec');
    }
    const moved = await patch({ textEffect: { startSec: 6 } });
    expect(moved.body.finishing.shots.a.textEffect).toMatchObject({ startSec: 6, endSec: 7 });
    // An effect past the end of its shot is kept, so a longer shot brings it back.
    const late = await patch({ glitches: [{ atSec: 500, style: 'color-split' }] });
    expect(late.body.finishing.shots.a.glitches).toEqual([{ atSec: 500, style: 'color-split' }]);
  });

  it('rejects unknown film look keys, unsupported versions and invalid shot effects', async () => {
    const send = (body) => request(app)
      .put('/api/writers-room/works/wr-work-x/versions/wr-draft-x/finishing')
      .send(body);
    expect((await send({ baseRevision: null, filmLook: { version: 4 } })).status).toBe(400);
    expect((await send({ baseRevision: null, filmLook: { bogus: 1 } })).status).toBe(400);
    expect((await send({ baseRevision: null, shots: { A1: { transitionIn: 'not-a-glitch' } } })).status).toBe(400);
    expect((await send({ baseRevision: null, shots: { A1: { wipeIn: { style: 'spiral' } } } })).status).toBe(400);
    expect((await send({ baseRevision: null, shots: { A1: { cutEffect: { style: 'explode' } } } })).status).toBe(400);
  });
});
