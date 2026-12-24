import { describe, expect, it } from 'vitest';
import {
  FABLELOOM_AUDIO_TARGETS,
  FABLELOOM_HOLD_ROTATION_MODES,
  FABLELOOM_PLAYBACK_MODES,
  FABLELOOM_PROTAGONIST_PRESENCE,
  asFableLoomPlaybackMode,
  inspectEpisodeProductionReadiness,
  inspectNodeProductionReadiness,
  isAssetSafeForLiveVoice,
  isFableLoomPlaybackMode,
  resolvePlaybackPhaseAsset,
  resolveFableLoomProtagonistPresence,
  sanitizeAudioInterval,
  sanitizeInteractionWindow,
  sanitizePlaybackAssets,
  sanitizeVisualConditioning,
  validateAudioOccupancy,
  evaluateFableLoomLiveInput,
} from './fableLoomPlayback.js';
import { liveInputAllowed } from '../../services/fableLoom/static-player/runtime.js';
import { analyzeEpisodeContinuity } from './fableLoomContinuity.js';
import { buildEpisodeProductionPlan } from './fableLoomProduction.js';
import { FABLELOOM_PARTICIPATION_MODES } from './fableLoomParticipation.js';

describe('FableLoom playback modes and vocabulary', () => {
  it('recognizes the persisted vocabulary and defaults old or invalid nodes to decisions', () => {
    expect(FABLELOOM_PLAYBACK_MODES).toEqual(['cut', 'decision']);
    expect(isFableLoomPlaybackMode('cut')).toBe(true);
    expect(isFableLoomPlaybackMode('loop')).toBe(false);
    expect(asFableLoomPlaybackMode('cut')).toBe('cut');
    expect(asFableLoomPlaybackMode(undefined)).toBe('decision');
    expect(asFableLoomPlaybackMode('loop')).toBe('decision');
  });

  it('exposes protagonist presence, audio targets, and hold rotation modes', () => {
    expect(FABLELOOM_PROTAGONIST_PRESENCE).toEqual(['offscreen', 'onscreen']);
    expect(FABLELOOM_AUDIO_TARGETS).toEqual(['host', 'audience']);
    expect(FABLELOOM_HOLD_ROTATION_MODES).toEqual(['deterministic', 'shuffle', 'sequential']);
  });

  it('defaults helper connected decisions off-screen while keeping other canonical scenes visible', () => {
    const loom = { participationMode: 'helper', protagonistCharacterId: 'char-elena' };
    expect(resolveFableLoomProtagonistPresence({
      playbackMode: 'decision', audienceConnection: 'connected',
    }, loom)).toBe('offscreen');
    expect(resolveFableLoomProtagonistPresence({
      playbackMode: 'cut', audienceConnection: 'disconnected',
    }, loom)).toBe('onscreen');
    expect(resolveFableLoomProtagonistPresence({
      playbackMode: 'decision', audienceConnection: 'connected', protagonistPresence: 'onscreen',
    }, loom)).toBe('onscreen');
    // An ending waits for nobody, whatever mode it was saved with.
    expect(resolveFableLoomProtagonistPresence({
      playbackMode: 'decision', audienceConnection: 'connected', isEnding: true,
    }, loom)).toBe('onscreen');
  });
});

