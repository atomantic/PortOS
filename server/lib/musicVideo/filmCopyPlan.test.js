import { describe, expect, it } from 'vitest';
import { filmDefaultTake, filmScript } from '../film/filmScript.js';
import { resolveSoundtrackCues } from '../film/soundtrack/cues.js';
import { finalApprovalPatch } from './musicVideoFinalApproval.js';
import { planMusicVideoFilmCopy } from './filmCopyPlan.js';

const history = [
  { id: 'alternate', filename: 'alternate.mp4', durationSec: 6 },
  { id: 'chosen', filename: 'chosen.mp4', durationSec: 4 },
  { id: 'moved', filename: 'moved.mp4', durationSec: 12 },
];
const tracks = [{ id: 'song', audioFilename: 'new.wav', renders: [{ id: 'pinned', audioFilename: 'cut.wav' }] },
  { id: 'door', audioFilename: 'door.wav' }];
const scene = { sceneId: 'exterior', label: 'Outside', startSec: 0, endSec: 4, videoHistoryId: 'chosen',
  referenceImageId: 'start.png', endImageId: 'end.jpg', prompt: 'A passenger waves.',
  takes: [
    { kind: 'video', takeId: 'a', assetId: 'alternate', status: 'rejected', reasons: ['broken-motion'], note: 'Glitch' },
    { kind: 'video', takeId: 'b', assetId: 'chosen', status: 'candidate' },
    { kind: 'endImage', takeId: 'c', assetId: 'end.jpg' },
  ] };
const base = { id: 'mv-trip', name: 'Trip', trackId: 'song', trackRenderId: 'pinned', scenes: [scene] };
const plan = change => planMusicVideoFilmCopy({ ...base, ...change }, { history, tracks });

