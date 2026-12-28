import { describe, expect, it } from 'vitest';
import { DAW_MAX_CLIPS_PER_LANE, DAW_MAX_SECONDS, DAW_SAMPLE_RATE } from '../../lib/daw/dawLimits.js';
import { dawSessionSchema } from '../../lib/daw/dawValidation.js';
import {
  moveClip, setClipRate, splitClip, toggleClipLoop, trimClipEnd, trimClipStart,
} from '../../lib/daw/dawClipEdits.js';
import {
  applySessionEdits, applySessionPatch, buildSession, createSessionMutation, normalizeSessionRecord, sessionRevision, stripSessionMeta, summarizeEditOp,
} from './logic.js';

const SUBMISSION = {
  style: 'warm analog drums',
  submissionId: '6f1c2a3e-4b5d-4e6f-8a9b-0c1d2e3f4a5b',
  songIds: ['11111111-2222-4333-8444-555555555555'],
  externalSongId: '11111111-2222-4333-8444-555555555555',
};

const ingredient = (id, extra = {}) => ({
  id, audioFilename: 'loop.wav', range: { startSec: 0, endSec: 4 }, laneIds: [], target: 'suno',
  createdAt: '2026-12-01T00:00:00.000Z', ...extra,
});

const makeSession = () => buildSession({
  title: 'Fixture mix',
  ingredients: [ingredient('ingredient-a'), ingredient('ingredient-b')],
}, { id: 'daw-test', now: '2026-12-01T00:00:00.000Z' });

// recordSubmission's shape: a function change that writes the Suno record onto one ingredient.
const recordOn = (ingredientId) => (current) => ({
  ingredients: current.ingredients.map((item) => (item.id === ingredientId
    ? { ...item, target: 'suno', ...SUBMISSION }
    : item)),
});

// What a client autosave sends: its own ingredient list, without the server's Suno fields.
const clientList = (ingredients) => ({
  ingredients: ingredients.map(({ id, audioFilename, range, laneIds, target, createdAt }) => (
    { id, audioFilename, range, laneIds, target, createdAt }
  )),
});

describe('applySessionPatch keeps the server-owned Suno submission record', () => {
  it('keeps the submission fields when an autosave patch lacks them', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    const autosaved = applySessionPatch(recorded, clientList([
      { ...ingredient('ingredient-a'), range: { startSec: 0, endSec: 2 } },
      ingredient('ingredient-b'),
    ]));
    const kept = autosaved.ingredients.find((item) => item.id === 'ingredient-a');
    expect(kept).toMatchObject({ ...SUBMISSION, target: 'suno', range: { startSec: 0, endSec: 2 } });
  });

  it('ignores submission fields a client sends for an ingredient the server has recorded', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    const forged = applySessionPatch(recorded, {
      ingredients: [{ ...ingredient('ingredient-a'), submissionId: '99999999-9999-4999-8999-999999999999', songIds: [] }],
    });
    expect(forged.ingredients[0]).toMatchObject(SUBMISSION);
  });

  it('strips submission fields from a client-created ingredient', () => {
    const session = makeSession();
    const created = applySessionPatch(session, {
      ingredients: [...clientList(session.ingredients).ingredients, { ...ingredient('ingredient-new'), ...SUBMISSION }],
    });
    const added = created.ingredients.find((item) => item.id === 'ingredient-new');
    expect(added).toBeDefined();
    expect(added.submissionId).toBeUndefined();
    expect(added.songIds).toBeUndefined();
    expect(added.style).toBeUndefined();
  });

  it('still removes an ingredient the client no longer lists', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    const removed = applySessionPatch(recorded, clientList([ingredient('ingredient-b')]));
    expect(removed.ingredients.map((item) => item.id)).toEqual(['ingredient-b']);
  });

  it('keeps full control for a server-side function change (recordSubmission)', () => {
    const recorded = applySessionPatch(makeSession(), recordOn('ingredient-a'));
    expect(recorded.ingredients.find((item) => item.id === 'ingredient-a')).toMatchObject(SUBMISSION);
  });
});

