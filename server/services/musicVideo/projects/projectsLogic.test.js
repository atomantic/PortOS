import { describe, it, expect } from 'vitest';
import { buildProjectRecord, cloneProjectRecord, applyProjectPatch, setAudioAnalysis, setMidiTranscription, addScene, addScenes, applySceneUpdate, removeScene, reorderScenes, afterLoad, beforeSave, mergeNextScene, mergePreviousScene, splitScene, replaceScenes, mirrorStatus, mergeProjectRecord } from './projectsLogic.js';
import { captureMusicVideoEvidence, musicVideoRenderDependencyState } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { sanitizeProjectForSync } from '../../../lib/projectStoreKit.js';

import { cutsFromPreviousSong } from '../../../lib/musicVideo/musicVideoLayers.js';
import { beatSnapClips } from '../render/renderPlan.js';
import { productionReviewBasis } from '../productionReview.js';
import { treatmentBasis } from '../treatment.js';
import { canonicalSnapshotChecksum } from '../../../lib/snapshotChecksum.js';
import { musicVideoPrevizSchema, musicVideoSceneCreateSchema } from '../../../lib/musicVideo/musicVideoValidation.js';
import { musicVideoProjectCreateSchema, musicVideoProjectUpdateSchema } from '../../../lib/musicVideo/routeValidation/project.js';
import { DEFAULT_NEW_PROJECT_TEMPLATE_EFFECTS } from '../../../lib/musicVideo/musicVideoTemplateEffects.js';

const baseProject = () => buildProjectRecord({ name: 'Test MV' }, { id: 'mv-1', now: '2026-01-01T00:00:00.000Z' });

// Uniquely catches an unvalidated medium reaching the record, or a new project gaining the key (#14244).
describe('productionMedium', () => {
  it('is validated, stored on patch, cleared by null, and absent from a new project', () => {
    expect(baseProject()).not.toHaveProperty('productionMedium');
    expect(musicVideoProjectUpdateSchema.safeParse({ productionMedium: 'claymation' }).success).toBe(false);
    expect(musicVideoProjectCreateSchema.safeParse({ name: 'A', productionMedium: 'stepped' }).success).toBe(true);
    const stepped = applyProjectPatch(baseProject(), { productionMedium: 'stepped' });
    expect(stepped.productionMedium).toBe('stepped');
    expect(applyProjectPatch(stepped, { productionMedium: null }).productionMedium).toBeNull();
    expect(buildProjectRecord({ name: 'B', productionMedium: 'beat-graphic' }, { id: 'mv-2', now: 'n' }).productionMedium).toBe('beat-graphic');
  });
});

describe('buildProjectRecord', () => {
  // Uniquely catches a footage project created in document mode with no document, which no render can use.
  it('composes a footage project and leaves a code-first one to its document', () => {
    const footage = buildProjectRecord({ name: 'A', mediaMode: 'code-images-video', productionPolicy: { strategy: 'legacy' } }, { id: 'mv-f', now: 'n' });
    expect(footage.composition).toMatchObject({ mode: 'composed' });
    expect(footage.composition.document ?? null).toBeNull();
    expect(buildProjectRecord({ name: 'B', mediaMode: 'code-images-video' }, { id: 'mv-c', now: 'n' }).composition).toMatchObject({ mode: 'document' });
  });

  it('builds a draft director project with sensible defaults', () => {
    const p = buildProjectRecord({ name: 'Neon Nights', trackId: 'track-9' }, { id: 'mv-x', now: '2026-01-01T00:00:00.000Z' });
    expect(p).toMatchObject({
      id: 'mv-x', name: 'Neon Nights', status: 'draft', mode: 'director',
      version: 1, parentProjectId: null, rootProjectId: null,
      trackId: 'track-9', uploadedAudioFilename: null, concept: null,
      videoSettings: { backend: 'local', modelId: null, grokDuration: 10 },
      audioAnalysis: null, midiTranscription: null, scenes: [], renderHistoryId: null,
      titleCard: { enabled: true, title: 'Neon Nights', style: 'mtv', quoteTitle: false, outro: true, outroStartSec: null },
      deleted: false, deletedAt: null,
    });
    expect(p.createdAt).toBe(p.updatedAt);
  });

  it('keeps explicit title card choices and opt-outs at creation', () => {
    const options = { id: 'mv-2', now: '2026-01-01T00:00:00.000Z' };
    expect(buildProjectRecord({ name: 'A', titleCard: null }, options).titleCard).toBeNull();
    expect(buildProjectRecord({ name: 'B', titleCard: { enabled: false, style: 'outline', quoteTitle: true, outro: false } }, options).titleCard)
      .toMatchObject({ enabled: false, style: 'outline', quoteTitle: true, outro: false });
  });

  it('honors an explicit autonomous mode and concept', () => {
    const p = buildProjectRecord({ name: 'A', mode: 'autonomous', concept: { prompt: 'noir' } }, { id: 'mv-2', now: 'n' });
    expect(p.mode).toBe('autonomous');
    expect(p.concept).toEqual({ prompt: 'noir' });
  });

  it('persists the image render pin only when set (#3231 Phase 4)', () => {
    const pinned = buildProjectRecord(
      { name: 'A', imageMode: 'codex', imageModelId: 'example-model' },
      { id: 'mv-3', now: 'n' },
    );
    expect(pinned.imageMode).toBe('codex');
    expect(pinned.imageModelId).toBe('example-model');
    // No pin → the keys are absent entirely, keeping the on-disk shape
    // byte-stable for existing records.
    const unpinned = buildProjectRecord({ name: 'B' }, { id: 'mv-4', now: 'n' });
    expect('imageMode' in unpinned).toBe(false);
    expect('imageModelId' in unpinned).toBe(false);
    // The 'auto' sentinel and blanks collapse to no pin.
    const auto = buildProjectRecord({ name: 'C', imageMode: 'auto', imageModelId: '' }, { id: 'mv-5', now: 'n' });
    expect('imageMode' in auto).toBe(false);
    expect('imageModelId' in auto).toBe(false);
  });

  it('a patch sets and clears the image render pin (#3231 Phase 4)', () => {
    const p = baseProject();
    const pinned = applyProjectPatch(p, { imageMode: 'agy', imageModelId: 'example-model' });
    expect(pinned.imageMode).toBe('agy');
    expect(pinned.imageModelId).toBe('example-model');
    // Key-present-with-null is the intentional clear (absent-vs-empty rule).
    const cleared = applyProjectPatch(pinned, { imageMode: null, imageModelId: null });
    expect(cleared.imageMode).toBeNull();
    expect(cleared.imageModelId).toBeNull();
  });
});