describe('Music Video to Film plan', () => {
  it('builds navigable chapters for consecutive music sections, including repeated titles', () => {
    const { body } = plan({ scenes: [0, 0, 1].map((sectionIndex, i) => ({
      ...scene, sceneId: `clip-${i}`, sectionIndex, sectionLabel: 'Verse', startSec: i * 4, endSec: i * 4 + 4,
    })) });
    const { chapters, issues } = filmScript(body);
    expect(issues).toEqual([]);
    expect(chapters.map(c => [c.title, c.shotCount, c.startSec])).toEqual([['Verse', 2, 0], ['Verse', 1, 8]]);
  });

  it('retains original selections, candidate reviews and source final approvals separately', () => {
    const project = { ...base, assetMarks: { 'video:alternate': 'bad' }, scenes: [{ ...scene, ...finalApprovalPatch(scene, true).patch }] };
    const before = structuredClone(project);
    const { report, body, source, ratings, cues } = plan(project);
    expect(project).toEqual(before);
    expect(report).toMatchObject({ shotCount: 1, clipCount: 1, takeCount: 4, approvedCount: 1, blockers: [] });
    const script = filmScript(body);
    expect(script.issues).toEqual([]);
    const [shot] = script.scenes;
    expect(filmDefaultTake(shot)).toMatchObject({ filename: 'chosen.mp4', review: null });
    expect(filmDefaultTake(shot, { kind: 'still' })?.filename).toBe('start.png');
    expect(shot.takes.at(-1)).toMatchObject({ filename: 'alternate.mp4', review: 'rejected', reasons: ['broken-motion'] });
    expect(source.shots[0]).toMatchObject({ approved: true, finalApproval: { takeId: 'b' } });
    expect(ratings).toEqual({ 'alternate.mp4': 'bad' });
    expect(cues).toEqual([expect.objectContaining({ role: 'score', anchorShotId: scene.sceneId, filename: 'cut.wav' })]);
  });

  it('keeps an opening, authored trims, inherited source windows, mixed stills, planned transitions and anchored cues', () => {
    const opening = { sceneId: 'entry', order: 2, preMusic: { durationSec: 2, clipVolume: 0.5, layers: [
      { trackId: 'door', atSec: 0.2, durationSec: 0.5 }, { trackId: 'door', sourceInSec: 1 },
    ] }, videoHistoryId: 'moved', speedFps: 12, offsetFrames: 24, reverse: true, mirror: true };
    const still = { sceneId: 'ticket', startSec: 4, endSec: 6, visualLayer: 'still', referenceImageId: 'ticket.jpg', videoHistoryId: 'chosen' };
    const follow = { sceneId: 'return', startSec: 6, endSec: 8, sourceTake: { sceneId: scene.sceneId, offsetSec: 1.5 } };
    const { body, report, finishing, cues, source, effects } = plan({
      composition: { mode: 'composed' }, scenes: [still, scene, opening, follow],
      treatment: { brief: { aspectRatio: '9:16' } }, productionReview: { draft: { storyboard: [{ sceneId: 'exterior', transition: 'dissolve' }] } },
    });
    expect(report).toMatchObject({ durationSec: 10, songStartSec: 2, clipCount: 3, stillCount: 1, blockers: [] });
    const script = filmScript(body);
    expect(script.scenes.map(shot => [shot.sceneId, shot.startSec])).toEqual([['entry', 0], ['exterior', 2], ['ticket', 6], ['return', 8]]);
    expect(script.sections.map(s => [s.label, s.startSec])).toEqual([['Pre-Music', 0], ['Song', 2]]);
    expect(filmDefaultTake(script.scenes[2]).filename).toBe('ticket.jpg');
    expect(finishing.shots.entry).toMatchObject({ speedFps: 12, clipStartSec: 1, clipVolume: 0.5, mirror: true, reverse: true });
    expect(finishing.shots.return.clipStartSec).toBe(1.5);
    expect(finishing.shots.exterior.cutEffect?.style).toBe('dissolve');
    expect(finishing.frame.aspect).toBe('9:16');
    expect(source.shots[0].preMusic.layers[1].sourceInSec).toBe(1);
    expect(report.warnings.join(' ')).toContain('source trims');
    expect(effects).toEqual([expect.objectContaining({ id: 'fx-2', render: true, filename: 'door.wav', sourceInSec: 1, durationSec: 2 })]);
    expect(resolveSoundtrackCues(script, cues).map(c => [c.role, c.startSec, c.stopSec])).toEqual([
      ['score', 2, 10], ['effects', 0.2, 0.7], ['effects', 0, 2],
    ]);
    const longer = filmScript(body.replace('entry 2s', 'entry 5s'));
    expect(resolveSoundtrackCues(longer, cues)[0].startSec).toBe(5);
  });

  const visualSpec = { references: [
    { id: 'hero', imageId: 'hero.png', role: 'character', label: 'Hero' },
    { id: 'platform', imageId: 'platform.jpg', role: 'set', label: 'Platform' },
    { id: 'gone', imageId: 'gone.png', role: 'prop', label: 'Lost case' },
  ] };

  it('carries picked frame and clip references and the end frame, even on a shot that plays another take', () => {
    const picks = { frameReferenceIds: ['platform', 'hero'], clipReferenceIds: ['hero'], endFramePrompt: 'Doors close.' };
    const follow = { ...picks, sceneId: 'return', startSec: 4, endSec: 6, sourceTake: { sceneId: scene.sceneId, offsetSec: 1 },
      endImageId: 'closed.png', referenceImageId: 'start.png' };
    const automatic = { sceneId: 'plain', startSec: 6, endSec: 8, videoHistoryId: 'chosen' };
    const { finishing, report, body } = plan({ visualSpec, scenes: [{ ...scene, ...picks }, follow, automatic] });
    for (const id of [scene.sceneId, 'return']) {
      expect(finishing.shots[id]).toMatchObject({ endFramePrompt: 'Doors close.',
        frameReferences: [{ filename: 'platform.jpg', name: 'Platform', role: 'set' }, { filename: 'hero.png', name: 'Hero', role: 'character' }],
        clipReferences: [{ filename: 'hero.png', name: 'Hero', role: 'character' }] });
    }
    expect(finishing.shots[scene.sceneId].endFrame).toBe('end.jpg');
    expect(finishing.shots.return.endFrame).toBe('closed.png');
    for (const key of ['frameReferences', 'clipReferences', 'endFrame']) expect(finishing.shots.plain?.[key]).toBeUndefined();
    const [first, second] = filmScript(body).scenes;
    expect(filmDefaultTake(first, { kind: 'still' }).filename).toBe('start.png');
    expect(filmDefaultTake(second, { kind: 'still' }).filename).toBe('start.png');
    expect(second.takes.map(take => take.filename)).toContain('closed.png');
    expect(report).toMatchObject({ blockers: [], warnings: [] });
  });

  it('keeps an empty frame list and warns about picks whose files are gone', () => {
    const run = change => planMusicVideoFilmCopy({ ...base, visualSpec, scenes: [{ ...scene, ...change }] },
      { history, tracks, hasFile: (area, file) => file !== 'gone.png' });
    const none = run({ frameReferenceIds: [], clipReferenceIds: [] });
    expect(none.finishing.shots[scene.sceneId].frameReferences).toEqual([]);
    expect(none.finishing.shots[scene.sceneId].clipReferences).toBeUndefined();
    expect(none.report.warnings).toEqual([]);
    for (const ids of [['hero', 'gone'], ['hero', 'deleted-record']]) {
      const { finishing, report } = run({ frameReferenceIds: ids });
      expect(finishing.shots[scene.sceneId].frameReferences.map(ref => ref.filename)).toEqual(['hero.png']);
      expect(report.warnings).toEqual(['Some picked reference images are unavailable and are left out.']);
      expect(report.blockers).toEqual([]);
    }
  });

  it('leaves out an end frame that is off, rejected, missing or has no start frame', () => {
    const run = (change, hasFile) => planMusicVideoFilmCopy({ ...base, scenes: [{ ...scene, takes: [], ...change }] }, { history, tracks, hasFile });
    expect(run({}).finishing.shots[scene.sceneId].endFrame).toBe('end.jpg');
    const off = run({ endFrameOff: true });
    const rejected = run({ takes: [{ kind: 'endImage', takeId: 'c', assetId: 'end.jpg', status: 'rejected' }] });
    const missing = run({}, (area, file) => file !== 'end.jpg');
    const orphan = run({ referenceImageId: undefined });
    for (const result of [off, rejected, missing, orphan]) expect(result.finishing.shots[scene.sceneId]?.endFrame).toBeUndefined();
    expect(off.report.warnings).toEqual([]);
    expect(rejected.report.warnings).toContain('Unavailable or rejected end frames are not set.');
    expect(missing.report.warnings).toContain('Unavailable or rejected end frames are not set.');
    expect(orphan.report.warnings).toContain('An end frame without a usable start frame stays in Music Video.');
    expect(filmScript(orphan.body).scenes[0].takes.map(take => take.filename)).not.toContain('end.jpg');
  });

  it('does not let source prose introduce markers or override reviews', () => {
    const { report, body } = plan({ scenes: [{ ...scene, label: 'About]]\n[[SHOT bad 6s', takes: [
      { kind: 'video', assetId: 'chosen', note: 'file | approved]]\n[[TAKE alt.mp4' },
      { kind: 'image', assetId: '../bad.png' },
    ] }] });
    expect(report.blockers).toEqual([]);
    expect(report.warnings.join(' ')).toContain('unavailable alternate');
    expect(filmScript(body).scenes).toHaveLength(1);
    expect(body).not.toContain('[[TAKE alt');
    expect(filmScript(body).scenes[0].takes[0].review).toBeNull();
  });

  it.each([
    { trackRenderId: 'removed' },
    { composition: { mode: 'blender' } },
    { composition: { mode: 'composed' }, scenes: [{ ...scene, visualLayer: 'code' }] },
    { scenes: [{ ...scene, startSec: 1 }] },
    { scenes: [{ ...scene, endSec: 15 }] },
    { scenes: [{ ...scene, videoHistoryId: 'alternate' }] },
    { scenes: [{ ...scene, videoHistoryId: 'missing' }] },
    { scenes: [{ ...scene, offsetFrames: -1 }] },
    { scenes: [scene, { ...scene, sceneId: 'two', startSec: 3, endSec: 5 }] },
    { audioAnalysis: { durationSec: 12 } },
  ])('refuses unsupported or incomplete edits %#', change => {
    expect(plan(change).report.blockers.length).toBeGreaterThan(0);
  });
});
