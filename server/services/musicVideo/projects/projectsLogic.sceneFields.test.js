// Characterisation (#21614): one shot with every field set goes through a re-plan
// and a split, and the result is snapshotted. Rewriting how carryOver and the split
// seed pick fields must leave this snapshot unchanged.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildProjectRecord, replaceScenes, applySceneSplit, splitScene } from './projectsLogic.js';
import { SCENE_FIELD_RULES } from '../../../lib/musicVideo/sceneFieldRules.js';
import { musicVideoProjectCreateSchema } from '../../../lib/musicVideo/routeValidation/project.js';

const FIXED_NOW = new Date('2026-01-02T03:04:05.000Z');

// A stored shot with a value for every field the schemas and the runtime know.
export function fullShot(overrides = {}) {
  return {
    sceneId: 'mvs-prior', order: 0,
    label: 'Verse 1', sectionLabel: 'Verse', prompt: 'a wide shot', framePrompt: 'a frame',
    startSec: 0, endSec: 8, beatAligned: true, beatNeedsReview: true, pacingCut: true, loop: true,
    sectionIndex: 2, lyricText: 'line one', lyricAnchor: { cueId: 'lc-1', wordIndex: 0, wordCount: 2 },
    visualIntent: 'calm', voiceOverProposal: 'The light returns.',
    frameReferenceIds: ['ref-a'], clipReferenceIds: ['ref-b'], omittedCatalogSubjectIds: ['character-example'],
    researchReferences: [{ id: 'mvr-research-r1', imageId: 'upload-r1.png', subject: 'Example Breed', pageUrl: 'https://example.com/r1' }],
    setReference: { subjectId: 'set-example', greyboxShotId: 'wide' },
    characterVariant: { ingredientId: 'cat-chr-x', age: 7 },
    camera: { move: 'slow-dolly-in' },
    visualLayer: 'still', stillMove: 'push', frameFit: 'fill', speedFps: 12, offsetFrames: 6,
    clipLengthSec: 10, clipModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
    reverse: true, mirror: true, screenTravel: 'right', holdLastFrame: true, filmLook: { preset: 'vhs' }, templateEffects: { grain: 0 },
    transitionIn: 'vhs-glitch', transitionOut: 'vhs-glitch',
    transitionInPlacement: { y: -25 }, transitionOutPlacement: { x: 30 },
    wipeIn: { style: 'iris', lengthSec: 0.5, color: '#ff00aa' }, wipeOut: { style: 'push-left' },
    glitches: [{ atSec: 0.5, style: 'vhs-glitch' }], cutEffect: { style: 'dissolve' },
    imageEffect: 'end-fade', imageEffectSec: 2,
    imageTreatments: [{ imageId: 'photo-example.png', type: 'quartz', date: '1985-07-14', format: 'ymd', position: 'bottom-right', color: '#ff8528', size: 0.045, opacity: 0.88, intensity: 0.6 }],
    photoSequence: { enabled: true, imageIds: ['photo-example.png'], intervalFrames: 6, rate: 'frames' },
    cardText: 'Card', codeOverlay: true, codeClip: true, cardColor: '#112233',
    code: { files: ['scenes/example/shot.py'], run: 'python shot.py', note: null },
    textZone: 'upper-left', lyricRole: 'hook', lyricSize: 'large',
    preMusic: { durationSec: 3.5, clipVolume: 0.8, layers: [{ effect: 'play-button', atSec: 3, durationSec: null, volume: 1 }] },
    clipSound: { volume: 1.2, musicLevel: 0.4 },
    shotMode: 'performance', performanceSpeaker: 'Singer', performanceStyle: 'music', coverage: 'sequence',
    sourceTake: { sceneId: 'mvs-source', offsetSec: 1.5 },
    panelId: 'panel-example-1', panelRev: 'abc123', panelArt: 'panel-art.png',
    referenceImageId: 'ref-img.png', videoHistoryId: 'vh-1', endImageId: 'end-img.png',
    endFramePrompt: 'an end frame', endFrameOff: true,
    lastFailure: { lane: 'video', error: 'boom', at: '2026-01-01T00:00:00.000Z' },
    cameoId: 'cameo-example', cameoVariantId: 'variant-example', cameoLabel: 'Spoodle',
    shotSheet: { characters: [], location: 'rink', objectIds: [] },
    finalApproval: { takeId: 'take-1', revision: 'abc' }, shotSheetFields: { location: 'rink' },
    direction: { note: 'keep' },
    takes: [{ id: 'take-1', slot: 'video', historyId: 'vh-1', createdAt: '2026-01-01T00:00:00.000Z' }],
    ...overrides,
  };
}