const clipFixture = (id = 'clip-1', extra = {}) => ({
  id, label: 'Verse', audioFilename: 'verse.wav',
  startSec: 2, durationSec: 4, inSec: 0, outSec: 4,
  fadeInSec: 0.25, fadeOutSec: 0.5, gainDb: 0, playbackRate: 1, loop: false,
  ...extra,
});

const richSession = () => buildSession({
  title: 'Collab mix',
  groups: [{ id: 'grp-1', name: 'Drums Bus', gainDb: 0, pan: 0 }],
  lanes: [
    { id: 'lane-1', name: 'Vox', kind: 'audio', groupId: 'grp-1', clips: [clipFixture('clip-1')] },
    { id: 'lane-2', name: 'Bass', kind: 'audio', clips: [] },
  ],
}, { id: 'daw-collab', now: '2026-12-01T00:00:00.000Z' });

describe('DAW session revisions and client attribution', () => {
  it('starts new sessions at revision 1 and normalizes legacy records without revision', () => {
    const created = makeSession();
    expect(created.revision).toBe(1);
    const { revision: _omitted, ...legacy } = created;
    expect(sessionRevision(legacy)).toBe(1);
    expect(normalizeSessionRecord(legacy)).toMatchObject({ id: 'daw-test', revision: 1 });
    expect(normalizeSessionRecord({ ...legacy, lastExternalEdit: { client: 'bad client!' } })).not.toHaveProperty('lastExternalEdit');
  });

  it('increments revision on every committed patch and rejects stale expectedRevision with 409', () => {
    const v1 = makeSession();
    const v2 = applySessionPatch(v1, createSessionMutation({ bpm: 128 }, { expectedRevision: 1, editClient: 'claude-code', editOp: 'patch' }));
    expect(v2.revision).toBe(2);
    expect(v2.bpm).toBe(128);
    expect(v2.lastExternalEdit).toMatchObject({ client: 'claude-code', op: 'patch', at: expect.any(String) });

    expect(() => applySessionPatch(v2, createSessionMutation({ bpm: 132 }, { expectedRevision: 1 }))).toThrowError(
      expect.objectContaining({ status: 409, code: 'REVISION_CONFLICT', context: { revision: 2, expectedRevision: 1 } }),
    );

    // Server-side function mutation preserves lastExternalEdit while incrementing revision.
    const v3 = applySessionPatch(v2, (current) => ({ bars: current.bars + 4 }));
    expect(v3.revision).toBe(3);
    expect(v3.lastExternalEdit).toEqual(v2.lastExternalEdit);

    // Unattributed client patch clears lastExternalEdit.
    const v4 = applySessionPatch(v3, createSessionMutation({ bpm: 124 }, { expectedRevision: 3, clearExternalEdit: true }));
    expect(v4.revision).toBe(4);
    expect(v4.lastExternalEdit).toBeUndefined();
  });

  it('summarizes single and multi-op edit labels cleanly', () => {
    expect(summarizeEditOp([{ op: 'mix-lane' }])).toBe('mix-lane');
    expect(summarizeEditOp([{ op: 'mix-lane' }, { op: 'move-clip' }, { op: 'update-master' }])).toBe('mix-lane (+2)');
  });
});