describe('FableLoom audio occupancy and validation', () => {
  it('sanitizes audio intervals', () => {
    expect(sanitizeAudioInterval(null)).toBeNull();
    expect(sanitizeAudioInterval({ startMs: 100, endMs: 500, characterId: 'char-1' })).toEqual({
      startMs: 100,
      endMs: 500,
      characterId: 'char-1',
    });
    expect(sanitizeAudioInterval({ startMs: 200, endMs: 100, blocking: true, name: 'gunshot' })).toEqual({
      startMs: 200,
      endMs: 200,
      blocking: true,
      name: 'gunshot',
    });
  });

  it('validates safeForLiveVoice strictly: dialogue prevents live voice', () => {
    const manifestWithDialogue = validateAudioOccupancy({
      durationMs: 8000,
      characterDialogue: [{ startMs: 1000, endMs: 3000, characterId: 'char-1' }],
      music: [{ startMs: 0, endMs: 8000 }],
      safeForLiveVoice: true, // author attempted to mark true
    });
    expect(manifestWithDialogue.safeForLiveVoice).toBe(false);
    expect(isAssetSafeForLiveVoice(manifestWithDialogue)).toBe(false);
  });

  it('validates safeForLiveVoice strictly: author-marked blocking effects prevent live voice', () => {
    const manifestWithBlocking = validateAudioOccupancy({
      durationMs: 6000,
      effects: [{ startMs: 500, endMs: 1500, blocking: true, name: 'explosion' }],
      music: [{ startMs: 0, endMs: 6000 }],
    });
    expect(manifestWithBlocking.safeForLiveVoice).toBe(false);
  });

  it('treats clipped audio as unsafe even when the source marked it safe', () => {
    const clipped = validateAudioOccupancy({
      durationMs: 4000,
      clippingDetected: true,
      peakDb: 1.2,
      safeForLiveVoice: true,
    });

    expect(clipped.clipping).toBe(true);
    expect(clipped.peakDb).toBe(1.2);
    expect(clipped.safeForLiveVoice).toBe(false);
  });

  it('allows live voice when only music / non-blocking ambience is present', () => {
    const safeManifest = validateAudioOccupancy({
      durationMs: 8000,
      music: [{ startMs: 0, endMs: 8000 }],
      effects: [{ startMs: 200, endMs: 400, blocking: false, name: 'wind' }],
    });
    expect(safeManifest.safeForLiveVoice).toBe(true);
    expect(isAssetSafeForLiveVoice(safeManifest)).toBe(true);
  });

});

describe('FableLoom playbackAssets and interactionWindow sanitizers', () => {
  it('sanitizes playbackAssets with safe video IDs and occupancy', () => {
    expect(sanitizePlaybackAssets(null)).toBeNull();
    expect(sanitizePlaybackAssets({})).toBeNull();

    const sanitized = sanitizePlaybackAssets({
      entryVideoHistoryId: 'vid-entry-1',
      holdLoopVideoHistoryIds: ['vid-hold-1', 'vid-hold-2', 'invalid / id!'],
      exitByTransition: {
        'tr-1': 'vid-exit-1',
        'tr-2': 'invalid / id!',
      },
      audioOccupancy: {
        'vid-hold-1': {
          durationMs: 5000,
          music: [{ startMs: 0, endMs: 5000 }],
        },
      },
    });

    expect(sanitized.entryVideoHistoryId).toBe('vid-entry-1');
    expect(sanitized.holdLoopVideoHistoryIds).toEqual(['vid-hold-1', 'vid-hold-2']);
    expect(sanitized.exitByTransition).toEqual({ 'tr-1': 'vid-exit-1' });
    expect(sanitized.audioOccupancy['vid-hold-1'].safeForLiveVoice).toBe(true);
  });

  it('retains one sanitized visual-conditioning manifest per rendered clip', () => {
    const manifest = {
      version: 1,
      compilerVersion: 'visual-v1',
      status: 'locked',
      capability: {
        kind: 'image',
        backend: 'local',
        modelId: 'image-model',
        modelRevision: 'revision-1',
      },
      bindings: { inferred: false, characterAppearances: [] },
      assets: [{ role: 'environment', bindingId: 'place-1', required: true, filename: 'environment.png', path: '/private/input.png' }],
      adapters: [],
      omitted: [],
      warnings: [],
      compiledPrompt: 'A quiet example courtyard.',
      compiledNegativePrompt: '',
      referenceImageStrengths: [1],
      render: {
        provider: 'local',
        modelId: 'image-model',
        modelRevision: 'revision-1',
        parameters: {
          width: 1024,
          initImagePath: '/private/input.png',
          secret: 'must-not-persist',
        },
      },
    };

    expect(sanitizeVisualConditioning(manifest)).toMatchObject({
      version: 1,
      capability: { modelRevision: 'revision-1' },
      compiledNegativePrompt: '',
      render: { parameters: { width: 1024 } },
    });
    expect(JSON.stringify(sanitizeVisualConditioning(manifest))).not.toContain('/private/');
    expect(sanitizeVisualConditioning(manifest).render.parameters.initImagePath).toBeUndefined();
    expect(sanitizeVisualConditioning(manifest).render.parameters.secret).toBeUndefined();

    const sanitized = sanitizePlaybackAssets({
      entryVideoHistoryId: 'vid-entry',
      visualConditioningByAsset: {
        'vid-entry': manifest,
        '../unsafe': manifest,
      },
    });
    expect(sanitized.visualConditioningByAsset).toHaveProperty('vid-entry');
    expect(sanitized.visualConditioningByAsset['vid-entry'])
      .toMatchObject({ capability: { modelRevision: 'revision-1' } });
    expect(sanitized.visualConditioningByAsset).not.toHaveProperty('../unsafe');
  });

  it('sanitizes interactionWindow with defaults and clamped duck dB', () => {
    expect(sanitizeInteractionWindow(null)).toBeNull();

    const sanitized = sanitizeInteractionWindow({
      enabled: true,
      protagonistCharacterId: 'char-elena',
      protagonistPresence: 'offscreen',
      audioTarget: 'host',
      ambientDuckDb: -12,
      holdLoopRotation: 'shuffle',
    });

    expect(sanitized).toEqual({
      enabled: true,
      protagonistCharacterId: 'char-elena',
      protagonistPresence: 'offscreen',
      audioTarget: 'host',
      ambientDuckDb: -12,
      holdLoopRotation: 'shuffle',
    });

    const clamped = sanitizeInteractionWindow({
      enabled: true,
      ambientDuckDb: -100, // beyond min -60
      protagonistPresence: 'invalid',
    });
    expect(clamped.ambientDuckDb).toBe(-60);
    expect(clamped.protagonistPresence).toBe('offscreen');
  });
});