// Pieces carry fresh uuids; replace them with stable names before comparing.
function stable(value) {
  const seen = new Map();
  return JSON.parse(JSON.stringify(value).replace(/mv[st]-[0-9a-f-]{36}/g, (id) => {
    if (!seen.has(id)) seen.set(id, `id-${seen.size + 1}`);
    return seen.get(id);
  }));
}

function projectWith(scenes) {
  const input = musicVideoProjectCreateSchema.parse({ name: 'Characterisation' });
  return { ...buildProjectRecord(input, { id: 'mv-char', now: 'n' }), scenes };
}

describe('shot field survival (#21614 characterisation)', () => {
  it('sets every field the table names', () => {
    expect(Object.keys(SCENE_FIELD_RULES).filter((key) => !(key in fullShot()))).toEqual([]);
  });

  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(FIXED_NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it('re-plan of a fully set still shot', () => {
    const project = projectWith([fullShot({ preMusic: undefined })]);
    const { scenes } = replaceScenes(project, [{ startSec: 0, endSec: 8, prompt: 'planner prompt', label: 'Planned', frameReferenceIds: ['plan-ref'], clipReferenceIds: ['plan-clip'], researchReferences: [], clipSound: { volume: 0.5 }, shotMode: 'cutaway' }]);
    expect(scenes[0].sceneId).toBe('mvs-prior');
    expect(stable(scenes)).toMatchSnapshot();
  });

  it('re-plan of a fully set footage shot', () => {
    const project = projectWith([fullShot({ preMusic: undefined, visualLayer: 'footage' })]);
    const { scenes } = replaceScenes(project, [{ startSec: 0, endSec: 8, prompt: 'planner prompt' }]);
    expect(scenes[0].sceneId).toBe('mvs-prior');
    expect(stable(scenes)).toMatchSnapshot();
  });

  it('re-plan of a still with a photo sequence but no image effect', () => {
    const project = projectWith([fullShot({ preMusic: undefined, imageEffect: undefined, imageEffectSec: undefined })]);
    const { scenes } = replaceScenes(project, [{ startSec: 0, endSec: 8, prompt: 'planner prompt' }]);
    expect(scenes[0].sceneId).toBe('mvs-prior');
    expect(stable(scenes)).toMatchSnapshot();
  });

  it('re-plan of a cold-open shot', () => {
    const project = projectWith([fullShot({ startSec: null, endSec: null })]);
    const { scenes } = replaceScenes(project, [{ prompt: 'planner', preMusic: { durationSec: 4 }, panelId: 'panel-example-1' }]);
    expect(scenes[0].sceneId).toBe('mvs-prior');
    expect(stable(scenes)).toMatchSnapshot();
  });

  it('splits an opening by its actual length even if the old song slot still spans eight seconds', () => {
    const project = projectWith([fullShot()]);
    expect(() => splitScene(project, 'mvs-prior', { atSec: 4 })).toThrow(/inside the shot/);
    const [first, last] = splitScene(project, 'mvs-prior', { atSec: 2 }).scenes;
    expect(first).toMatchObject({ sceneId: 'mvs-prior', startSec: 0, endSec: 8,
      preMusic: { durationSec: 2, clipVolume: 0.8, layers: [] } });
    expect(last).toMatchObject({ startSec: null, endSec: null, videoHistoryId: 'vh-1', referenceImageId: 'ref-img.png',
      preMusic: { durationSec: 1.5, clipVolume: 0.8, layers: [{ effect: 'play-button', atSec: 1 }] } });
    expect(project.scenes[0].preMusic.durationSec).toBe(3.5);
  });

  // These two fixtures exercise the song split policy with all applicable fields.
  it('split of a fully set still shot', () => {
    const project = projectWith([fullShot({ preMusic: undefined })]);
    const pieces = [{ startSec: 0, endSec: 4 }, { startSec: 4, endSec: 8 }];
    expect(stable(applySceneSplit(project, 'mvs-prior', pieces).project.scenes)).toMatchSnapshot();
  });

  it('split of a fully set footage shot', () => {
    const project = projectWith([fullShot({ preMusic: undefined, visualLayer: 'footage', shotMode: 'cutaway' })]);
    const pieces = [{ startSec: 0, endSec: 4 }, { startSec: 4, endSec: 8 }];
    expect(stable(applySceneSplit(project, 'mvs-prior', pieces, { needsBeat: true }).project.scenes)).toMatchSnapshot();
  });
});