describe('cloneProjectRecord', () => {
  it('creates an editable next version with fresh scene ids and reusable media', () => {
    const source = {
      ...baseProject(),
      status: 'complete',
      renderHistoryId: 'final-1',
      composition: { mode: 'composed', grade: { preset: 'neutral', sections: [{ sceneId: 'scene-old', preset: 'teal-night' }] } },
      audioAnalysis: {
        bpm: 120, beats: [0], downbeats: [0],
        sections: [{ label: 'S', startSec: 0, endSec: 5 }],
        durationSec: 5,
      },
      scenes: [{
        sceneId: 'scene-old',
        order: 0,
        prompt: 'Tracking shot',
        referenceImageId: 'frame.png',
        videoHistoryId: 'clip-1',
      }],
    };

    const clone = cloneProjectRecord(source, {
      id: 'mv-2',
      now: '2026-01-02T00:00:00.000Z',
    });

    expect(clone).toMatchObject({
      id: 'mv-2',
      name: 'Test MV v2',
      version: 2,
      parentProjectId: 'mv-1',
      rootProjectId: 'mv-1',
      status: 'ready',
      renderHistoryId: null,
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(clone.scenes[0]).toMatchObject({
      order: 0,
      referenceImageId: 'frame.png',
      videoHistoryId: 'clip-1',
    });
    expect(clone.scenes[0].sceneId).not.toBe('scene-old');
    expect(clone.composition.grade.sections).toEqual([{ sceneId: clone.scenes[0].sceneId, preset: 'teal-night' }]);
    expect(source.composition.grade.sections[0].sceneId).toBe('scene-old');
    expect(source.scenes[0].sceneId).toBe('scene-old');
    // A pre-#8965 scene's selections become takes on the clone, so the new
    // version's candidate list is never missing what it already shows.
    expect(clone.scenes[0].takes.map((t) => [t.kind, t.assetId, t.source])).toEqual([
      ['image', 'frame.png', 'legacy'],
      ['video', 'clip-1', 'legacy'],
    ]);
  });

  it('starts a clone with no auto-review runs, and adds no field when the source has none', () => {
    const withRuns = cloneProjectRecord({
      ...baseProject(),
      autoReviews: [{ id: 'ar-1', status: 'running', attempts: [{ revisionId: 'rev-1' }] }, { id: 'ar-2', status: 'complete' }],
    }, { id: 'mv-2', now: '2026-01-02T00:00:00.000Z' });
    expect(withRuns.autoReviews).toEqual([]);
    const without = cloneProjectRecord(baseProject(), { id: 'mv-3', now: '2026-01-02T00:00:00.000Z' });
    expect(without).not.toHaveProperty('autoReviews');
  });

  it('carries development artifacts and the Cast & Sets result to a clone, but not its dispatch pin or production link', () => {
    const artifact = { id: 'mvd-1', kind: 'cast-sets', title: 'Sheet', status: 'approved', version: 2, file: 'music-video/mv-1/dev/mvd-1/v2.html', versions: [], notes: [] };
    const clone = cloneProjectRecord({
      ...baseProject(),
      devArtifacts: [artifact],
      castAndSets: { status: 'imaging', revision: 2, processId: 'proc-a', productionRunId: 'mvpr-1', artifactId: 'mvd-1', images: { character: { status: 'done', imageId: 'c.png' } } },
    }, { id: 'mv-2', now: '2026-01-02T00:00:00.000Z' });
    expect(clone.devArtifacts).toEqual([artifact]);
    expect(clone.castAndSets).toMatchObject({ status: 'imaging', revision: 2, processId: null, productionRunId: null, artifactId: 'mvd-1' });
    expect(cloneProjectRecord(baseProject(), { id: 'mv-3', now: '2026-01-02T00:00:00.000Z' })).not.toHaveProperty('castAndSets');
  });

  it('can fork the board without carrying generated media', () => {
    const treatment = { imageId: 'frame.png', type: 'quartz', date: '1985-07-14' };
    const source = {
      ...baseProject(),
      version: 2,
      rootProjectId: 'mv-root',
      scenes: [{ sceneId: 'old', order: 0, referenceImageId: 'frame.png', videoHistoryId: 'clip-1', imageTreatments: [treatment] }],
    };
    const clone = cloneProjectRecord(source, {
      id: 'mv-3',
      now: '2026-01-03T00:00:00.000Z',
      includeGeneratedMedia: false,
    });

    expect(clone).toMatchObject({
      version: 3,
      parentProjectId: 'mv-1',
      rootProjectId: 'mv-root',
      name: 'Test MV v3',
    });
    expect(clone.scenes[0]).toMatchObject({ referenceImageId: null, videoHistoryId: null, takes: [] });
    expect(clone.scenes[0]).not.toHaveProperty('imageTreatments');
    expect(cloneProjectRecord(source, { id: 'mv-4', now: '2026-01-03T00:00:00.000Z' }).scenes[0].imageTreatments).toEqual([treatment]);
  });
});

describe('applyProjectPatch', () => {
  it('stores an explicit sound-design bed (level clamped), clears it with null, and never lets the song be its own bed (#8988)', () => {
    const withSong = applyProjectPatch(baseProject(), { trackId: 'trk-song' });
    const bedded = applyProjectPatch(withSong, { soundBed: { trackId: 'trk-rain', volume: 0.333 } });
    expect(bedded.soundBed).toEqual({ trackId: 'trk-rain', volume: 0.33 });
    expect(applyProjectPatch(bedded, { soundBed: null }).soundBed).toBeNull();
    expect(() => applyProjectPatch(withSong, { soundBed: { trackId: 'trk-song' } })).toThrow(expect.objectContaining({ code: 'SOUND_BED_IS_MASTER' }));
    expect(() => applyProjectPatch(bedded, { trackId: 'trk-rain' })).toThrow(expect.objectContaining({ code: 'SOUND_BED_IS_MASTER' }));
    expect(applyProjectPatch(bedded, { trackId: 'trk-rain', soundBed: null })).toMatchObject({ trackId: 'trk-rain', soundBed: null });
  });

  it('merges fields and bumps updatedAt', () => {
    const next = applyProjectPatch(baseProject(), { name: 'Renamed', trackId: 't2' });
    expect(next.name).toBe('Renamed');
    expect(next.trackId).toBe('t2');
    expect(next.updatedAt).not.toBe('2026-01-01T00:00:00.000Z');
  });

  it('rejects an invalid status', () => {
    expect(() => applyProjectPatch(baseProject(), { status: 'bogus' })).toThrow(/Invalid status/);
  });

  it('accepts a valid status', () => {
    expect(applyProjectPatch(baseProject(), { status: 'ready' }).status).toBe('ready');
  });

  it('clears cached audioAnalysis when trackId changes to a different track (#1945)', () => {
    const analyzed = setAudioAnalysis({ ...baseProject(), trackId: 't1' }, {
      bpm: 120, beats: [0, 0.5], downbeats: [0], sections: [{ label: 'Section 1', startSec: 0, endSec: 1 }], durationSec: 1,
    });
    expect(analyzed.audioAnalysis).not.toBeNull();
    const next = applyProjectPatch(analyzed, { trackId: 't2' });
    expect(next.trackId).toBe('t2');
    expect(next.audioAnalysis).toBeNull();
  });

  it('clears the MIDI transcription when the audio source changes (it was transcribed from the OLD track)', () => {
    const withMidi = setMidiTranscription({ ...baseProject(), trackId: 't1' },
      { filename: 'song.mid', model: 'medium', createdAt: '2026-01-02T00:00:00.000Z' });
    expect(withMidi.midiTranscription).not.toBeNull();
    const next = applyProjectPatch(withMidi, { trackId: 't2' });
    expect(next.midiTranscription).toBeNull();
    // Non-audio patches leave it intact.
    const renamed = applyProjectPatch(withMidi, { name: 'Renamed' });
    expect(renamed.midiTranscription).toEqual(withMidi.midiTranscription);
  });

  it('leaves audioAnalysis intact when trackId is patched to the SAME value', () => {
    const analyzed = setAudioAnalysis({ ...baseProject(), trackId: 't1' }, {
      bpm: 120, beats: [0], downbeats: [0], sections: [{ label: 'S', startSec: 0, endSec: 1 }], durationSec: 1,
    });
    const next = applyProjectPatch(analyzed, { trackId: 't1', name: 'Renamed' });
    expect(next.audioAnalysis).not.toBeNull();
  });

  it('leaves audioAnalysis intact for a patch that does not touch the track', () => {
    const analyzed = setAudioAnalysis({ ...baseProject(), trackId: 't1' }, {
      bpm: 120, beats: [0], downbeats: [0], sections: [{ label: 'S', startSec: 0, endSec: 1 }], durationSec: 1,
    });
    const next = applyProjectPatch(analyzed, { name: 'Renamed' });
    expect(next.audioAnalysis).not.toBeNull();
  });

  it('clears audioAnalysis when uploadedAudioFilename changes to a different file', () => {
    const analyzed = setAudioAnalysis({ ...baseProject(), uploadedAudioFilename: 'a.mp3' }, {
      bpm: 100, beats: [0], downbeats: [0], sections: [{ label: 'S', startSec: 0, endSec: 1 }], durationSec: 1,
    });
    const next = applyProjectPatch(analyzed, { uploadedAudioFilename: 'b.mp3' });
    expect(next.audioAnalysis).toBeNull();
  });

  it('clears beatAligned on scenes when the track changes — their bounds were snapped to the OLD beat grid', () => {
    const withScenes = {
      ...baseProject(),
      trackId: 't1',
      scenes: [
        { sceneId: 's1', order: 0, startSec: 1, endSec: 2, beatAligned: true },
        { sceneId: 's2', order: 1, startSec: 3, endSec: 4, beatAligned: false, sectionIndex: 0 },
      ],
    };
    const next = applyProjectPatch(withScenes, { trackId: 't2' });
    expect(next.scenes[0]).toMatchObject({ beatAligned: false, startSec: 1, endSec: 2 });
    expect(next.scenes[1]).toMatchObject({ beatAligned: false, sectionIndex: null, startSec: 3, endSec: 4 });
  });

  it('after a song change the final plays the lengths the timeline shows, marked as cuts of the previous song until one changes', () => {
    const spans = [[0, 5], [5, 10], [10, 16]];
    const before = { ...baseProject(), trackId: 't1',
      scenes: spans.map(([startSec, endSec], order) => ({ sceneId: `s${order}`, order, startSec, endSec, beatAligned: order === 0, sectionIndex: order })) };
    expect(cutsFromPreviousSong(before)).toBe(false);
    const next = applyProjectPatch(before, { trackId: 't2' });
    const clips = next.scenes.map(({ sceneId }) => ({ sceneId, duration: 8, inSec: 0, outSec: 8 }));
    expect(beatSnapClips(clips, [0, 0.5, 1], { scenes: next.scenes }).map((clip) => clip.duration)).toEqual([5, 5, 6]);
    expect(cutsFromPreviousSong(next)).toBe(true);
    const { project: cut } = applySceneUpdate(next, 's2', { endSec: 14 });
    expect(cutsFromPreviousSong(cut)).toBe(false);
    // The same span placed on a section of the new song is a new plan.
    expect(cutsFromPreviousSong({ ...next, scenes: next.scenes.map((scene) => ({ ...scene, sectionIndex: 0 })) })).toBe(false);
    // The first song of a video has no song before it.
    expect(cutsFromPreviousSong(applyProjectPatch({ ...before, trackId: null }, { trackId: 't1' }))).toBe(false);
  });

  it('regresses status to draft on track change since the cleared analysis must be redone', () => {
    const analyzed = setAudioAnalysis({ ...baseProject(), trackId: 't1', status: 'ready' }, {
      bpm: 120, beats: [0], downbeats: [0], sections: [{ label: 'S', startSec: 0, endSec: 1 }], durationSec: 1,
    });
    expect(analyzed.status).toBe('ready');
    const next = applyProjectPatch(analyzed, { trackId: 't2' });
    expect(next.status).toBe('draft');
    expect(next.audioAnalysis).toBeNull();
  });

  // #15154: the revision a final render settles against.
  it('bumps the audio revision on a track change, from ready and from rendering', () => {
    const analyzed = setAudioAnalysis({ ...baseProject(), trackId: 't1', status: 'ready' }, {
      bpm: 120, beats: [0], downbeats: [0], sections: [{ label: 'S', startSec: 0, endSec: 1 }], durationSec: 1,
    });
    const fromReady = applyProjectPatch(analyzed, { trackId: 't2' });
    expect(fromReady).toMatchObject({ status: 'draft', audioAnalysis: null, audioRevision: 1 });
    const fromRendering = applyProjectPatch({ ...analyzed, status: 'rendering', audioRevision: 4, renderingOn: 'inst-self' }, { uploadedAudioFilename: 'b.mp3' });
    expect(fromRendering).toMatchObject({ status: 'draft', audioAnalysis: null, audioRevision: 5 });
    // Any other edit keeps the revision.
    expect(applyProjectPatch(fromRendering, { name: 'Renamed' }).audioRevision).toBe(5);
  });

  it('honors an explicit status in the same track-change patch instead of regressing', () => {
    const analyzed = setAudioAnalysis({ ...baseProject(), trackId: 't1', status: 'ready' }, {
      bpm: 120, beats: [0], downbeats: [0], sections: [{ label: 'S', startSec: 0, endSec: 1 }], durationSec: 1,
    });
    const next = applyProjectPatch(analyzed, { trackId: 't2', status: 'analyzed' });
    expect(next.status).toBe('analyzed');
  });

  it('leaves status untouched on a track change when the project is still a draft', () => {
    const next = applyProjectPatch({ ...baseProject(), trackId: 't1', status: 'draft' }, { trackId: 't2' });
    expect(next.status).toBe('draft');
  });

  it('leaves scene beatAligned flags untouched when the track does not change', () => {
    const withScenes = {
      ...baseProject(),
      trackId: 't1',
      scenes: [{ sceneId: 's1', order: 0, startSec: 1, endSec: 2, beatAligned: true }],
    };
    const next = applyProjectPatch(withScenes, { name: 'Renamed' });
    expect(next.scenes[0].beatAligned).toBe(true);
  });

  it('merges a concept patch into the existing concept instead of replacing it (#3168)', () => {
    const withConcept = { ...baseProject(), concept: { prompt: 'A road trip', style: 'Cyberpunk anime' } };
    const next = applyProjectPatch(withConcept, { concept: { style: 'Watercolor noir' } });
    expect(next.concept).toEqual({ prompt: 'A road trip', style: 'Watercolor noir' });
  });

  it('sets a concept sub-field on a project with no existing concept', () => {
    const next = applyProjectPatch(baseProject(), { concept: { prompt: 'Underwater festival' } });
    expect(next.concept).toEqual({ prompt: 'Underwater festival' });
  });

  it('clears the concept outright when the patch sets it to null', () => {
    const withConcept = { ...baseProject(), concept: { prompt: 'A road trip', style: 'Cyberpunk anime' } };
    const next = applyProjectPatch(withConcept, { concept: null });
    expect(next.concept).toBeNull();
  });

  it('merges a visualSpec patch per sub-field and gives every reference a stable id (#8965)', () => {
    const first = applyProjectPatch(baseProject(), {
      visualSpec: { palette: ['#AABBCC'], references: [{ imageId: 'mood.png', condition: true }] },
    });
    const [ref] = first.visualSpec.references;
    expect(ref).toMatchObject({ imageId: 'mood.png', role: 'mood', condition: true, label: '' });
    expect(ref.id).toMatch(/^mvr-/);
    expect(first.visualSpec.palette).toEqual(['#aabbcc']);
    // A later edit of one sub-field keeps the others (and the minted id).
    const second = applyProjectPatch(first, { visualSpec: { cameraRules: 'handheld only' } });
    expect(second.visualSpec).toMatchObject({ palette: ['#aabbcc'], cameraRules: 'handheld only' });
    expect(second.visualSpec.references[0].id).toBe(ref.id);
  });

  it('stores the automation brief only when set, merges patches per sub-field, and clears with null', () => {
    expect('automation' in baseProject()).toBe(false);
    const created = buildProjectRecord({
      name: 'Auto', mode: 'autonomous',
      automation: { tools: ['video:fal', 'image:codex', 'video:fal'], guidance: 'surreal', budgetUsd: 25 },
    }, { id: 'mv-a', now: 'n' });
    // De-duplicated, in catalog order (image before video).
    // The Cast & Sets check-in gate defaults to review.
    expect(created.automation).toEqual({ tools: ['image:codex', 'video:fal'], guidance: 'surreal', budgetUsd: 25, checkins: { castAndSets: 'review' } });
    const auto = applyProjectPatch(created, { automation: { checkins: { castAndSets: 'auto' } } });
    expect(auto.automation.checkins).toEqual({ castAndSets: 'auto' });
    const edited = applyProjectPatch(auto, { automation: { guidance: 'darker' } });
    // A guidance edit keeps the gate the director chose.
    expect(edited.automation).toEqual({ tools: ['image:codex', 'video:fal'], guidance: 'darker', budgetUsd: 25, checkins: { castAndSets: 'auto' } });
    expect(applyProjectPatch(edited, { automation: { budgetUsd: null } }).automation.budgetUsd).toBeNull();
    expect(applyProjectPatch(edited, { automation: null }).automation).toBeNull();
  });

  it('keeps the brief LLM pin through other edits, clears it with null, never takes a patch-written route, and loads a pre-#9545 record unchanged', () => {
    const llm = { providerId: 'claude-tui', model: 'opus', effort: 'high' };
    const created = buildProjectRecord({ name: 'Auto', mode: 'autonomous', automation: { tools: ['image:codex'], llm } }, { id: 'mv-a', now: 'n' });
    expect(created.automation.llm).toEqual(llm);

    // Another sub-field edit keeps it; a route a patch tries to smuggle in is dropped.
    const edited = applyProjectPatch(created, { automation: { guidance: 'darker', routes: { plan: { providerId: 'forged' } } } });
    expect(edited.automation.llm).toEqual(llm);
    expect(edited.automation.routes).toBeUndefined();

    // The server-written route survives later brief edits.
    const withRoute = { ...edited, automation: { ...edited.automation, routes: { plan: { providerId: 'claude-tui', transport: 'tui', source: 'brief' } } } };
    expect(applyProjectPatch(withRoute, { automation: { budgetUsd: 3 } }).automation.routes.plan).toMatchObject({ providerId: 'claude-tui', transport: 'tui' });

    // null returns to Auto; a model/effort without a provider is dropped.
    expect('llm' in applyProjectPatch(edited, { automation: { llm: null } }).automation).toBe(false);
    expect('llm' in applyProjectPatch(edited, { automation: { llm: { model: 'orphan', effort: 'high' } } }).automation).toBe(false);

    // A record saved before the pin existed carries neither field.
    const legacy = applyProjectPatch({ ...created, automation: { tools: ['image:codex'], guidance: 'g', budgetUsd: null, checkins: { castAndSets: 'review' } } }, { automation: { guidance: 'h' } });
    expect(legacy.automation).toEqual({ tools: ['image:codex'], guidance: 'h', budgetUsd: null, checkins: { castAndSets: 'review' } });
  });

  it('merges per-stage LLM pins stage by stage: absent keeps, null clears one stage, null for the whole map clears them all', () => {
    const lyrics = { providerId: 'local-llm', model: 'small', effort: null };
    const plan = { providerId: 'claude-tui', model: 'opus', effort: 'high' };
    const created = buildProjectRecord({ name: 'Auto', mode: 'autonomous', automation: { tools: ['image:codex'], llmStages: { lyrics, bogus: plan, plan: { model: 'orphan' } } } }, { id: 'mv-a', now: 'n' });
    // Unknown stages and a pin with no provider are dropped.
    expect(created.automation.llmStages).toEqual({ lyrics });

    const added = applyProjectPatch(created, { automation: { llmStages: { plan } } });
    expect(added.automation.llmStages).toEqual({ lyrics, plan });
    // An unrelated brief edit keeps every stage pin.
    expect(applyProjectPatch(added, { automation: { guidance: 'darker' } }).automation.llmStages).toEqual({ lyrics, plan });

    expect(applyProjectPatch(added, { automation: { llmStages: { lyrics: null } } }).automation.llmStages).toEqual({ plan });
    // Clearing the last stage drops the field rather than storing an empty map.
    expect('llmStages' in applyProjectPatch(created, { automation: { llmStages: { lyrics: null } } }).automation).toBe(false);
    expect('llmStages' in applyProjectPatch(added, { automation: { llmStages: null } }).automation).toBe(false);
  });

  it('persists explicit renderer settings and merges later partial changes', () => {
    const project = buildProjectRecord({
      name: 'A',
      videoSettings: { backend: 'grok', grokDuration: 6 },
    }, { id: 'mv-2', now: 'n' });
    expect(project.videoSettings).toEqual({
      backend: 'grok',
      modelId: null,
      grokDuration: 6,
      upscaleTargetResolution: '1080p',
      falDuration: null,
      falModelId: null,
      falResolution: null,
      falEndFrameModelId: null,
      falLipSyncResolution: null,
      falMusicModelId: null,
      falMusicResolution: null,
      falLipSyncTranscription: null,
      runwayModelId: null,
      runwayDuration: null,
      runwayResolution: null,
      generationMode: 'image',
      audioReactiveLora: null,
      audioReactiveScale: 1.2,
    });

    const next = applyProjectPatch(project, {
      videoSettings: { backend: 'local', modelId: 'ltx23_distilled_q4' },
    });
    expect(next.videoSettings).toEqual({
      backend: 'local',
      modelId: 'ltx23_distilled_q4',
      grokDuration: 6,
      upscaleTargetResolution: '1080p',
      falDuration: null,
      falModelId: null,
      falResolution: null,
      falEndFrameModelId: null,
      falLipSyncResolution: null,
      falMusicModelId: null,
      falMusicResolution: null,
      falLipSyncTranscription: null,
      runwayModelId: null,
      runwayDuration: null,
      runwayResolution: null,
      generationMode: 'image',
      audioReactiveLora: null,
      audioReactiveScale: 1.2,
    });
  });

  it('backfills renderer defaults when patching legacy settings and preserves stored selections', () => {
    const videoSettings = { backend: 'runway', finalResolution: '1080p' };
    const legacy = { ...baseProject(), videoSettings };
    const patch = { modelId: 'ltx23_distilled_q4' };
    const created = buildProjectRecord({ name: 'A', videoSettings: { ...videoSettings, ...patch } }, { id: 'mv-2', now: 'n' });
    const patched = applyProjectPatch(legacy, { videoSettings: patch });

    expect(patched.videoSettings).toEqual(created.videoSettings);
  });
});

describe('setAudioAnalysis', () => {
  const analysis = { bpm: 120, beats: [0, 0.5], downbeats: [0], sections: [{ label: 'Section 1', startSec: 0, endSec: 1 }], durationSec: 1 };

  it('caches the analysis and flips a draft to analyzed', () => {
    const next = setAudioAnalysis(baseProject(), analysis);
    expect(next.audioAnalysis).toEqual(analysis);
    expect(next.status).toBe('analyzed');
  });

  it('times a new end title card when the song is analyzed, preserving prior choices', () => {
    const song = { ...analysis, durationSec: 120 };
    const original = baseProject();
    const timed = setAudioAnalysis(original, song).titleCard;
    expect(timed).toMatchObject({ startSec: 2, endSec: 8, outroStartSec: 113, outroEndSec: 119 });
    expect(setAudioAnalysis({ ...original, titleCard: timed }, { ...song, durationSec: 130 }).titleCard).toEqual(timed);
    expect(setAudioAnalysis({ ...original, titleCard: null }, song).titleCard).toBeNull();
    expect(setAudioAnalysis({ ...original, titleCard: { ...original.titleCard, outro: false } }, song).titleCard.outroStartSec).toBeNull();
    expect(setAudioAnalysis(original, { ...analysis, durationSec: 5 }).titleCard.outroStartSec).toBeNull();
  });

  it('keeps a feature track through validation, drops it with the audio source, and leaves legacy analyses without one (#9073)', () => {
    const features = {
      envelopes: { fps: 30, rms: [0, 1], low: [0, 1], mid: [0, 1], high: [0, 1] },
      onsets: { low: [0.5], mid: [], high: [] },
      truncatedAtSec: null,
    };
    const withFeatures = setAudioAnalysis({ ...baseProject(), trackId: 't1' }, { ...analysis, version: 2, features });
    expect(withFeatures.audioAnalysis.features).toEqual(features);
    expect(setAudioAnalysis(baseProject(), analysis).audioAnalysis.features).toBeUndefined();
    expect(() => setAudioAnalysis(baseProject(), { ...analysis, features: { ...features, envelopes: { ...features.envelopes, low: [2] } } })).toThrow();
    expect(applyProjectPatch(withFeatures, { trackId: 't2' }).audioAnalysis).toBeNull();
  });

  it('does not regress a later lifecycle status', () => {
    const ready = { ...baseProject(), status: 'ready', audioRevision: 2 };
    const next = setAudioAnalysis(ready, analysis);
    expect(next.status).toBe('ready');
    // Re-analysis of the same master is not a new song (#15154).
    expect(next.audioRevision).toBe(2);
  });
});

describe('setMidiTranscription', () => {
  it('caches the validated pointer and leaves the lifecycle status alone', () => {
    const midi = { filename: 'song.mid', model: 'medium', createdAt: '2026-01-02T00:00:00.000Z' };
    const next = setMidiTranscription(baseProject(), midi);
    expect(next.midiTranscription).toEqual(midi);
    expect(next.status).toBe('draft');
    expect(next.updatedAt).not.toBe('2026-01-01T00:00:00.000Z');
  });

  it('rejects a malformed pointer', () => {
    expect(() => setMidiTranscription(baseProject(), { filename: '' })).toThrow();
    expect(() => setMidiTranscription(baseProject(), { filename: 'a.mid', extra: true })).toThrow();
  });
});

describe('scene board operations', () => {
  it('adds scenes with incrementing order and unique ids', () => {
    const { project: p1, scene: s1 } = addScene(baseProject(), { prompt: 'wide shot' });
    const { project: p2, scene: s2 } = addScene(p1, { prompt: 'close up' });
    expect(s1.order).toBe(0);
    expect(s2.order).toBe(1);
    expect(s1.sceneId).not.toBe(s2.sceneId);
    expect(p2.scenes).toHaveLength(2);
    expect(s1.prompt).toBe('wide shot');
    expect(s1.referenceImageId).toBeNull();
  });

  it('rejects a scene whose endSec precedes startSec', () => {
    expect(() => addScene(baseProject(), { startSec: 10, endSec: 5 })).toThrow(/Scene validation failed/);
  });

  it('addScenes bulk-appends in one pass with incrementing order (the autonomous planner, #1855)', () => {
    const { project, scenes } = addScenes(baseProject(), [
      { label: 'Intro', startSec: 0, endSec: 10 },
      { label: 'Drop', startSec: 10, endSec: 18 },
    ]);
    expect(scenes).toHaveLength(2);
    expect(scenes.map((s) => s.order)).toEqual([0, 1]);
    expect(scenes[0].sceneId).not.toBe(scenes[1].sceneId);
    expect(project.scenes).toHaveLength(2);
  });

  it('addScenes continues ordering after existing scenes', () => {
    const { project: seeded } = addScene(baseProject(), { prompt: 'existing' });
    const { scenes } = addScenes(seeded, [{ label: 'Next' }]);
    expect(scenes[0].order).toBe(1);
  });

  it('addScenes rejects the whole batch if any scene is invalid', () => {
    expect(() => addScenes(baseProject(), [
      { label: 'ok', startSec: 0, endSec: 5 },
      { label: 'bad', startSec: 10, endSec: 5 },
    ])).toThrow(/Scene validation failed/);
  });

  it('addScenes treats a non-array input as empty', () => {
    const { project, scenes } = addScenes(baseProject(), null);
    expect(scenes).toEqual([]);
    expect(project.scenes).toEqual([]);
  });

  it('updates a scene by id', () => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a' });
    const { updated } = applySceneUpdate(project, scene.sceneId, { prompt: 'b', referenceImageId: 'img-1' });
    expect(updated.prompt).toBe('b');
    expect(updated.referenceImageId).toBe('img-1');
  });

  it('404s updating an unknown scene', () => {
    expect(() => applySceneUpdate(baseProject(), 'nope', { prompt: 'x' })).toThrow(/Scene not found/);
  });

  it('clears a previously-set scene time when patched with null', () => {
    const { project, scene } = addScene(baseProject(), { startSec: 5, endSec: 10 });
    const { updated } = applySceneUpdate(project, scene.sceneId, { startSec: null });
    expect(updated.startSec).toBeNull();
    expect(updated.endSec).toBe(10);
  });

  it('rejects a patch whose merged endSec precedes the existing startSec', () => {
    const { project, scene } = addScene(baseProject(), { startSec: 10, endSec: 20 });
    expect(() => applySceneUpdate(project, scene.sceneId, { endSec: 5 })).toThrow(/endSec must be >= startSec/);
  });

  it('removes a scene and re-sequences order', () => {
    let p = baseProject();
    const ids = [];
    for (const prompt of ['a', 'b', 'c']) { const r = addScene(p, { prompt }); p = r.project; ids.push(r.scene.sceneId); }
    const next = removeScene(p, ids[0]);
    expect(next.scenes).toHaveLength(2);
    expect(next.scenes.map((s) => s.order)).toEqual([0, 1]);
    expect(next.scenes.map((s) => s.sceneId)).toEqual([ids[1], ids[2]]);
  });

  it('404s removing an unknown scene', () => {
    expect(() => removeScene(baseProject(), 'nope')).toThrow(/Scene not found/);
  });

  it('reorders scenes to the given id order and reassigns order', () => {
    let p = baseProject();
    const ids = [];
    for (const prompt of ['a', 'b', 'c']) { const r = addScene(p, { prompt }); p = r.project; ids.push(r.scene.sceneId); }
    const next = reorderScenes(p, [ids[2], ids[0], ids[1]]);
    expect(next.scenes.map((s) => s.sceneId)).toEqual([ids[2], ids[0], ids[1]]);
    expect(next.scenes.map((s) => s.order)).toEqual([0, 1, 2]);
  });

  it('defaults a new scene to its footage and persists a chosen still or card layer (#8985)', () => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a' });
    expect(scene).toMatchObject({ visualLayer: 'footage', stillMove: 'hold', cardText: null, cardColor: null });
    const { updated } = applySceneUpdate(project, scene.sceneId, { visualLayer: 'card', cardText: 'Verse two', cardColor: '#112233' });
    expect(updated).toMatchObject({ visualLayer: 'card', cardText: 'Verse two', cardColor: '#112233' });
    expect(() => applySceneUpdate(project, scene.sceneId, { visualLayer: 'hologram' })).toThrow();
    expect(() => applySceneUpdate(project, scene.sceneId, { cardColor: 'red' })).toThrow();
  });

  // Uniquely catches a planned camera move not seeding a new still's Move, or overriding one the shot sets.
  it('seeds a shot\'s still move from its planned camera when it becomes a still, and keeps a move it is given', () => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a', camera: { move: 'truck-left' } });
    expect(scene.stillMove).toBe('hold');
    expect(applySceneUpdate(project, scene.sceneId, { visualLayer: 'still' }).updated.stillMove).toBe('pan');
    expect(applySceneUpdate(project, scene.sceneId, { visualLayer: 'still', stillMove: 'hold' }).updated.stillMove).toBe('hold');
    const still = applySceneUpdate(project, scene.sceneId, { visualLayer: 'still', stillMove: 'push' }).project;
    expect(applySceneUpdate(still, scene.sceneId, { visualLayer: 'still' }).updated.stillMove).toBe('push');
  });

  // Uniquely catches a split still's later pieces losing the Move, or the storyboard panel, the shot set.
  it('keeps a still\'s Move and its storyboard panel on every piece of a split', () => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a', visualLayer: 'still', stillMove: 'push', camera: { move: 'handheld' }, startSec: 0, endSec: 8, panelId: 'panel-example-1', panelRev: 'abc', panelArt: 'panel-art.png' });
    const split = splitScene(project, scene.sceneId, { atSec: 4 });
    expect(split.project.scenes.map((s) => [s.stillMove, s.panelId, s.panelRev, s.panelArt])).toEqual([['push', 'panel-example-1', 'abc', 'panel-art.png'], ['push', 'panel-example-1', 'abc', 'panel-art.png']]);
  });

  // Catches the split text disagreeing with its storyboard anchors during an instrumental lead-in.
  it('splits word-timed lyrics by their sung span and keeps retiming consistent', () => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a', startSec: 3.5, endSec: 8 });
    project.lyricCues = [{ id: 'cue-1', text: '  Sung line  ', startSec: 3.5, endSec: 8,
      words: [{ w: 'Sung', startSec: 5, endSec: 6 }, { w: 'line', startSec: 6, endSec: 8 }] }];
    project.productionReview = { draft: { storyboard: [{ id: 'shot-1', sceneId: scene.sceneId, startSec: 3.5, endSec: 8 }] } };
    const split = splitScene(project, scene.sceneId, { atSec: 4.9 });
    expect(split.scenes.map(piece => piece.lyricText)).toEqual([null, 'Sung line']);
    expect(split.project.productionReview.draft.storyboard.map(shot => shot.lyricCueIds)).toEqual([[], ['cue-1']]);
    expect(applySceneUpdate(split.project, scene.sceneId, { endSec: 4.8 }).updated.lyricText).toBeNull();
  });

  // Catches a shared text helper changing existing unaligned lyric formatting or the field's size cap.
  it('keeps line-window lyrics, formatting and length limits on a split', () => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a', startSec: 0, endSec: 8 });
    project.lyricCues = [
      { id: 'cue-1', text: '  First  ', startSec: 0, endSec: 4 },
      { id: 'cue-2', text: 'Second', startSec: 1, endSec: 4 },
      { id: 'cue-3', text: 'x'.repeat(2100), startSec: 4, endSec: 8 },
    ];
    const split = splitScene(project, scene.sceneId, { atSec: 4 });
    expect(split.scenes.map(piece => piece.lyricText)).toEqual(['First / Second', 'x'.repeat(2000)]);
  });

  // Catches valid legacy start-only cues losing their text during a split.
  it.each([null, undefined])('keeps a start-only lyric on its split piece (endSec: %s)', endSec => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a', startSec: 0, endSec: 8 });
    project.lyricCues = [{ id: 'cue-1', text: 'Line', startSec: 1, endSec }];
    const split = splitScene(project, scene.sceneId, { atSec: 4 });
    expect(split.scenes.map(piece => piece.lyricText)).toEqual(['Line', null]);
  });

  // Catches a split staling a whole-board approval or reviving one that was already stale.
  it.each([true, false])('carries only a current whole-board approval across a split (current: %s)', current => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a', startSec: 0, endSec: 8 });
    const basis = productionReviewBasis(project);
    const approval = { basis: current ? basis.storyboard : 'stale', shotsBasis: current ? basis.storyboardShots : 'stale' };
    project.productionReview = { approvals: { storyboard: approval } };
    const next = splitScene(project, scene.sceneId, { atSec: 4 }).project;
    const after = next.productionReview.approvals.storyboard;
    if (current) {
      expect(after).toMatchObject({ basis: productionReviewBasis(next).storyboard,
        shotsBasis: productionReviewBasis(next).storyboardShots, carriedOver: { reason: 'Split a shot' } });
      expect(after.shotsBasis).not.toBe(basis.storyboardShots);
    } else {
      expect(after).toEqual(approval);
    }
  });

  it('persists a shot\'s lyric-type zone and role and refuses unknown ones (#10583)', () => {
    const { project, scene } = addScene(baseProject(), { prompt: 'a' });
    const { updated } = applySceneUpdate(project, scene.sceneId, { textZone: 'none', lyricRole: 'hook' });
    expect(updated).toMatchObject({ textZone: 'none', lyricRole: 'hook' });
    for (const zone of ['upper', 'lower']) {
      expect(applySceneUpdate(project, scene.sceneId, { textZone: zone }).updated.textZone).toBe(zone);
    }
    expect(applySceneUpdate(project, scene.sceneId, { textZone: null }).updated.textZone).toBeNull();
    expect(() => applySceneUpdate(project, scene.sceneId, { textZone: 'middle' })).toThrow();
    expect(() => applySceneUpdate(project, scene.sceneId, { lyricRole: 'karaoke' })).toThrow();
  });

  it('keeps each position\'s song slot and moves the shot between slots', () => {
    let p = baseProject();
    const ids = [];
    for (const [prompt, startSec, endSec, lyricText] of [['fire', 0, 4, 'line one'], ['cave', 4, 10, 'line two']]) {
      const r = addScene(p, { prompt, startSec, endSec, lyricText, sectionLabel: 'Intro', label: prompt });
      p = r.project; ids.push(r.scene.sceneId);
    }
    p = applySceneUpdate(p, ids[0], { referenceImageId: 'fire.png' }).project;
    p = { ...p,
      songRevision: { sceneReview: { [ids[0]]: { status: 'changed' } } },
      productionReview: { draft: { storyboard: [
        { sceneId: ids[0], startSec: 0, endSec: 4, lyricCueIds: ['c1'], action: 'gather' },
        { sceneId: ids[1], startSec: 4, endSec: 10, lyricCueIds: ['c2'], action: 'paint' },
      ] } } };
    const next = reorderScenes(p, [ids[1], ids[0]]);
    expect(next.scenes.map((s) => [s.sceneId, s.label, s.startSec, s.endSec, s.lyricText, s.order])).toEqual([
      [ids[1], 'cave', 0, 4, 'line one', 0],
      [ids[0], 'fire', 4, 10, 'line two', 1],
    ]);
    expect(next.scenes[1].referenceImageId).toBe('fire.png');
    expect(next.productionReview.draft.storyboard).toEqual([
      { sceneId: ids[0], startSec: 4, endSec: 10, lyricCueIds: ['c2'], action: 'gather' },
      { sceneId: ids[1], startSec: 0, endSec: 4, lyricCueIds: ['c1'], action: 'paint' },
    ]);
    // The revised-song verdict was about the first slot's lyric, now under the cave shot.
    expect(next.songRevision.sceneReview).toEqual({ [ids[1]]: { status: 'changed' } });
  });

  // Uniquely catches the board drifting out of startSec order across retime and reorder (#16117).
  describe('stored scene order is time order (#16117)', () => {
    const timedBoard = () => {
      let p = baseProject();
      const ids = [];
      for (const [label, startSec, endSec] of [['one', 0, 4], ['two', 4, 8], ['three', 8, 12]]) {
        const r = addScene(p, { prompt: label, label, startSec, endSec });
        p = r.project; ids.push(r.scene.sceneId);
      }
      return { p, ids };
    };
    const view = (project) => project.scenes.map((s) => [s.label, s.startSec, s.order]);

    it('re-sorts after a retime that moves a shot past its neighbour', () => {
      const { p, ids } = timedBoard();
      const next = applySceneUpdate(p, ids[0], { startSec: 9, endSec: 11 }).project;
      expect(view(next)).toEqual([['two', 4, 0], ['three', 8, 1], ['one', 9, 2]]);
    });

    it('retime after reorder keeps the board sorted', () => {
      const { p, ids } = timedBoard();
      const reordered = reorderScenes(p, [ids[2], ids[0], ids[1]]);
      const next = applySceneUpdate(reordered, ids[2], { startSec: 12, endSec: 14 }).project;
      const starts = next.scenes.map((s) => s.startSec);
      expect(starts).toEqual([...starts].sort((a, b) => a - b));
      expect(next.scenes.map((s) => s.order)).toEqual([0, 1, 2]);
    });

    it('reorder after retime sorts a board a retime left out of step', () => {
      const { p, ids } = timedBoard();
      const skewed = { ...p, scenes: [p.scenes[1], p.scenes[0], p.scenes[2]] };
      const next = reorderScenes(skewed, [ids[0], ids[1], ids[2]]);
      expect(next.scenes.map((s) => s.startSec)).toEqual([0, 4, 8]);
      expect(next.scenes.map((s) => s.order)).toEqual([0, 1, 2]);
    });

    it('repairs a stored out-of-order project on load without changing labels, times or selections', () => {
      const { p, ids } = timedBoard();
      const withPick = applySceneUpdate(p, ids[2], { referenceImageId: 'x.png' }).project;
      const stored = { ...withPick, scenes: [withPick.scenes[2], withPick.scenes[0], withPick.scenes[1]].map((s, i) => ({ ...s, order: i })) };
      const loaded = afterLoad(stored);
      expect(loaded.scenes.map((s) => [s.label, s.startSec, s.endSec, s.order])).toEqual([['one', 0, 4, 0], ['two', 4, 8, 1], ['three', 8, 12, 2]]);
      expect(loaded.scenes[2].referenceImageId).toBe('x.png');
      expect(afterLoad(loaded)).toBe(loaded);
    });

    it('keeps an untimed lead-in shot in place while timed shots are sorted around it', () => {
      const { p } = timedBoard();
      const lead = { ...p.scenes[0], sceneId: 'lead', label: 'lead', startSec: null, endSec: null };
      const stored = { ...p, scenes: [lead, p.scenes[2], p.scenes[0], p.scenes[1]].map((s, i) => ({ ...s, order: i })) };
      const loaded = afterLoad(stored);
      expect(loaded.scenes.map((s) => s.startSec)).toEqual([null, 0, 4, 8]);
    });
  });

  it('rejects a reorder that is not an exact permutation', () => {
    let p = baseProject();
    const r = addScene(p, { prompt: 'a' }); p = r.project;
    expect(() => reorderScenes(p, [r.scene.sceneId, 'extra'])).toThrow(/each existing scene id exactly once/);
    expect(() => reorderScenes(p, [])).toThrow(/each existing scene id exactly once/);
  });
});