describe('DAW autosave schema compatibility', () => {
  it('accepts arrangement edits after clamping at sample and timeline limits', () => {
    const session = stripSessionMeta(richSession());
    const sample = 1 / DAW_SAMPLE_RATE;
    const slow = clipFixture('slow', { inSec: 1, outSec: 2, playbackRate: 0.25 });
    const fast = clipFixture('fast', { outSec: sample, durationSec: sample, fadeInSec: 0, fadeOutSec: 0 });
    const edge = clipFixture('edge', { startSec: DAW_MAX_SECONDS - 1.5 * sample, durationSec: sample, fadeInSec: 0, fadeOutSec: 0 });

    for (const clips of [
      [trimClipStart(slow, 6)],
      splitClip(slow, 4, () => 'second-half'),
      [setClipRate(fast, 4)],
      [toggleClipLoop({ ...fast, loop: true, playbackRate: 4 })],
      [moveClip(edge, DAW_MAX_SECONDS + 1)],
      [trimClipEnd(edge, DAW_MAX_SECONDS + 1, DAW_MAX_SECONDS + 1)],
      [trimClipEnd({ ...edge, loop: true }, DAW_MAX_SECONDS + 1)],
      [setClipRate(edge, 0.25)],
    ]) {
      expect(dawSessionSchema.parse({ ...session, lanes: [{ ...session.lanes[0], clips }] }).lanes[0].clips).toHaveLength(clips.length);
    }
  });
});

