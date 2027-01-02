import { describe, expect, it } from 'vitest';
import { filmDefaultTake, filmScript } from '../film/filmScript.js';
import { resolveSoundtrackCues } from '../film/soundtrack/cues.js';
import { finalApprovalPatch } from './musicVideoFinalApproval.js';
import { planMusicVideoFilmCopy } from './filmCopyPlan.js';
import { SCENE_FIELD_RULES } from './sceneFieldRules.js';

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

describe('shot and video settings in a Film copy', () => {
  const stamp = imageId => ({ imageId, type: 'quartz', date: '1985-06-01' });
  const still = { ...scene, visualLayer: 'still', videoHistoryId: undefined, endImageId: undefined, takes: [] };
  const composed = change => plan({ composition: { mode: 'composed' }, ...change });
  const ownSound = { volume: 1.4, musicLevel: 0.2 };

  it('selects a stamped copy of a stamped still and keeps the plain still as a take', () => {
    const { body, stills, source, finishing, report } = composed({ scenes: [{ ...still, endImageId: 'end.jpg',
      imageTreatments: [stamp('start.png'), stamp('end.jpg')] }] });
    const [shot] = filmScript(body).scenes;
    expect(stills.map(({ imageId, aspect, treatment }) => [imageId, aspect, treatment.date]))
      .toEqual([['start.png', '16:9', '1985-06-01'], ['end.jpg', '16:9', '1985-06-01']]);
    expect(shot.takes.map(take => take.filename)).toEqual([stills[0].id, 'start.png', stills[1].id, 'end.jpg']);
    expect(filmDefaultTake(shot).filename).toBe(stills[0].id);
    expect(finishing.shots[still.sceneId].endFrame).toBe(stills[1].id);
    expect(source.shots[0].selection).toBe('start.png');
    expect(report).toMatchObject({ blockers: [], takeCount: 4 });
  });

  it("plays a song shot's own sound at its volume, but not a still's or a silent shot's", () => {
    const loud = plan({ scenes: [{ ...scene, clipSound: ownSound }] });
    expect(loud.finishing.shots[scene.sceneId].clipVolume).toBe(1.4);
    expect(loud.report.warnings).toContain("A shot's own sound keeps its volume. Set the song's dip and the sound fades again in Film.");
    for (const quiet of [plan({}), composed({ scenes: [{ ...still, clipSound: ownSound }] })]) {
      expect(quiet.finishing.shots[scene.sceneId]?.clipVolume).toBeUndefined();
      expect(quiet.report.warnings).toEqual([]);
    }
    for (const change of [{ reverse: true }, { speedFps: 12 }]) {
      const silent = plan({ scenes: [{ ...scene, videoHistoryId: 'moved', clipSound: ownSound, ...change }] });
      expect(silent.finishing.shots[scene.sceneId].clipVolume).toBeUndefined();
      expect(silent.report.warnings.join(' ')).not.toContain('keeps its volume');
    }
  });

  it.each([
    ['another shape, by default', { width: 768, height: 512 }, {}, true],
    ['another shape, set to fill', { width: 768, height: 512 }, { frameFit: 'fill' }, true],
    ['an unrecorded size', {}, {}, true],
    ['the project shape', { width: 1280, height: 720 }, {}, false],
    ['black bars', { width: 768, height: 512 }, { frameFit: 'black' }, false],
    ['a still fit', { width: 768, height: 512 }, { frameFit: 'still' }, false],
  ])('crops a clip as Music Video zooms it: %s', (_name, size, change, cropped) => {
    const { finishing } = planMusicVideoFilmCopy({ ...base, scenes: [{ ...scene, ...change }] },
      { history: history.map(entry => ({ ...entry, ...size })), tracks });
    expect(finishing.shots[scene.sceneId]?.framing).toEqual(cropped ? { fit: 'crop', x: 50, y: 50 } : undefined);
  });

  it.each([
    ['another shape', { width: 768, height: 512 }, {}, true],
    ['another shape, whatever the clip frame fit says', { width: 768, height: 512 }, { frameFit: 'black' }, true],
    ['an unrecorded size', null, {}, true],
    ['the project shape', { width: 1280, height: 720 }, {}, false],
    ['a stamped copy, rendered at the project shape', { width: 768, height: 512 }, { imageTreatments: [stamp('start.png')] }, false],
  ])('crops a still as Music Video zooms it: %s', (_name, size, change, cropped) => {
    const { finishing } = planMusicVideoFilmCopy({ ...base, composition: { mode: 'composed' }, scenes: [{ ...still, ...change }] },
      { history, tracks, imageSize: () => size });
    expect(finishing.shots[still.sceneId]?.framing).toEqual(cropped ? { fit: 'crop', x: 50, y: 50 } : undefined);
  });

  it('uses the first photo of a sequence and says so', () => {
    const photoSequence = { imageIds: ['one.png', 'two.png', 'three.png'], intervalFrames: 6 };
    const { body, report } = composed({ scenes: [{ ...still, photoSequence }] });
    expect(filmDefaultTake(filmScript(body).scenes[0]).filename).toBe('one.png');
    expect(report.warnings).toEqual(['Photo sequences become their first photo. Build a frame loop in Film.']);
    const off = composed({ scenes: [{ ...still, photoSequence: { ...photoSequence, enabled: false } }] });
    expect(filmDefaultTake(filmScript(off.body).scenes[0]).filename).toBe('start.png');
    expect(off.report.warnings).toEqual([]);
  });

  const correction = { enabled: true, strength: 1, correction: { black: 0.05 } };
  const matched = { ...scene, takes: [{ kind: 'video', takeId: 'b', assetId: 'chosen', colorMatch: correction }] };

  it.each([
    ['VHS frame fit', { scenes: [{ ...scene, frameFit: 'vhs' }] }, { scenes: [{ ...scene, frameFit: 'fill' }] }, 'Frame fit'],
    ['still frame fit', { scenes: [{ ...scene, frameFit: 'still' }] }, { scenes: [{ ...scene, frameFit: 'black' }] }, 'Frame fit'],
    ['grade', { composition: { mode: 'composed', grade: { preset: 'monochrome' } } },
      { composition: { mode: 'composed', grade: { preset: 'neutral' } } }, 'video grade'],
    ['grade outside a composed cut', { composition: { mode: 'composed', grade: { preset: 'monochrome' } } },
      { composition: { mode: 'concat', grade: { preset: 'monochrome' } } }, 'video grade'],
    ['color match', { composition: { mode: 'composed' }, scenes: [matched] },
      { composition: { mode: 'composed' }, scenes: [scene] }, 'color matching'],
    ['color match outside a composed cut', { composition: { mode: 'composed' }, scenes: [matched] }, { scenes: [matched] }, 'color matching'],
    ['camera move on a still', { composition: { mode: 'composed' }, scenes: [{ ...still, camera: { move: 'slow-dolly-in' } }] },
      { composition: { mode: 'composed' }, scenes: [{ ...still, stillMove: 'hold' }] }, 'Animated stills'],
  ])('warns about %s only when used', (_name, used, unused, text) => {
    expect(plan(used).report.warnings.join(' ')).toContain(text);
    expect(plan(unused).report.warnings.join(' ')).not.toContain(text);
  });

  it('copies both cut placements and each in-shot placement to Film', () => {
    const effects = {
      transitionIn: 'shutter', transitionInPlacement: { x: -25, width: 50 },
      transitionOut: 'vhs-glitch', transitionOutPlacement: { y: 30 },
      glitches: [{ style: 'camera-flash', atSec: 0.5, placement: { y: -25, height: 50 } }],
    };
    expect(plan({ scenes: [{ ...scene, ...effects }] }).finishing.shots.exterior).toMatchObject(effects);
  });

  it('accounts for every shot field, so a new one cannot be dropped in silence', () => {
    const carried = ['sceneId', 'takes', 'label', 'sectionLabel', 'sectionIndex', 'prompt', 'framePrompt', 'startSec', 'endSec',
      'sourceTake', 'frameReferenceIds', 'clipReferenceIds', 'omittedCatalogSubjectIds', 'visualLayer', 'offsetFrames', 'speedFps',
      'reverse', 'mirror', 'holdLastFrame', 'filmLook', 'transitionIn', 'transitionOut', 'transitionInPlacement', 'transitionOutPlacement', 'wipeIn', 'wipeOut', 'glitches', 'cutEffect',
      'screenTravel', 'imageTreatments', 'preMusic', 'clipSound', 'finalApproval', 'referenceImageId', 'videoHistoryId', 'endImageId',
      'endFramePrompt', 'endFrameOff', 'frameFit'];
    const warned = ['camera', 'stillMove', 'imageEffect', 'imageEffectSec', 'photoSequence',
      'shotSheet', 'textZone', 'lyricRole', 'lyricSize', 'lyricText'];
    // Planning, generation and review records, card fields (a card shot blocks the copy), and template
    // effects, which only a document render draws and a document video cannot be copied.
    const notRelevant = ['order', 'direction', 'beatAligned', 'beatNeedsReview', 'pacingCut', 'loop', 'lyricAnchor',
      'voiceOverProposal', 'visualIntent', 'shotMode', 'coverage', 'performanceSpeaker', 'performanceStyle', 'panelId', 'panelRev',
      'panelArt', 'researchReferences', 'setReference', 'characterVariant', 'clipLengthSec', 'clipModelId', 'cardText', 'cardColor',
      'codeOverlay', 'codeClip', 'code', 'templateEffects', 'lastFailure', 'cameoId', 'cameoVariantId', 'cameoLabel', 'shotSheetFields'];
    expect([...carried, ...warned, ...notRelevant].sort()).toEqual(Object.keys(SCENE_FIELD_RULES).sort());
  });
});