describe('mergeNextScene', () => {
  const seed = (extra = {}) => {
    let p = baseProject();
    const ids = [];
    for (const [startSec, endSec, lyricText] of [[0, 4, 'line one'], [4, 9, 'line two'], [9, 12, 'line three']]) {
      const r = addScene(p, { startSec, endSec, lyricText, sectionLabel: 'Verse' });
      p = r.project; ids.push(r.scene.sceneId);
    }
    p = applySceneUpdate(p, ids[0], { videoHistoryId: 'clip-a' }).project;
    p = applySceneUpdate(p, ids[1], { videoHistoryId: 'clip-a' }).project;
    return { project: { ...p, ...extra }, ids };
  };

  it('joins two neighbours: span, lyric, kept take, order and the draft shot', () => {
    const { project, ids } = seed();
    const withDraft = { ...project, productionReview: { draft: { storyboard: [
      { sceneId: ids[0], startSec: 0, endSec: 4, lyricCueIds: ['c1'] },
      { sceneId: ids[1], startSec: 4, endSec: 9, lyricCueIds: ['c1', 'c2'] },
      { sceneId: ids[2], startSec: 9, endSec: 12, lyricCueIds: ['c3'] },
    ] } } };
    const { project: next, scene } = mergeNextScene(withDraft, ids[0]);
    expect(next.scenes.map((s) => [s.sceneId, s.order])).toEqual([[ids[0], 0], [ids[2], 1]]);
    expect(scene).toMatchObject({ startSec: 0, endSec: 9, lyricText: 'line one / line two', videoHistoryId: 'clip-a' });
    expect(scene.takes.filter((t) => t.kind === 'video' && t.assetId === 'clip-a')).toHaveLength(1);
    expect(next.productionReview.draft.storyboard).toEqual([
      { sceneId: ids[0], startSec: 0, endSec: 9, lyricCueIds: ['c1', 'c2'] },
      { sceneId: ids[2], startSec: 9, endSec: 12, lyricCueIds: ['c3'] },
    ]);
  });

  it('moves the absorbed shot\'s frame and clip takes onto the kept shot without changing its selection', () => {
    const { project: seeded, ids } = seed();
    let project = applySceneUpdate(seeded, ids[0], { referenceImageId: 'img-a' }).project;
    for (const referenceImageId of ['img-b1', 'img-b2']) project = applySceneUpdate(project, ids[1], { referenceImageId }).project;
    project = applySceneUpdate(project, ids[1], { videoHistoryId: 'clip-b' }).project;
    const takeKeys = (scene) => scene.takes.map((t) => `${t.kind}:${t.assetId}`).sort();
    const expected = ['image:img-a', 'image:img-b1', 'image:img-b2', 'video:clip-a', 'video:clip-b'];

    const { scene: next } = mergeNextScene(project, ids[0]);
    expect(next).toMatchObject({ sceneId: ids[0], referenceImageId: 'img-a', videoHistoryId: 'clip-a' });
    expect(takeKeys(next)).toEqual(expected);
    expect(next.takes.find((t) => t.assetId === 'img-b1').movedFrom.sceneId).toBe(ids[1]);
    expect(next.takes.find((t) => t.assetId === 'img-a').movedFrom).toBeUndefined();

    const { project: after, scene: over } = mergePreviousScene(project, ids[1]);
    expect(after.scenes.map((s) => s.sceneId)).toEqual([ids[1], ids[2]]);
    expect(over).toMatchObject({ sceneId: ids[1], referenceImageId: 'img-b2', videoHistoryId: 'clip-b' });
    expect(takeKeys(over)).toEqual(expected);
    expect(over.takes.find((t) => t.assetId === 'img-a').movedFrom.sceneId).toBe(ids[0]);
  });

  it('refuses a merge longer than the backend\'s longest clip, the last scene, and manifest-owned shots', () => {
    const { project, ids } = seed();
    expect(() => mergeNextScene(project, ids[0], { backend: 'grok' })).not.toThrow(); // 9s fits Grok's 10s
    const long = applySceneUpdate(project, ids[2], { endSec: 20 }).project; // 4–20s > 10s
    expect(() => mergeNextScene(long, ids[1], { backend: 'grok' })).toThrow(/longer than this backend/);
    expect(() => mergeNextScene(project, ids[2])).toThrow(/no next scene/);
    const swapped = applySceneUpdate(project, ids[1], { startSec: 0, endSec: 2 }).project;
    expect(() => mergeNextScene(swapped, ids[0])).toThrow(/song order/);
    const doc = { ...project, composition: { mode: 'document' } };
    const withSource = (storyboardSource) => ({ ...doc, productionReview: { draft: { storyboardSource } } });
    expect(() => mergeNextScene(withSource('document'), ids[0])).toThrow(/shot manifest/);
    expect(() => mergePreviousScene(withSource('document'), ids[1])).toThrow(/shot manifest/);
    // Board-sourced (or no draft) document projects keep their shots on the Board and merge normally.
    expect(() => mergeNextScene(withSource('board'), ids[0])).not.toThrow();
    expect(() => mergeNextScene(doc, ids[0])).not.toThrow();
  });
});