describe('applySessionEdits granular operations', () => {
  it('applies all 11 edit operations atomically across lanes, clips, groups, and master', () => {
    const s = richSession();
    const edited = applySessionPatch(s, createSessionMutation(
      (current) => applySessionEdits(current, [
        { op: 'mix-lane', laneId: 'lane-1', gainDb: -3, pan: -0.25, eq: { lowDb: -2 }, muted: false, solo: true, duckByLaneId: 'lane-2', duckAmount: 0.4 },
        { op: 'move-clip', laneId: 'lane-1', clipId: 'clip-1', startSec: 4 },
        { op: 'trim-clip', laneId: 'lane-1', clipId: 'clip-1', fadeInSec: 0.1, gainDb: -1.5 },
        { op: 'split-clip', laneId: 'lane-1', clipId: 'clip-1', atSec: 5.5, newClipId: 'clip-1b' },
        { op: 'duplicate-clip', laneId: 'lane-1', clipId: 'clip-1b', newClipId: 'clip-1c' },
        { op: 'move-clip', laneId: 'lane-1', clipId: 'clip-1c', startSec: 1, toLaneId: 'lane-2' },
        { op: 'delete-clip', laneId: 'lane-1', clipId: 'clip-1b' },
        { op: 'add-lane', lane: { id: 'lane-3', name: 'Keys', kind: 'synth', clips: [] }, index: 1 },
        { op: 'reorder-lanes', laneIds: ['lane-2', 'lane-3', 'lane-1'] },
        { op: 'update-group', groupId: 'grp-1', gainDb: -2, eq: { highDb: 1.5 } },
        { op: 'update-master', gainDb: -1, targetLufs: -14, eq: { midDb: 0.5 } },
      ]),
      { expectedRevision: 1, editClient: 'studio-agent', editOp: 'mix-lane (+10)' },
    ));

    expect(edited.revision).toBe(2);
    expect(edited.lastExternalEdit).toMatchObject({ client: 'studio-agent', op: 'mix-lane (+10)' });
    expect(edited.lanes.map((l) => l.id)).toEqual(['lane-2', 'lane-3', 'lane-1']);
    const vox = edited.lanes.find((l) => l.id === 'lane-1');
    expect(vox).toMatchObject({ gainDb: -3, pan: -0.25, solo: true, duckByLaneId: 'lane-2', duckAmount: 0.4, eq: { lowDb: -2, midDb: 0, highDb: 0 } });
    expect(vox.clips).toHaveLength(1);
    expect(vox.clips[0]).toMatchObject({ id: 'clip-1', startSec: 4, durationSec: 1.5, inSec: 0, outSec: 1.5, fadeInSec: 0.1, fadeOutSec: 0, gainDb: -1.5 });
    const bass = edited.lanes.find((l) => l.id === 'lane-2');
    expect(bass.clips.map((c) => [c.id, c.startSec, c.durationSec])).toEqual([['clip-1c', 1, 2.5]]);
    expect(edited.groups[0]).toMatchObject({ id: 'grp-1', gainDb: -2, eq: { lowDb: 0, midDb: 0, highDb: 1.5 } });
    expect(edited.master).toMatchObject({ gainDb: -1, targetLufs: -14, eq: { lowDb: 0, midDb: 0.5, highDb: 0 } });

    // Clearing duckByLaneId then removing the referenced lane succeeds atomically.
    const removed = applySessionPatch(edited, createSessionMutation(
      (current) => applySessionEdits(current, [
        { op: 'mix-lane', laneId: 'lane-1', duckByLaneId: null, duckAmount: 0 },
        { op: 'remove-lane', laneId: 'lane-2' },
      ]),
      { expectedRevision: 2 },
    ));
    expect(removed.lanes.map((l) => l.id)).toEqual(['lane-3', 'lane-1']);
  });

  it('rejects split points that round outside the source or timeline and accepts an interior cut', () => {
    const s = richSession();
    const sample = 1 / DAW_SAMPLE_RATE;
    const split = (atSec) => applySessionEdits(s, [{ op: 'split-clip', laneId: 'lane-1', clipId: 'clip-1', atSec, newClipId: 'clip-2' }]);
    s.lanes[0].clips = [clipFixture('clip-1', { playbackRate: 0.25, outSec: 1 })];
    expect(() => split(2 + sample)).toThrow(/source and timeline bounds/);
    expect(() => split(6 - sample)).toThrow(/source and timeline bounds/);
    const saved = dawSessionSchema.parse({ ...stripSessionMeta(s), ...split(4) });
    expect(saved.lanes[0].clips).toHaveLength(2);

    const startSec = DAW_MAX_SECONDS - 2 + 0.1 * sample;
    s.lanes[0].clips = [clipFixture('clip-1', { startSec, durationSec: DAW_MAX_SECONDS - startSec })];
    expect(() => split(startSec + 1 + 0.45 * sample)).toThrow(/source and timeline bounds/);
    expect(s.lanes[0].clips).toHaveLength(1);
  });

  it('refuses an otherwise valid split on a full lane', () => {
    const s = richSession();
    s.lanes[0].clips = Array.from({ length: DAW_MAX_CLIPS_PER_LANE }, (_, index) => clipFixture(`clip-${index + 1}`));
    expect(() => applySessionEdits(s, [{ op: 'split-clip', laneId: 'lane-1', clipId: 'clip-1', atSec: 4 }])).toThrow(/clip limit/);
    expect(s.lanes[0].clips).toHaveLength(DAW_MAX_CLIPS_PER_LANE);
  });

  it('rejects invalid splits, bad lane reorders, missing targets, and routing violations without mutating input', () => {
    const s = richSession();
    const snapshot = structuredClone(s);

    expect(() => applySessionEdits(s, [{ op: 'split-clip', laneId: 'lane-1', clipId: 'clip-1', atSec: 2 }])).toThrow(/strictly inside/);
    expect(() => applySessionEdits(s, [{ op: 'reorder-lanes', laneIds: ['lane-1'] }])).toThrow(/every existing lane/);
    expect(() => applySessionEdits(s, [{ op: 'delete-clip', laneId: 'lane-1', clipId: 'missing' }])).toThrowError(expect.objectContaining({ status: 404 }));
    expect(() => applySessionEdits(s, [{ op: 'update-group', groupId: 'missing', gainDb: -2 }])).toThrowError(expect.objectContaining({ status: 404 }));
    expect(() => applySessionPatch(s, (current) => applySessionEdits(current, [
      { op: 'mix-lane', laneId: 'lane-1', duckByLaneId: 'lane-2' },
      { op: 'mix-lane', laneId: 'lane-2', duckByLaneId: 'lane-1' },
    ]))).toThrowError(expect.objectContaining({ status: 400 }));
    expect(s).toEqual(snapshot);
  });
});