describe('resolvePlaybackPhaseAsset', () => {
  it('resolves legacy node with videoHistoryId seamlessly across phases', () => {
    const legacyNode = {
      id: 'node-legacy',
      videoHistoryId: 'vid-legacy-1',
    };

    const entry = resolvePlaybackPhaseAsset({ node: legacyNode, phase: 'entry' });
    expect(entry.videoHistoryId).toBe('vid-legacy-1');
    expect(entry.phase).toBe('entry');

    const hold = resolvePlaybackPhaseAsset({ node: legacyNode, phase: 'hold' });
    expect(hold.videoHistoryId).toBe('vid-legacy-1');
    expect(hold.phase).toBe('hold');
    expect(hold.safeForLiveVoice).toBe(true);
  });

  it('resolves production playbackAssets for entry, hold rotation, and exit clips', () => {
    const prodNode = {
      id: 'node-prod',
      playbackAssets: {
        entryVideoHistoryId: 'vid-entry',
        holdLoopVideoHistoryIds: ['vid-hold-a', 'vid-hold-b'],
        exitByTransition: {
          'tr-left': 'vid-exit-left',
          'tr-right': 'vid-exit-right',
        },
        audioOccupancy: {
          'vid-hold-a': {
            durationMs: 6000,
            music: [{ startMs: 0, endMs: 6000 }],
          },
          'vid-hold-b': {
            durationMs: 6000,
            characterDialogue: [{ startMs: 1000, endMs: 2000 }],
          },
        },
      },
      interactionWindow: {
        enabled: true,
        holdLoopRotation: 'sequential',
      },
    };

    // Phase 1: Entry
    const entry = resolvePlaybackPhaseAsset({ node: prodNode, phase: 'entry' });
    expect(entry.videoHistoryId).toBe('vid-entry');
    expect(entry.isEntry).toBe(true);

    // Phase 2: Hold rotation (index 0 -> hold-a)
    const hold0 = resolvePlaybackPhaseAsset({ node: prodNode, phase: 'hold', activeHoldIndex: 0 });
    expect(hold0.videoHistoryId).toBe('vid-hold-a');
    expect(hold0.safeForLiveVoice).toBe(true);

    // Phase 2: Hold rotation (index 1 -> hold-b)
    const hold1 = resolvePlaybackPhaseAsset({ node: prodNode, phase: 'hold', activeHoldIndex: 1 });
    expect(hold1.videoHistoryId).toBe('vid-hold-b');
    expect(hold1.safeForLiveVoice).toBe(false); // contains dialogue

    // Phase 3: Exit transition clip
    const exitLeft = resolvePlaybackPhaseAsset({ node: prodNode, phase: 'exit', transitionId: 'tr-left' });
    expect(exitLeft.videoHistoryId).toBe('vid-exit-left');
    expect(exitLeft.isExit).toBe(true);

    // Phase 4: Ended
    const ended = resolvePlaybackPhaseAsset({ node: prodNode, phase: 'ended' });
    expect(ended.videoHistoryId).toBeNull();
  });
});