// Uniquely catches merge-over-previous keeping the wrong shot's id/clip or leaving the removed shot's span behind.
describe('mergePreviousScene', () => {
  it('extends a shot back over the previous one, which is removed', () => {
    let project = baseProject();
    const ids = [];
    for (const [startSec, endSec, lyricText] of [[0, 4, 'line one'], [4, 9, 'line two'], [9, 12, 'line three']]) {
      const r = addScene(project, { startSec, endSec, lyricText, sectionLabel: 'Verse' });
      project = r.project; ids.push(r.scene.sceneId);
    }
    project = applySceneUpdate(project, ids[1], { videoHistoryId: 'clip-a' }).project;
    project = applySceneUpdate(project, ids[2], { videoHistoryId: 'clip-b' }).project;
    const withDraft = { ...project, productionReview: { draft: { storyboard: [
      { sceneId: ids[0], startSec: 0, endSec: 4, lyricCueIds: ['c1'] },
      { sceneId: ids[1], startSec: 4, endSec: 9, lyricCueIds: ['c2'] },
      { sceneId: ids[2], startSec: 9, endSec: 12, lyricCueIds: ['c3'] },
    ] } } };
    const { project: next, scene } = mergePreviousScene(withDraft, ids[2]);
    expect(next.scenes.map((s) => [s.sceneId, s.order])).toEqual([[ids[0], 0], [ids[2], 1]]);
    expect(scene).toMatchObject({ sceneId: ids[2], startSec: 4, endSec: 12, lyricText: 'line two / line three', videoHistoryId: 'clip-b' });
    expect(next.productionReview.draft.storyboard).toEqual([
      { sceneId: ids[0], startSec: 0, endSec: 4, lyricCueIds: ['c1'] },
      { sceneId: ids[2], startSec: 4, endSec: 12, lyricCueIds: ['c2', 'c3'] },
    ]);
    expect(() => mergePreviousScene(withDraft, ids[0])).toThrow(/no previous scene/);
  });
});

describe('mirrorStatus', () => {
  it('bounds and defaults the status column value', () => {
    expect(mirrorStatus('rendering')).toBe('rendering');
    expect(mirrorStatus('')).toBe('draft');
    expect(mirrorStatus(null)).toBe('draft');
    expect(mirrorStatus('x'.repeat(40))).toHaveLength(32);
  });
});

describe('sanitizeProjectForSync (#1770 federation)', () => {
  it('rejects non-objects, arrays, and id-less records', () => {
    expect(sanitizeProjectForSync(null)).toBeNull();
    expect(sanitizeProjectForSync('x')).toBeNull();
    expect(sanitizeProjectForSync([])).toBeNull();
    expect(sanitizeProjectForSync({})).toBeNull();
    expect(sanitizeProjectForSync({ id: '' })).toBeNull();
  });

  it('normalizes timestamps and the soft-delete pair', () => {
    const out = sanitizeProjectForSync({ id: 'mv-1', name: 'A' });
    expect(out.id).toBe('mv-1');
    expect(typeof out.createdAt).toBe('string');
    expect(out.updatedAt).toBe(out.createdAt); // defaults updatedAt to createdAt
    expect(out.deleted).toBe(false);
    expect(out.deletedAt).toBeNull();
  });

  it('drops a stray deletedAt when deleted is false', () => {
    const out = sanitizeProjectForSync({ id: 'mv-1', updatedAt: 'u', deleted: false, deletedAt: '2026-01-01T00:00:00Z' });
    expect(out.deletedAt).toBeNull();
  });

  it('keeps a tombstone with deleted=true + deletedAt', () => {
    const out = sanitizeProjectForSync({ id: 'mv-1', updatedAt: 'u', deleted: true, deletedAt: '2026-01-01T00:00:00Z' });
    expect(out.deleted).toBe(true);
    expect(out.deletedAt).toBe('2026-01-01T00:00:00Z');
  });
});