describe('inspectNodeProductionReadiness & inspectEpisodeProductionReadiness', () => {
  const universe = {
    characters: [{ id: 'char-maya', name: 'Maya' }],
  };

  it('detects unsafe hold asset containing character dialogue', () => {
    const node = {
      id: 'node-1',
      playbackAssets: {
        holdLoopVideoHistoryIds: ['vid-hold-bad'],
        audioOccupancy: {
          'vid-hold-bad': {
            characterDialogue: [{ startMs: 0, endMs: 1000, characterId: 'char-maya' }],
          },
        },
      },
      interactionWindow: {
        enabled: true,
        protagonistCharacterId: 'char-maya',
        protagonistPresence: 'offscreen',
      },
    };

    const res = inspectNodeProductionReadiness(node, { universe });
    expect(res.ready).toBe(false);
    expect(res.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'HOLD_ASSET_HAS_DIALOGUE',
        severity: 'error',
      }),
    ]));
  });

  it('detects missing protagonist character and interaction on ending', () => {
    const node = {
      id: 'node-ending',
      isEnding: true,
      interactionWindow: {
        enabled: true,
        protagonistCharacterId: null,
      },
    };

    const res = inspectNodeProductionReadiness(node, { universe });
    expect(res.ready).toBe(false);
    expect(res.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'INTERACTION_ON_ENDING', severity: 'error' }),
      expect.objectContaining({ code: 'MISSING_PROTAGONIST_CHARACTER', severity: 'error' }),
    ]));
  });

  it('refuses a hold loop with a blocking sound effect only for live conversation, as the continuity review does', () => {
    const severities = (enabled) => {
      const node = {
        id: 'talk', transitions: [],
        interactionWindow: { enabled, protagonistCharacterId: 'char-1' },
        playbackAssets: {
          holdLoopVideoHistoryIds: ['loop'],
          audioOccupancy: { loop: { effects: [{ startMs: 0, endMs: 500, blocking: true }] } },
        },
      };
      return [
        ...inspectNodeProductionReadiness(node).findings,
        ...analyzeEpisodeContinuity({ episode: { id: 'ep', startNodeId: 'talk', nodes: [node] } }).findings,
      ].filter(({ code }) => code.endsWith('_HAS_BLOCKING_EFFECTS')).map(({ severity }) => severity);
    };

    expect(severities(true)).toEqual(['error', 'error']);
    expect(severities(false)).toEqual(['warning', 'warning']);
  });

  it('refuses live conversation in an automatic cut, as the continuity review does', () => {
    const node = { id: 'cut', playbackMode: 'cut', interactionWindow: { enabled: true, protagonistCharacterId: 'char-1' } };

    expect(inspectNodeProductionReadiness(node).findings)
      .toContainEqual(expect.objectContaining({ code: 'INTERACTION_ON_CUT', severity: 'error' }));
    expect(analyzeEpisodeContinuity({ episode: { id: 'ep', startNodeId: 'cut', nodes: [node] } }).findings)
      .toContainEqual(expect.objectContaining({ code: 'INTERACTION_ON_ENDING_OR_CUT', severity: 'error' }));
  });

  it.each(['protagonist', 'helper'])('refuses live conversation where hosted play accepts no answers, in a %s story', (participationMode) => {
    const loom = { participationMode, protagonistCharacterId: 'char-1' };
    const check = (audienceConnection) => {
      const node = { id: 'choice', playbackMode: 'decision', audienceConnection, interactionWindow: { enabled: true, protagonistPresence: 'offscreen' } };
      return [
        evaluateFableLoomLiveInput({ node, phase: 'hold', participationMode }).allowed,
        inspectNodeProductionReadiness(node, { loom }).findings.some(({ code }) => code === 'DISCONNECTED_INTERACTION'),
        analyzeEpisodeContinuity({ loom, episode: { id: 'ep', startNodeId: 'choice', nodes: [node] } }).findings
          .some(({ code, severity }) => code === 'DISCONNECTED_INTERACTION_CHANNEL' && severity === 'error'),
      ];
    };
    expect(check('disconnected')).toEqual([false, true, true]);
    expect(check('connected')).toEqual([true, false, false]);
  });

  // Catches a scene setting that play always refuses and neither check reports.
  it('fails exactly the live scenes in which hosted play never accepts an answer', () => {
    const either = (first, second) => [first, second];
    const scenes = either('decision', 'cut').flatMap((playbackMode) => either('connected', 'disconnected')
      .flatMap((audienceConnection) => either('offscreen', 'onscreen').flatMap((scenePresence) => either('offscreen', 'onscreen')
        .flatMap((windowPresence) => either(true, false).map((isEnding) => ({
          id: 'talk', transitions: [], playbackMode, audienceConnection, isEnding, protagonistPresence: scenePresence,
          interactionWindow: { enabled: true, protagonistPresence: windowPresence },
        }))))));
    const universe = { id: 'universe-1', characters: [{ id: 'char-1', name: 'Maya', voiceId: 'kokoro:example' }] };
    for (const participationMode of FABLELOOM_PARTICIPATION_MODES) {
      const loom = { participationMode, protagonistCharacterId: 'char-1' };
      for (const node of scenes) {
        const { allowed } = evaluateFableLoomLiveInput({ node, phase: 'hold', participationMode });
        const label = JSON.stringify([participationMode, node]);
        expect(inspectNodeProductionReadiness(node, { loom, universe }).ready, label).toBe(allowed);
        expect(analyzeEpisodeContinuity({ loom, universe, episode: { id: 'ep', startNodeId: 'talk', nodes: [node] } }).passed, label).toBe(allowed);
      }
    }
  });

  it('refuses a live scene whose Universe is gone, and stays quiet while the scene editor still loads it', () => {
    const node = { id: 'talk', title: 'Talk', prose: 'A radio.', transitions: [], audienceConnection: 'connected', interactionWindow: { enabled: true } };
    const loom = { participationMode: 'helper', protagonistCharacterId: 'char-1' };
    const episode = { id: 'ep', startNodeId: 'talk', nodes: [node] };
    const errors = (options) => inspectNodeProductionReadiness(node, { loom, ...options }).findings
      .filter(({ severity }) => severity === 'error').map(({ code }) => code);
    expect(errors({ voiceProfiles: [] })).toEqual(['PROTAGONIST_NOT_IN_UNIVERSE']);
    expect(errors({})).toEqual([]);
    expect(buildEpisodeProductionPlan({ loom, episode }).blockedAssetsCount).toBeGreaterThan(0);
    expect(analyzeEpisodeContinuity({ loom, episode }).findings).toContainEqual(expect.objectContaining({ code: 'LIVE_CHARACTER_UNRESOLVED' }));
  });

  it('warns about a scene that offers answers which play refuses because the protagonist is on screen', () => {
    const universe = { id: 'universe-1', characters: [{ id: 'char-1', name: 'Maya' }] };
    for (const participationMode of FABLELOOM_PARTICIPATION_MODES) {
      for (const protagonistPresence of [null, 'offscreen', 'onscreen']) {
        const loom = { participationMode, protagonistCharacterId: 'char-1' };
        const node = { id: 'talk', playbackMode: 'decision', audienceConnection: 'connected', protagonistPresence, transitions: [] };
        const expected = liveInputAllowed(node, 'hold', null, participationMode).allowed ? [] : ['warning'];
        const label = `${participationMode} ${protagonistPresence}`;
        expect(inspectNodeProductionReadiness(node, { loom, universe }).findings.map(({ severity }) => severity), label).toEqual(expected);
        expect(analyzeEpisodeContinuity({ loom, universe, episode: { id: 'ep', startNodeId: 'talk', nodes: [node] } })
          .findings.filter(({ category }) => category === 'playback').map(({ severity }) => severity), label).toEqual(expected);
      }
    }
  });

  // Play waits on the main clip when a scene has no hold loop, and it refuses clipped sound like speech.
  it.each([
    ['speech in the main clip, which play repeats without a hold loop', { entryVideoHistoryId: 'main' }, 'main', { characterDialogue: [{ startMs: 0, endMs: 900 }] }],
    ['clipped sound in the hold loop', { holdLoopVideoHistoryIds: ['loop'] }, 'loop', { clipping: true }],
    ['clean sound in the main clip', { entryVideoHistoryId: 'main' }, 'main', { music: [{ startMs: 0, endMs: 900 }] }],
  ])('answers as hosted play and the exported player do for %s', (_label, clips, clipId, occupancy) => {
    const loom = { participationMode: 'protagonist', protagonistCharacterId: 'char-1' };
    const universe = { id: 'universe-1', characters: [{ id: 'char-1', name: 'Maya', voiceId: 'kokoro:example' }] };
    const node = {
      id: 'talk', playbackMode: 'decision', audienceConnection: 'connected', transitions: [],
      interactionWindow: { enabled: true, protagonistPresence: 'offscreen' },
      playbackAssets: { ...clips, audioOccupancy: { [clipId]: occupancy } },
    };
    const asset = resolvePlaybackPhaseAsset({ node, phase: 'hold' });
    const { allowed } = evaluateFableLoomLiveInput({ node, phase: 'hold', asset, participationMode: 'protagonist' });
    expect(liveInputAllowed(node, 'hold', asset, 'protagonist').allowed).toBe(allowed);
    expect(inspectNodeProductionReadiness(node, { loom, universe }).ready).toBe(allowed);
    expect(analyzeEpisodeContinuity({ loom, universe, episode: { id: 'ep', startNodeId: 'talk', nodes: [node] } }).passed).toBe(allowed);
  });

  it('validates sound production scene with ready: true', () => {
    const readyNode = {
      id: 'node-sound',
      audienceConnection: 'connected',
      playbackAssets: {
        entryVideoHistoryId: 'vid-entry',
        holdLoopVideoHistoryIds: ['vid-hold'],
        audioOccupancy: {
          'vid-hold': {
            durationMs: 5000,
            music: [{ startMs: 0, endMs: 5000 }],
          },
        },
      },
      interactionWindow: {
        enabled: true,
        protagonistCharacterId: 'char-maya',
        protagonistPresence: 'offscreen',
      },
    };

    const res = inspectNodeProductionReadiness(readyNode, { universe });
    expect(res.ready).toBe(true);
    expect(res.errorCount).toBe(0);
  });

  it('inspects full episode production readiness', () => {
    const episode = {
      id: 'ep-1',
      nodes: [
        {
          id: 'node-1',
          audienceConnection: 'connected',
          playbackAssets: {
            holdLoopVideoHistoryIds: ['vid-hold'],
            audioOccupancy: {
              'vid-hold': {
                music: [{ startMs: 0, endMs: 5000 }],
              },
            },
          },
          interactionWindow: {
            enabled: true,
            protagonistCharacterId: 'char-maya',
          },
        },
      ],
    };

    // No path leads to this scene, so nobody will hear its missing character.
    episode.startNodeId = 'node-1';
    episode.nodes.push({ id: 'cut-off', interactionWindow: { enabled: true } });
    const epRes = inspectEpisodeProductionReadiness(episode, { universe });
    expect(epRes.ready).toBe(true);
    expect(epRes.totalErrors).toBe(0);
    expect(epRes.nodeResults['node-1'].ready).toBe(true);
  });
});