describe('mergeProjectRecord (#1770 LWW)', () => {
  it('keeps a pending render resume on this install only, until another install takes the render mark', () => {
    const local = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', renderingOn: 'inst-self', renderResume: { attempt: 1 } };
    const remote = { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', renderingOn: 'inst-self' };
    expect(mergeProjectRecord(null, { ...remote, renderResume: { attempt: 0 } }).next).not.toHaveProperty('renderResume');
    expect(mergeProjectRecord(local, remote).next.renderResume).toEqual({ attempt: 1 });
    expect(mergeProjectRecord(local, { ...remote, renderingOn: null }).next).not.toHaveProperty('renderResume');
  });
  it('drops a malformed remote', () => {
    expect(mergeProjectRecord(null, {}).next).toBeNull();
  });

  // An older peer's record carries the field through untouched (#15154).
  it('keeps the audio revision and render revision a newer remote carries', () => {
    const local = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', name: 'L', audioRevision: 1 };
    const { next } = mergeProjectRecord(local, { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', name: 'R', audioRevision: 2, renderAudioRevision: 2 });
    expect(next).toMatchObject({ name: 'R', audioRevision: 2, renderAudioRevision: 2 });
  });

  it('inserts when there is no local copy', () => {
    const r = mergeProjectRecord(null, { id: 'mv-1', updatedAt: '2026-01-02T00:00:00Z', name: 'X' });
    expect(r.inserted).toBe(true);
    expect(r.remoteWins).toBe(true);
    expect(r.next.name).toBe('X');
  });

  // Catches a v2.114 peer's `previz.night` landing verbatim, which the strict previz schema then refuses on every edit.
  it('converts a v53 previz from an older peer into the timeline shape', () => {
    const remote = {
      id: 'mv-1',
      updatedAt: '2026-01-02T00:00:00Z',
      concept: { subjects: [{ id: 'c-a', kind: 'character', name: 'Ana' }] },
      previz: {
        cuts: [], tracks: [], pawnColors: { 'c-a': { figure: 'red', bike: 'chrome' } },
        night: { startClock: 1200, lengthMin: 60, beats: [
          { id: 'b', kind: 'travel', subjectIds: ['c-a'], startMin: 0, endMin: 10, setId: 's1', toSetId: 's2', pace: 'ride' },
        ] },
      },
    };
    const local = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', name: 'L' };
    for (const { next } of [mergeProjectRecord(null, remote), mergeProjectRecord(local, remote)]) {
      expect(next.previz.night).toBeUndefined();
      expect(next.previz.timeline.beats[0]).toMatchObject({ pace: 'walk', vehicleSubjectId: next.previz.vehicles[0].subjectId });
      expect(musicVideoPrevizSchema.safeParse(next.previz).success).toBe(true);
    }
  });

  it('leaves out of the wire, and keeps through a peer edit, everything that describes this machine', async () => {
    const { sanitizeRecordForWire } = await import('../../../lib/syncWire.js');
    const FIELDS = ['imageMode', 'imageModelId', 'productionRuns', 'devArtifacts', 'castAndSets', 'productionReview', 'autonomousRun',
      'festivalVariants', 'renderError', 'songRevision', 'songRevisionHistory', 'blender'];
    const of = (machine) => Object.fromEntries(FIELDS.map((field) => [field, `${machine} ${field}`]));
    const held = (record) => FIELDS.filter((field) => Object.hasOwn(record, field));
    const here = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', name: 'here', ...of('here'), videoSettings: { backend: 'local', renderPool: ['here'], modelId: 'old' } };
    const peer = { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', name: 'peer edit', ...of('peer'), videoSettings: { backend: 'grok', renderPool: ['peer'], modelId: 'shared' } };

    expect(held(sanitizeRecordForWire('musicVideoProject', here))).toEqual([]);
    // A peer from before a field became local still sends it.
    for (const local of [null, { id: 'mv-1', updatedAt: here.updatedAt }]) {
      const { next } = mergeProjectRecord(local, peer);
      expect(next.name).toBe('peer edit');
      expect(held(next)).toEqual([]);
      expect(next.videoSettings).toEqual({ modelId: 'shared' });
    }
    expect(mergeProjectRecord(here, peer).next).toMatchObject({ ...of('here'), name: 'peer edit' });
    expect(mergeProjectRecord(here, peer).next.videoSettings).toEqual({ backend: 'local', renderPool: ['here'], modelId: 'shared' });
    const cleared = { ...here, songRevision: null, songRevisionHistory: [], imageMode: null };
    expect(mergeProjectRecord(cleared, peer).next).toMatchObject({ songRevision: null, songRevisionHistory: [], imageMode: null });
  });

  it('shares only the render style of a Blender film, and starts a clone in a fresh workspace', async () => {
    const { sanitizeRecordForWire } = await import('../../../lib/syncWire.js');
    const blender = {
      settings: { engine: 'CYCLES', width: 1280, height: 720, fps: 30 },
      sceneMap: { s010: 'mvs-example' }, notes: { s010: { text: 'Example note', status: 'wip', updatedAt: '2026-01-01T00:00:00Z' } },
      syncedAt: '2026-01-01T00:00:00Z', manifestHash: 'example-hash',
    };
    const local = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', name: 'local', composition: { mode: 'blender' }, blender };
    const wire = sanitizeRecordForWire('musicVideoProject', local);
    // The render style itself is shared: a peer shows the project as a Blender film it has no workspace for.
    expect(wire.composition).toEqual({ mode: 'blender' });

    const clone = cloneProjectRecord({ ...local, scenes: [] }, { id: 'mv-3', now: '2026-01-06T00:00:00.000Z' });
    expect(clone.blender).toEqual({ settings: blender.settings });
    expect(cloneProjectRecord({ id: 'mv-4', name: 'plain', scenes: [] }, { id: 'mv-5', now: '2026-01-06T00:00:00.000Z' })).not.toHaveProperty('blender');
  });

  it('remote with a newer updatedAt wins', () => {
    const local = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', name: 'old' };
    const remote = { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', name: 'new' };
    const r = mergeProjectRecord(local, remote);
    expect(r.remoteWins).toBe(true);
    expect(r.changed).toBe(true);
    expect(r.next.name).toBe('new');
  });

  it('local with a newer updatedAt wins (no change applied)', () => {
    const local = { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', name: 'local' };
    const remote = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', name: 'remote' };
    const r = mergeProjectRecord(local, remote);
    expect(r.remoteWins).toBe(false);
    expect(r.changed).toBe(false);
    expect(r.next.name).toBe('local');
  });

  it('a remote tombstone beats an older live local copy (no resurrection)', () => {
    const local = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', deleted: false, deletedAt: null };
    const remote = { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', deleted: true, deletedAt: '2026-01-05T00:00:00Z' };
    const r = mergeProjectRecord(local, remote);
    expect(r.remoteWins).toBe(true);
    expect(r.next.deleted).toBe(true);
  });

  it('retains matched legacy final-layer baselines over older peer edits without accepting changed inputs', () => {
    const local = { ...baseProject(), updatedAt: '2026-11-05T12:00:00Z', status: 'complete', renderHistoryId: 'final', scenes: [
      { sceneId: 's1', startSec: 0, endSec: 5, visualLayer: 'card' },
      { sceneId: 's2', startSec: 5, endSec: 10, visualLayer: 'card' },
    ] };
    local.renderDependencies = captureMusicVideoEvidence(local);
    local.scenes[0].lyricText = 'Already in the final';
    const remote = { ...structuredClone(local), updatedAt: '2026-11-19T12:00:00Z', name: 'Peer rename' };
    const first = mergeProjectRecord(local, remote).next;
    expect(musicVideoRenderDependencyState(first).status).toBe('current');
    const later = { ...structuredClone(remote), updatedAt: '2026-11-19T13:00:00Z' };
    const retained = mergeProjectRecord(first, later).next;
    expect(retained.renderDependencies).toEqual(first.renderDependencies);
    expect(musicVideoRenderDependencyState(retained).status).toBe('current');
    later.scenes[0].lyricText = null;
    later.scenes[1].lyricText = 'Newly added';
    const changed = mergeProjectRecord(first, later).next;
    expect(musicVideoRenderDependencyState(changed).status).toBe('stale');
    expect(musicVideoRenderDependencyState(mergeProjectRecord(local, later).next).status).toBe('stale');
    const differentRender = mergeProjectRecord(first, { ...later, renderHistoryId: 'different' }).next;
    expect(differentRender.renderDependencies).toEqual(remote.renderDependencies);
    later.renderDependencies.references.find((ref) => ref.sceneId === 's1' && ref.role === 'layer').revision = 'other';
    const differentRevision = mergeProjectRecord(first, later).next;
    expect(differentRevision.renderDependencies.references.find((ref) => ref.sceneId === 's1' && ref.role === 'layer'))
      .not.toHaveProperty('legacyLayerTreatmentBaseline');
  });

  // Uniquely catches an older peer's newer body dropping castInputs from a take it still sends, or resurrecting a take it dropped.
  it('keeps the archive mark, festival packet, making-of story and cast inputs an older peer omitted, and a newer peer\'s own snapshot', () => {
    const castInputs = { ingredientId: 'cat-example', guides: ['child.png'], sheets: [{ id: 'mvr-cs-character', imageId: 'sheet.png' }] };
    const newerFields = { libraryArchived: true, festivalPacket: { version: 1 }, makingOfStory: { version: 1, items: [], posts: [{ id: 'post-1' }] } };
    const local = {
      id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', ...newerFields,
      scenes: [{ sceneId: 's1', takes: [
        { takeId: 'mvt-1', kind: 'image', assetId: 'frame.png', castInputs, reasons: ['extra-people'] },
        { takeId: 'mvt-dropped', kind: 'image', assetId: 'gone.png', castInputs },
      ] }],
    };
    const remote = {
      id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', name: 'remote edit',
      scenes: [{ sceneId: 's1', prompt: 'newer prompt', takes: [
        { takeId: 'mvt-1', kind: 'image', assetId: 'frame.png', prompt: 'newer' },
        { takeId: 'mvt-2', kind: 'image', assetId: 'other.png' },
      ] }],
    };
    const { next, remoteWins } = mergeProjectRecord(local, remote);
    expect(remoteWins).toBe(true);
    expect(next).toMatchObject({ name: 'remote edit', ...newerFields });
    expect(mergeProjectRecord(local, { ...remote, libraryArchived: false, makingOfStory: null }).next).toMatchObject({ libraryArchived: false, makingOfStory: null });
    expect(next.scenes[0].prompt).toBe('newer prompt');
    expect(next.scenes[0].takes[0]).toMatchObject({ prompt: 'newer', castInputs, reasons: ['extra-people'] });
    expect(next.scenes[0].takes[1]).not.toHaveProperty('castInputs');
    expect(next.scenes[0].takes.some((take) => take.takeId === 'mvt-dropped')).toBe(false);
    expect(next.updatedAt).toBe('2026-01-05T00:00:00.001Z');

    const newer = { ingredientId: null, guides: ['face-new.png'], sheets: [] };
    const kept = mergeProjectRecord(
      { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', scenes: [{ sceneId: 's1', takes: [{ takeId: 'mvt-1', castInputs }] }] },
      { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', scenes: [{ sceneId: 's1', takes: [{ takeId: 'mvt-1', castInputs: newer }] }] },
    );
    expect(kept.next.scenes[0].takes[0].castInputs).toEqual(newer);
    expect(kept.next.updatedAt).toBe('2026-01-05T00:00:00Z');
    // Restoring this machine's own choices does not move the sender's clock.
    expect(mergeProjectRecord(
      { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', imageMode: 'local', videoSettings: { backend: 'local' } },
      { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', videoSettings: {} },
    ).next.updatedAt).toBe('2026-01-05T00:00:00Z');
  });

  // Uniquely catches a "Still matches" for an older character reference (#16473) lost when an older peer's take wins,
  // or the new recorded inputs and acceptance not surviving a round trip from a peer that keeps them.
  it('keeps a character reference acceptance an older peer omitted, and carries the new take fields from a current peer', () => {
    const castInputs = { ingredientId: null, guides: [], sheets: [], characters: [{ id: 'mvr-cs-character', imageId: 'ada-v1.png' }] };
    const characterReferenceAcceptance = { revision: 'rev-1', reviewer: { kind: 'local', label: 'Local operator' }, at: '2026-01-02T00:00:00Z' };
    const local = { id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z',
      scenes: [{ sceneId: 's1', takes: [{ takeId: 'mvt-1', kind: 'image', assetId: 'frame.png', castInputs, characterReferenceAcceptance }] }] };
    const older = mergeProjectRecord(local, { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z',
      scenes: [{ sceneId: 's1', takes: [{ takeId: 'mvt-1', kind: 'image', assetId: 'frame.png', prompt: 'newer' }] }] });
    expect(older.next.scenes[0].takes[0]).toMatchObject({ prompt: 'newer', castInputs, characterReferenceAcceptance });
    const current = mergeProjectRecord({ id: 'mv-1', updatedAt: '2026-01-01T00:00:00Z', scenes: [] }, { ...local, updatedAt: '2026-01-05T00:00:00Z' });
    expect(current.next.scenes[0].takes[0]).toMatchObject({ castInputs, characterReferenceAcceptance });
  });

  it('a same-updatedAt re-push is a no-op (changed=false, no churn)', () => {
    const local = { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', name: 'same', deleted: false, deletedAt: null };
    const remote = { id: 'mv-1', updatedAt: '2026-01-05T00:00:00Z', name: 'same' };
    const r = mergeProjectRecord(local, remote);
    expect(r.changed).toBe(false);
  });
});

describe('composition document (render style `document`)', () => {
  const pointer = { directory: 'music-video/mv-1/composition/doc-a1', entry: 'index.html', updatedAt: '2026-01-02T00:00:00.000Z', source: { kind: 'template', name: 'layered' }, files: 3, bytes: 42 };
  const overlay = { enabled: true, titleLines: ['EXAMPLE'], meter: { label: 'LEVEL', keyframes: [[10, 40], [0, 100]] }, ticker: ['alpha'], timecode: false, timecodeStartSec: 0 };
  const withDocument = () => ({ ...baseProject(), composition: { version: 1, mode: 'document', textCues: [], style: { color: '#ffffff', font: 'sans' }, posterSec: null, document: pointer, overlay } });

  it('never takes the pointer from a create body, and keeps the HUD settings normalized', () => {
    const created = buildProjectRecord({ name: 'Doc', composition: { mode: 'document', document: pointer, overlay } }, { id: 'mv-9', now: '2026-01-01T00:00:00.000Z' });
    expect(created.composition.mode).toBe('document');
    expect(created.composition).not.toHaveProperty('document');
    expect(created.composition.overlay.meter.keyframes).toEqual([[0, 100], [10, 40]]);
  });

  it('keeps the stored pointer across a PATCH that echoes, forges or omits it', () => {
    const project = withDocument();
    const forged = { ...project.composition, document: { ...pointer, directory: 'music-video/mv-other/composition/doc-z9' } };
    expect(applyProjectPatch(project, { composition: forged }).composition.document).toEqual(pointer);
    const { document: _omit, ...omitted } = project.composition;
    const next = applyProjectPatch(project, { composition: { ...omitted, overlay: { ...overlay, timecode: true } } });
    expect(next.composition.document).toEqual(pointer);
    expect(next.composition.overlay.timecode).toBe(true);
    expect(applyProjectPatch(project, { composition: null }).composition).toBeNull();
  });

  // Uniquely catches a style-only PATCH resetting mode to concat and dropping cutting (staling the approvals).
  it('merges a composition patch without a mode over the stored manifest, and replaces one that carries it', () => {
    const project = { ...withDocument(), composition: { ...withDocument().composition, mode: 'composed', cutting: 'intercut' } };
    const styled = applyProjectPatch(project, { composition: { style: { color: '#ff0000', font: 'serif' } } }).composition;
    expect(styled).toMatchObject({ mode: 'composed', cutting: 'intercut', overlay: { titleLines: ['EXAMPLE'] }, style: { color: '#ff0000', font: 'serif' } });
    const { cutting: _drop, ...full } = project.composition;
    expect(applyProjectPatch(project, { composition: full }).composition).not.toHaveProperty('cutting');
  });

  it('carries the pointer to a clone (versions are immutable folders)', () => {
    const clone = cloneProjectRecord(withDocument(), { id: 'mv-2', now: '2026-01-03T00:00:00.000Z' });
    expect(clone.composition.document).toEqual(pointer);
  });

  it('keeps the pointer install-local: stripped from the wire, never taken from a peer, kept over a newer remote', async () => {
    const { sanitizeRecordForWire } = await import('../../../lib/syncWire.js');
    const local = { ...withDocument(), updatedAt: '2026-01-01T00:00:00Z' };
    const wire = sanitizeRecordForWire('musicVideoProject', local);
    expect(wire.composition.mode).toBe('document');
    expect(wire.composition.overlay).toEqual(overlay);
    expect(wire.composition).not.toHaveProperty('document');

    const foreign = { ...pointer, directory: 'music-video/mv-1/composition/doc-peer' };
    const inserted = mergeProjectRecord(null, { ...local, id: 'mv-3', updatedAt: '2026-01-02T00:00:00Z', composition: { ...local.composition, document: foreign } }).next;
    expect(inserted.composition).not.toHaveProperty('document');
    const { next } = mergeProjectRecord(local, { ...local, updatedAt: '2026-01-05T00:00:00Z', name: 'remote edit', composition: { ...local.composition, mode: 'document', document: foreign } });
    expect(next.name).toBe('remote edit');
    expect(next.composition.document).toEqual(pointer);
  });

  it('keeps local document pointers when a newer peer has no composition', () => {
    const draft = { ...pointer, directory: 'music-video/mv-1/composition/doc-draft', source: { kind: 'generated', name: 'Mixed-media composition' } };
    const local = { ...withDocument(), composition: { ...withDocument().composition, documentDraft: draft } };
    const remote = { ...local, updatedAt: '2026-01-05T00:00:00Z', composition: null };
    const { next } = mergeProjectRecord(local, remote);
    expect(next.composition.document).toEqual(pointer);
    expect(next.composition.documentDraft).toEqual(draft);
    expect(next.composition.mode).toBeUndefined();
  });
});

it('preserves optional project moodboard uploads through create, patch and clone', () => {
  const styleReferences = [{ imageId: 'style.png', caption: 'silver grain' }];
  const project = buildProjectRecord({ name: 'Example', styleReferences }, { id: 'mv-example', now: '2026-01-01' });
  expect(project.styleReferences).toEqual(styleReferences);
  expect(applyProjectPatch(project, { name: 'Updated' }).styleReferences).toEqual(styleReferences);
  expect(cloneProjectRecord(project, { id: 'mv-clone', now: '2026-01-02' }).styleReferences).toEqual(styleReferences);
  expect(applyProjectPatch(project, { styleReferences: [] }).styleReferences).toEqual([]);
});

// Create-schema parity (#12435): every key the create schemas accept must survive
// the builder. A new schema key without a sample here fails the first assertion.
describe('create-schema parity', () => {
  const VIDEO_SETTING_SAMPLES = {
    upscaleMethod: 'fal-seedvr2',
    upscaleTargetResolution: '1440p',
    renderPool: { mode: 'peers', peers: [{ peerId: '3f1c2b8e-9d4a-4f6b-8c2e-1a2b3c4d5e6f', modelId: 'peer-model' }] },
    backend: 'runway',
    modelId: 'local-model',
    draftResolution: '480p',
    finalResolution: '1080p',
    grokDuration: 10,
    falDuration: 7,
    falModelId: 'fal-model',
    falResolution: '720p',
    falEndFrameModelId: 'fal-end-model',
    falLipSyncResolution: '1080P',
    falLipSyncTranscription: false,
    falMusicModelId: 'fal-music-model',
    falMusicResolution: '480p',
    higgsfieldModelId: 'bytedance/seedance-2.5',
    higgsfieldDuration: 7,
    higgsfieldResolution: '720p',
    googleModelId: 'veo-3.1-generate-001',
    googleDuration: 8,
    googleResolution: '720p',
    vivixModelId: 'vivix-w1.2',
    vivixDuration: 6,
    vivixResolution: '1080p',
    runwayModelId: 'runway-model',
    runwayDuration: 5,
    runwayResolution: '1080p',
    generationMode: 'suppliedAudio',
    audioReactiveLora: 'style.safetensors',
    audioReactiveScale: 0.5,
  };

  const SCENE_SAMPLES = {
    label: 'Verse 1',
    sectionLabel: 'Verse',
    prompt: 'a wide shot',
    framePrompt: 'a frame',
    startSec: 1,
    endSec: 4,
    beatAligned: true,
    beatNeedsReview: true,
    pacingCut: true,
    loop: true,
    sectionIndex: 2,
    lyricText: 'line one',
    lyricAnchor: { cueId: 'lc-1', wordIndex: 0, wordCount: 2 },
    visualIntent: 'calm',
    voiceOverProposal: 'The light returns.',
    frameReferenceIds: ['ref-a', 'ref-b'],
    clipReferenceIds: ['ref-b'],
    omittedCatalogSubjectIds: ['character-example'],
    researchReferences: [{ id: 'mvr-research-r1', imageId: 'upload-r1.png', subject: 'Example Breed', pageUrl: 'https://example.com/r1' }],
    characterVariant: { ingredientId: 'cat-chr-x', age: 7 },
    camera: { move: 'slow-dolly-in' },
    visualLayer: 'still',
    stillMove: 'push',
    frameFit: 'fill',
    speedFps: 12,
    offsetFrames: 6,
    reverse: true,
    mirror: true,
    screenTravel: 'left',
    holdLastFrame: true,
    filmLook: { preset: 'vhs' },
    templateEffects: { grain: 0 },
    transitionIn: 'vhs-glitch',
    transitionOut: 'vhs-glitch',
    transitionInPlacement: { y: -30 },
    transitionOutPlacement: { x: 25, width: 50 },
    wipeIn: { style: 'iris', lengthSec: 0.5, color: '#ff00aa' },
    wipeOut: { style: 'push-left' },
    glitches: [{ atSec: 0.5, style: 'vhs-glitch' }],
    cutEffect: { style: 'dissolve' },
    clipLengthSec: 10,
    clipModelId: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
    imageEffect: 'end-fade',
    imageEffectSec: 2,
    imageTreatments: [{ imageId: 'photo-example.png', type: 'quartz', date: '1985-07-14', format: 'ymd', position: 'bottom-right', color: '#ff8528', size: 0.045, opacity: 0.88, intensity: 0.6 }],
    photoSequence: { enabled: true, imageIds: ['photo-example.png'], intervalFrames: 6, rate: 'frames' },
    cardText: 'Card',
    codeOverlay: true,
    codeClip: true,
    code: { files: ['scenes/s1/'], run: 'python quick.py s1', note: 'SEED changes the waves.' },
    cardColor: '#112233',
    textZone: 'upper-left',
    lyricRole: 'hook',
    lyricSize: 'large',
    shotMode: 'performance',
    performanceSpeaker: 'Singer',
    performanceStyle: 'music',
    coverage: 'sequence',
    sourceTake: { sceneId: 'mvs-source', offsetSec: 1.5 },
    panelId: 'panel-example-1',
    panelRev: 'abc123',
    panelArt: 'panel-art.png',
    setReference: { subjectId: 'set-example', greyboxShotId: 'wide' },
    preMusic: { durationSec: 3.5, clipVolume: 0.8, layers: [{ effect: 'play-button', atSec: 3, durationSec: null, volume: 1 }] },
    clipSound: { volume: 1.2, musicLevel: 0.4 },
  };

  it('stores every accepted video setting key on the project record', () => {
    const shape = musicVideoProjectCreateSchema.shape.videoSettings.unwrap().shape;
    expect(Object.keys(shape).sort()).toEqual(Object.keys(VIDEO_SETTING_SAMPLES).sort());
    const input = musicVideoProjectCreateSchema.parse({ name: 'Parity', videoSettings: VIDEO_SETTING_SAMPLES });
    const project = buildProjectRecord(input, { id: 'mv-parity', now: 'n' });
    expect(project.videoSettings).toMatchObject(VIDEO_SETTING_SAMPLES);
  });

  it('stores every accepted shot key on the scene', () => {
    const shape = musicVideoSceneCreateSchema.shape;
    expect(Object.keys(shape).sort()).toEqual(Object.keys(SCENE_SAMPLES).sort());
    const { project } = addScene(baseProject(), SCENE_SAMPLES);
    const scene = project.scenes[0];
    expect(scene).toMatchObject(SCENE_SAMPLES);
  });
});


it('round-trips lyric overlay visibility without choosing a renderer or changing lyric timing', () => {
  const input = musicVideoProjectCreateSchema.parse({ name: 'Example', lyricOverlayEnabled: false,
    lyricCues: [{ id: 'line', text: 'Example line', startSec: 1, endSec: 2 }] });
  const project = buildProjectRecord(input, { id: 'mv-example', now: '2026-01-01T00:00:00.000Z' });
  expect(project.lyricOverlayEnabled).toBe(false);
  expect(project.composition).toBeNull();
  const patch = musicVideoProjectUpdateSchema.parse({ lyricOverlayEnabled: true });
  const enabled = applyProjectPatch(project, patch);
  expect(enabled.lyricOverlayEnabled).toBe(true);
  expect(enabled.lyricCues).toEqual(project.lyricCues);
  expect(productionReviewBasis(enabled).storyboard).toBe(productionReviewBasis(project).storyboard);
  expect(productionReviewBasis(enabled).proof).not.toBe(productionReviewBasis(project).proof);
  expect(enabled.composition).toBeNull();
  expect(cloneProjectRecord(project, { id: 'mv-clone', now: '2026-01-02T00:00:00.000Z' }).lyricOverlayEnabled).toBe(false);
  expect(mergeProjectRecord(null, sanitizeProjectForSync(project)).next.lyricOverlayEnabled).toBe(false);
  expect(baseProject()).not.toHaveProperty('lyricOverlayEnabled');
  expect(() => musicVideoProjectUpdateSchema.parse({ lyricOverlayEnabled: 'false' })).toThrow();
});

describe('shots before the song', () => {
  it('merges playback neighbours on legacy boards with opening shots stored between song shots', () => {
    const original = { ...baseProject(), scenes: [
      { sceneId: 'song-a', startSec: 0, endSec: 4, order: 0 },
      { sceneId: 'a', startSec: 15, endSec: 17, order: 1, videoHistoryId: 'clip-a', preMusic: { durationSec: 2, layers: [{ effect: 'room-tone' }] } },
      { sceneId: 'song-b', startSec: 4, endSec: 8, order: 2 },
      { sceneId: 'b', startSec: null, endSec: null, order: 3, videoHistoryId: 'clip-b', preMusic: { durationSec: 3, layers: [{ trackId: 'track', atSec: 1 }] } },
    ] };
    const snapshot = structuredClone(original);
    const merged = mergeNextScene(original, 'a');
    expect(merged.project.scenes.map(scene => scene.sceneId)).toEqual(['song-a', 'a', 'song-b']);
    expect(merged.scene).toMatchObject({ sceneId: 'a', startSec: 15, endSec: 17, videoHistoryId: 'clip-a',
      preMusic: { durationSec: 5, layers: [{ effect: 'room-tone', durationSec: 2 }, { trackId: 'track', atSec: 3 }] } });
    expect(merged.scene.takes.map(take => take.assetId)).toEqual(['clip-a', 'clip-b']);
    expect(mergePreviousScene(original, 'song-b').scene).toMatchObject({ sceneId: 'song-b', startSec: 0, endSec: 8 });
    expect(() => mergePreviousScene(original, 'song-a')).toThrow(expect.objectContaining({ code: 'MUSIC_VIDEO_MERGE_PRE_MUSIC' }));
    const reordered = reorderScenes(original, ['song-a', 'b', 'song-b', 'a']);
    expect(reordered.scenes[3]).toMatchObject({ sceneId: 'a', preMusic: { durationSec: 2 }, startSec: 15, endSec: 17 });
    expect(original).toEqual(snapshot);
  });

  // Uniquely catches AI Plan "Replace" wiping a cold open it never plans, or a split introducing song timing.
  it('keeps the opening in front through a re-plan and splits it without moving song timing', () => {
    const { project: added, scene } = addScene(baseProject(), { startSec: 0, endSec: 4, prompt: 'Booth operator presses play' });
    const { project: marked, updated } = applySceneUpdate(added, scene.sceneId, { preMusic: { durationSec: 3, layers: [{ effect: 'play-button', atSec: 2.6 }] } });
    expect(updated.preMusic).toEqual({ durationSec: 3, clipVolume: null, layers: [{ effect: 'play-button', atSec: 2.6, durationSec: null, volume: 1 }] });
    const { project: replanned, scenes } = replaceScenes(marked, [{ startSec: 0, endSec: 6, prompt: 'Rink lights' }]);
    expect(replanned.scenes.map((s) => [s.sceneId === scene.sceneId, s.order, !!s.preMusic])).toEqual([[true, 0, true], [false, 1, false]]);
    expect(scenes.map((s) => s.prompt)).toEqual(['Rink lights']);
    const split = splitScene(replanned, scene.sceneId, { atSec: 1 });
    expect(split.scenes.map(piece => piece.preMusic.durationSec)).toEqual([1, 2]);
    expect(split.scenes[0]).toMatchObject({ sceneId: scene.sceneId, preMusic: { layers: [] } });
    expect(split.scenes[1]).toMatchObject({ startSec: null, endSec: null, preMusic: { layers: [{ effect: 'play-button', atSec: 1.6 }] } });
    expect(split.project.scenes[2]).toMatchObject({ sceneId: scenes[0].sceneId, startSec: 0, endSec: 6 });
    expect(() => reorderScenes(replanned, [scenes[0].sceneId, scene.sceneId]))
      .toThrow(expect.objectContaining({ code: 'MUSIC_VIDEO_REORDER_PRE_MUSIC' }));
    expect(() => mergeNextScene(replanned, scene.sceneId))
      .toThrow(expect.objectContaining({ code: 'MUSIC_VIDEO_MERGE_PRE_MUSIC' }));
    expect(() => mergePreviousScene(replanned, scenes[0].sceneId))
      .toThrow(expect.objectContaining({ code: 'MUSIC_VIDEO_MERGE_PRE_MUSIC' }));
    const { updated: back } = applySceneUpdate(replanned, scene.sceneId, { preMusic: null });
    expect(back.preMusic).toBeNull();
  });
});

it.each([
  { visualLayer: 'card', cardText: 'Interlude', cardColor: '#112233', textZone: 'upper-left' },
  { visualLayer: 'still', imageEffect: 'end-fade', imageEffectSec: 1, endImageId: 'end.png', filmLook: { preset: 'vhs' } },
])('retains $visualLayer rendering inputs on both sides of a split', (visual) => {
  const scene = { sceneId: 'original', order: 0, startSec: 0, endSec: 4, ...visual };
  const { scenes } = splitScene({ ...baseProject(), scenes: [scene] }, scene.sceneId, { atSec: 2 });
  expect(scenes).toHaveLength(2);
  expect(scenes[0]).toMatchObject(visual);
  expect(scenes[1]).toMatchObject(visual);
});

// Uniquely catches a cue-list edit leaving section markers on the wrong line (#14380).
describe('applyProjectPatch lyric marker remap', () => {
  it('keeps each marker on the cue it heads when cues are removed without a new marker list', () => {
    const cue = (id) => ({ id, text: `Line ${id}`, startSec: null, endSec: null });
    const project = { ...baseProject(), lyricCues: ['a', 'b', 'c', 'd'].map(cue), lyricMarkers: [
      { type: 'section', label: 'Verse 1', kind: 'verse', line: 0 },
      { type: 'section', label: 'Chorus', kind: 'chorus', line: 2 },
      { type: 'direction', label: 'Shouts', kind: 'shouted', line: 3 },
      { type: 'section', label: 'Outro', kind: 'outro', line: 4 },
    ] };
    const next = applyProjectPatch(project, { lyricCues: ['b', 'c', 'd'].map(cue) });
    expect(next.lyricMarkers.map((m) => [m.label, m.line])).toEqual([['Verse 1', 0], ['Chorus', 1], ['Shouts', 2], ['Outro', 3]]);
    const sent = [{ type: 'section', label: 'Bridge', kind: 'bridge', line: 1 }];
    expect(applyProjectPatch(project, { lyricCues: ['b'].map(cue), lyricMarkers: sent }).lyricMarkers).toEqual(sent);
  });
});

describe('applyProjectPatch unconfirmed lyric lines', () => {
  const words = (start) => [{ w: 'hi', startSec: start, endSec: start + 1, conf: 'matched' }];
  const cue = (id, start) => ({ id, text: 'hi', startSec: start, endSec: start + 1, words: words(start), unconfirmed: true });
  const project = () => ({ ...baseProject(), lyricCues: [cue('a', 1), cue('b', 5)] });
  it('keeps the mark through an unrelated save and clears it on Sounds right', () => {
    const kept = applyProjectPatch(project(), { lyricCues: [cue('a', 1), cue('b', 5)] });
    expect(kept.lyricCues.map((c) => c.unconfirmed)).toEqual([true, true]);
    const { unconfirmed: _cleared, ...confirmed } = cue('a', 1);
    const next = applyProjectPatch(project(), { lyricCues: [confirmed, cue('b', 5)] });
    expect(next.lyricCues.map((c) => c.unconfirmed)).toEqual([undefined, true]);
  });
  it('clears the mark on the line whose time, words or text the director edited', () => {
    const next = applyProjectPatch(project(), { lyricCues: [{ ...cue('a', 1), startSec: 1.5 }, cue('b', 5)] });
    expect(next.lyricCues.map((c) => c.unconfirmed)).toEqual([undefined, true]);
    const reworded = applyProjectPatch(project(), { lyricCues: [cue('a', 1), { ...cue('b', 5), words: words(5.2) }] });
    expect(reworded.lyricCues.map((c) => c.unconfirmed)).toEqual([true, undefined]);
  });
});

// Pins defaults, zero/inheritance across validated record writes, cloning and proof invalidation.
describe('layered template controls', () => {
  it('stamps restrained defaults on new projects, merges partial create overrides, keeps them in clones, and invalidates proof while preserving the film look', () => {
    expect(baseProject().templateEffects).toEqual(DEFAULT_NEW_PROJECT_TEMPLATE_EFFECTS);
    expect(buildProjectRecord({ name: 'Partial', templateEffects: { grain: 0.12 } }, { id: 'mv-p', now: 'n' }).templateEffects)
      .toEqual({ ...DEFAULT_NEW_PROJECT_TEMPLATE_EFFECTS, grain: 0.12 });
    expect(buildProjectRecord({ name: 'Legacy', templateEffects: null }, { id: 'mv-l', now: 'n' }).templateEffects).toBeNull();
    const settings = { beatReaction: 0, footagePush: 0, grain: 0, vignette: 0, stillMotion: 0 };
    const input = musicVideoProjectCreateSchema.parse({ name: 'Example', templateEffects: settings });
    let project = buildProjectRecord(input, { id: 'mv-example', now: 'n' });
    project = { ...project, filmLook: { preset: 'super8' }, scenes: [{ sceneId: 's', startSec: 0, endSec: 4 }] };
    expect(project.templateEffects).toEqual(settings);
    expect(cloneProjectRecord(project, {}, { id: 'mv-copy', now: 'n' }).templateEffects).toEqual(settings);
    const proof = productionReviewBasis(project).proof;
    const changed = applySceneUpdate(project, 's', { templateEffects: { beatReaction: 0.5, grain: null } }).project;
    expect(changed.scenes[0].templateEffects).toEqual({ beatReaction: 0.5 });
    expect(productionReviewBasis(changed).proof).not.toBe(proof);
    expect(changed.filmLook).toEqual(project.filmLook);
    const inherited = applySceneUpdate(changed, 's', { templateEffects: null }).project;
    expect(productionReviewBasis(inherited).proof).toBe(proof);
    const reset = applyProjectPatch(inherited, { templateEffects: null });
    expect(reset.templateEffects).toBeNull();
    expect(productionReviewBasis(reset).proof).not.toBe(proof);
    expect(musicVideoProjectUpdateSchema.safeParse({ templateEffects: { grain: 1.1 } }).success).toBe(false);
    expect(musicVideoSceneCreateSchema.safeParse({ templateEffects: { typo: 0 } }).success).toBe(false);
  });
});

// #16117: readers walk `project.scenes` by index, so the stored order is the time order.
describe('board time order', () => {
  const timeline = (project) => project.scenes.map((scene) => [scene.label, scene.startSec, scene.order]);
  const inTimeOrder = (project) => project.scenes.every((scene, i) => scene.order === i
    && (i === 0 || (project.scenes[i - 1].startSec ?? Infinity) <= (scene.startSec ?? Infinity)));
  const board = () => addScenes(baseProject(), [
    { label: 'A', startSec: 0, endSec: 2 },
    { label: 'B', startSec: 2, endSec: 4 },
    { label: 'C', startSec: 4, endSec: 6 },
  ]);

  // Uniquely catches a retime that leaves the shot at its old index after a reorder moved shots between slots.
  it('keeps the board in time order through a retime after a reorder and a reorder after a retime', () => {
    const { project, scenes: [a, b, c] } = board();
    const reordered = reorderScenes(project, [c.sceneId, a.sceneId, b.sceneId]);
    expect(inTimeOrder(reordered)).toBe(true);
    const retimed = applySceneUpdate(reordered, c.sceneId, { startSec: 7, endSec: 8 }).project;
    expect(retimed.scenes.map((scene) => scene.sceneId)).toEqual([a.sceneId, b.sceneId, c.sceneId]);
    expect(inTimeOrder(retimed)).toBe(true);
    const again = reorderScenes(retimed, [b.sceneId, a.sceneId, c.sceneId]);
    expect(inTimeOrder(again)).toBe(true);
    expect(again.scenes.map((scene) => scene.startSec)).toEqual([2, 4, 7]);
  });

  // Uniquely catches a new mid-song shot appended at the end of the board.
  it('adds a shot with a mid-timeline start at its time', () => {
    const { project } = addScenes(baseProject(), [{ label: 'A', startSec: 0, endSec: 2 }, { label: 'C', startSec: 4, endSec: 6 }]);
    const { project: next, scene } = addScene(project, { label: 'B', startSec: 2, endSec: 4 });
    expect(timeline(next)).toEqual([['A', 0, 0], ['B', 2, 1], ['C', 4, 2]]);
    expect(scene.order).toBe(1);
  });

  // Uniquely catches the one-time repair changing a shot's content or staling a review that held.
  it('repairs a board stored out of order without changing its shots, its updatedAt or its approvals', () => {
    const { project: built } = board();
    const shuffled = { ...built, scenes: [built.scenes[2], built.scenes[0], built.scenes[1]].map((scene, order) => ({
      ...scene, order, referenceImageId: `img-${scene.label}`, videoHistoryId: `clip-${scene.label}` })) };
    const excerpt = { id: 'ex-1', filename: 'proof.mp4', status: 'complete' };
    const unreviewed = { ...shuffled, excerpts: [excerpt], treatment: { basis: treatmentBasis(shuffled) }, productionReview: { proof: { excerptId: excerpt.id } } };
    const basis = productionReviewBasis(unreviewed);
    const project = { ...unreviewed,
      productionReview: {
        proof: { excerptId: excerpt.id, basis: basis.proof },
        approvals: {
          storyboard: { stage: 'storyboard', basis: basis.storyboard, shotsBasis: basis.storyboardShots,
            values: { 'scene 1 prompt': { sceneId: shuffled.scenes[0].sceneId } } },
          proof: { stage: 'proof', basis: canonicalSnapshotChecksum({ basis: basis.proof, excerptId: excerpt.id, filename: excerpt.filename }) },
          art: { stage: 'art', basis: 'unchanged' },
        },
      } };
    const repaired = afterLoad(project);
    expect(timeline(repaired)).toEqual([['A', 0, 0], ['B', 2, 1], ['C', 4, 2]]);
    const byId = new Map(project.scenes.map((scene) => [scene.sceneId, scene]));
    for (const scene of repaired.scenes) {
      const { order: _was, ...before } = byId.get(scene.sceneId);
      const { order: _now, ...after } = scene;
      expect(after).toEqual(before);
    }
    expect(repaired.updatedAt).toBe(project.updatedAt);
    const now = productionReviewBasis(repaired);
    const approvals = repaired.productionReview.approvals;
    expect(approvals.storyboard).toMatchObject({ basis: now.storyboard, shotsBasis: now.storyboardShots,
      values: { 'scene 3 prompt': { sceneId: project.scenes[0].sceneId } } });
    expect(repaired.productionReview.proof.basis).toBe(now.proof);
    expect(approvals.proof.basis).toBe(canonicalSnapshotChecksum({ basis: now.proof, excerptId: excerpt.id, filename: excerpt.filename }));
    expect(approvals.art).toEqual(project.productionReview.approvals.art);
    expect(repaired.treatment.basis).toEqual(treatmentBasis(repaired));
    expect(afterLoad(repaired)).toBe(repaired);
  });

  // Uniquely catches the repair blessing an approval that was already stale.
  it('leaves a stale approval stale', () => {
    const { project: built } = board();
    const project = { ...built, scenes: [...built.scenes].reverse(),
      productionReview: { approvals: { storyboard: { stage: 'storyboard', basis: 'old', shotsBasis: 'old' } } } };
    expect(afterLoad(project).productionReview.approvals.storyboard).toEqual({ stage: 'storyboard', basis: 'old', shotsBasis: 'old' });
  });
});

describe('beforeSave frame cast re-stamp (#16375)', () => {
  it('rewrites an accepted legacy frameCast stamp to the canonical value on write', () => {
    const subjects = [{ id: 'subj-a', kind: 'character', name: 'Ada', ingredientId: 'cat-chr-a' },
      { id: 'subj-p', kind: 'place', name: 'Harbor', ingredientId: 'cat-plc' }];
    const scene = { sceneId: 's1', shotSheet: { characters: ['Ada'] }, frameReferenceIds: ['mvr-linked-0000000000000001'], takes: [] };
    const project = { id: 'mv-synthetic', concept: { subjects }, scenes: [scene] };
    const legacy = canonicalSnapshotChecksum({ names: ['Ada'], ids: ['cat-chr-a', 'cat-plc'] });
    const take = { kind: 'image', assetId: 'a.png', frameDependencies: { version: 1, references: [
      { role: 'frameCast', sceneId: 's1', assetId: 'start', revision: legacy }] } };
    const saved = beforeSave({ ...project, scenes: [{ ...scene, takes: [take] }] });
    const revision = saved.scenes[0].takes[0].frameDependencies.references[0].revision;
    expect(revision).not.toBe(legacy);
    expect(revision).toBe(canonicalSnapshotChecksum({ names: ['Ada'], ids: ['cat-chr-a'] }));
    expect(beforeSave(saved)).toBe(saved);
  });
});


it('does not let a peer change the local trust decision or replace imported source', () => {
  const local = { id: 'mv-example', updatedAt: '2020-01-01T00:00:00.000Z', importedCodeInert: true,
    bundleImport: { requiresCodeTrust: true }, composition: { mode: 'code', codeVideo: { sections: [{ id: 's', source: 'local' }] } } };
  const remote = { ...local, importedCodeInert: false, updatedAt: '2021-01-01T00:00:00.000Z', composition: { mode: 'code', codeVideo: { sections: [{ id: 's', source: 'remote' }] } } };
  const result = mergeProjectRecord(local, remote);
  expect(result.next.importedCodeInert).toBe(true);
  expect(result.next.composition.codeVideo).toEqual(local.composition.codeVideo);
  const trusted = { ...local }; delete trusted.importedCodeInert;
  expect(mergeProjectRecord(trusted, { ...remote, importedCodeInert: true }).next.importedCodeInert).toBeUndefined();
});

describe('a shot that returns to another shot\'s clip', () => {
  const shot = (sceneId, startSec, endSec, extra = {}) => ({ sceneId, order: 0, label: sceneId, prompt: '', startSec, endSec, sectionIndex: 0, referenceImageId: null, videoHistoryId: null, takes: [], ...extra });
  const board = () => ({ id: 'mv-return', scenes: [
    shot('source', 0, 4, { videoHistoryId: 'long-clip', referenceImageId: 'long-still.png' }),
    shot('between', 4, 8, { videoHistoryId: 'other-clip' }),
    shot('return', 8, 12, { sourceTake: { sceneId: 'source' } }),
  ].map((scene, order) => ({ ...scene, order })) });
  const back = (project) => project.scenes.find((scene) => scene.sceneId === 'return');

  it.each([
    ['deleted', (project) => removeScene(project, 'source')],
    ['merged away', (project) => mergePreviousScene(project, 'between').project],
    ['re-planned away', (project) => replaceScenes(project, [{ prompt: 'new', startSec: 0, endSec: 8 }, { prompt: 'same', startSec: 8, endSec: 12 }]).project],
  ])('keeps the part of the clip it played when that shot is %s', (_name, edit) => {
    const next = back(edit(board()));
    expect(next).toMatchObject({ videoHistoryId: 'long-clip', referenceImageId: 'long-still.png', offsetFrames: 8 * 24 });
    expect(next).not.toHaveProperty('sourceTake');
    expect(next.takes.map((take) => take.assetId).sort()).toEqual(['long-clip', 'long-still.png']);
  });

  it('splits an opening return at its own in-point and keeps both windows when the source is removed', () => {
    const source = shot('src', null, null, { preMusic: { durationSec: 3 }, videoHistoryId: 'source-clip' });
    const later = shot('return', null, null, { order: 1, preMusic: { durationSec: 5 }, sourceTake: { sceneId: 'src', offsetSec: 1.25 } });
    const split = splitScene({ scenes: [source, later] }, 'return', { atSec: 5 });
    expect(split.scenes.map(scene => scene.sourceTake.offsetSec)).toEqual([1.25, 3.25]);
    const rejoined = mergePreviousScene(split.project, split.scenes[1].sceneId);
    expect(rejoined.scene).toMatchObject({ sourceTake: later.sourceTake, preMusic: { durationSec: 5 } });
    const removed = removeScene(split.project, 'src');
    expect(removed.scenes.map(scene => [scene.videoHistoryId, scene.offsetFrames])).toEqual([['source-clip', 30], ['source-clip', 78]]);
  });

  it('keeps its link when the clip\'s shot stays', () => {
    expect(back(removeScene(board(), 'between')).sourceTake).toEqual({ sceneId: 'source' });
  });

  it('follows the clip\'s shot into a new version, with its previz cut, repair pin and making-of items', () => {
    const source = { ...board(), name: 'Return', takeRepairPins: { source: { shotId: 'source', revision: 'r1' } },
      previz: { cuts: [{ id: 'cut-1', sceneId: 'between' }, { id: 'cut-2', sceneId: null }], tracks: [] },
      makingOfStory: { version: 1, items: [{ id: 'item-1', sceneId: 'between' }, { id: 'item-2', sceneId: null }], posts: [] } };
    const clone = cloneProjectRecord(source, { id: 'mv-next', now: '2026-01-01T00:00:00.000Z' });
    const [first, middle, last] = clone.scenes;
    expect(last.sourceTake).toEqual({ sceneId: first.sceneId });
    expect(clone.previz.cuts.map((cut) => cut.sceneId)).toEqual([middle.sceneId, null]);
    expect(clone.makingOfStory.items.map((item) => item.sceneId)).toEqual([middle.sceneId, null]);
    expect(clone.takeRepairPins).toEqual({ [first.sceneId]: { shotId: first.sceneId, revision: 'r1' } });
    expect(cloneProjectRecord(source, { id: 'mv-clean', now: '2026-01-01T00:00:00.000Z', includeGeneratedMedia: false }).takeRepairPins).toEqual({});
  });
});

describe('a cut set by hand', () => {
  const timed = (scenes) => ({ id: 'mv-cut', scenes: scenes.map(([startSec, endSec], order) => ({ sceneId: `s${order}`, order, label: '', prompt: '', startSec, endSec, takes: [] })) });
  // Each clip runs 8 seconds, longer than the shots.
  const rendered = (project) => beatSnapClips(project.scenes.map(({ sceneId }) => ({ sceneId, inSec: 0, outSec: 8, duration: 8 })), [], { scenes: project.scenes }).map((clip) => clip.duration);

  it('is the length the final render plays, not the whole clip', () => {
    expect(rendered(applySceneUpdate(timed([[0, 8], [8, 16]]), 's0', { endSec: 6 }).project)).toEqual([6, 8]);
    expect(rendered(splitScene(timed([[0, 8], [8, 16]]), 's0', { atSec: 3 }).project)).toEqual([3, 5, 8]);
  });

  it('stays unmarked when only its text changes or a timeline drag says how it was placed', () => {
    expect(applySceneUpdate(timed([[0, 8]]), 's0', { prompt: 'new' }).updated).not.toHaveProperty('pacingCut');
    expect(applySceneUpdate(timed([[0, 8]]), 's0', { endSec: 6, beatAligned: false }).updated).not.toHaveProperty('pacingCut');
  });
});

describe('effects on a cut', () => {
  const shot = (sceneId, startSec, endSec, extra) => ({ sceneId, order: 0, label: '', prompt: '', startSec, endSec, takes: [], ...extra });
  const effects = (project) => project.scenes.map(({ transitionIn, wipeIn, wipeOut, cutEffect, glitches }) => ({ transitionIn, wipeIn: wipeIn?.style, wipeOut: wipeOut?.style, cutEffect: cutEffect === null ? null : cutEffect?.style, glitches: glitches?.map((g) => g.atSec) }));
  const none = { transitionIn: undefined, wipeIn: undefined, wipeOut: undefined, cutEffect: undefined, glitches: undefined };

  it('restarts whole-shot tuning on each piece and keeps it once after rejoining', () => {
    const signal = { atSec: 5, style: 'signal-tune', wholeShot: true, tuning: { position: 28 } };
    const { project: board } = applySceneUpdate({ scenes: [shot('a', 10, 18)] }, 'a', { glitches: [signal] });
    const split = splitScene(board, 'a', { atSec: 14 }).project;
    expect(split.scenes.map(scene => scene.glitches)).toEqual([[signal], [signal]]);
    expect(mergeNextScene(split, 'a').project.scenes[0].glitches).toEqual([signal]);
    expect(mergePreviousScene(split, split.scenes[1].sceneId).project.scenes[0].glitches).toEqual([signal]);
  });

  it('leaves a camera treatment off after splitting a shot with an override', () => {
    const shotSheet = { cameraId: 'camera-1' };
    for (const glitches of [null, [{ atSec: 6, style: 'shutter' }]]) {
      const board = { scenes: [shot('a', 10, 18, { shotSheet, glitches })] };
      const { project } = splitScene(board, 'a', { atSec: 14 });
      expect(project.scenes[0]).toMatchObject({ shotSheet, glitches: null });
    }
  });

  it('stay on their cut when the shot is split', () => {
    const board = { scenes: [shot('a', 10, 18, { wipeIn: { style: 'iris' }, wipeOut: { style: 'heart' }, glitches: [{ atSec: 1, style: 'vhs-glitch' }, { atSec: 6, style: 'vhs-glitch' }] })] };
    expect(effects(splitScene(board, 'a', { atSec: 14 }).project)).toEqual([{ ...none, wipeIn: 'iris', glitches: [1] }, { ...none, wipeOut: 'heart', glitches: [2] }]);
  });

  it('keep a dissolve planned on the storyboard on the last piece only', () => {
    const board = { scenes: [shot('a', 0, 8)], productionReview: { draft: { storyboard: [{ id: 'row-a', sceneId: 'a', action: '', staging: '', camera: '', transition: 'Dissolve to the street', lyricCueIds: [] }] } } };
    expect(effects(splitScene(board, 'a', { atSec: 4 }).project)).toEqual([{ ...none, cutEffect: null }, { ...none, cutEffect: 'dissolve' }]);
  });

  it.each([['next', (board) => mergeNextScene(board, 'a')], ['previous', (board) => mergePreviousScene(board, 'b')]])('keep the outer cuts when a shot is merged with the %s one', (_name, merge) => {
    const board = { scenes: [
      shot('a', 0, 4, { transitionIn: 'vhs-glitch', wipeOut: { style: 'star' }, glitches: [{ atSec: 1, style: 'vhs-glitch' }] }),
      shot('b', 4, 8, { wipeIn: { style: 'iris' }, cutEffect: { style: 'fade-black' }, glitches: [{ atSec: 1, style: 'vhs-glitch' }] }),
    ] };
    expect(effects(merge(board).project)).toEqual([{ ...none, transitionIn: 'vhs-glitch', cutEffect: 'fade-black', glitches: [1, 5] }]);
  });
});
