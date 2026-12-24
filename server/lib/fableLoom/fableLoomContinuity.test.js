import { describe, expect, it } from 'vitest';
import {
  AUTHOR_ONLY_CONTINUITY_CODES,
  CONTINUITY_CODES,
  analyzeEpisodeContinuity,
} from './fableLoomContinuity.js';
import { resolveSceneCast } from './fableLoomCast.js';
import { inspectFableLoomExportCharacters } from './fableLoomExport.js';
import { inspectNodeProductionReadiness, liveCharacterId } from './fableLoomPlayback.js';
import { buildEpisodeProductionPlan } from './fableLoomProduction.js';

describe('fableLoomContinuity', () => {
  const sampleUniverse = {
    characters: [
      {
        id: 'char-elena',
        name: 'Elena Vance',
        wardrobes: [{ id: 'wardrobe-explorer' }, { id: 'wardrobe-gala' }],
        voiceCanon: {
          pronunciations: [{ term: 'Aethelgard', pronunciation: 'AY-thel-gard' }],
        },
      },
    ],
    places: [{ id: 'place-temple', name: 'Sunken Temple' }],
    objects: [{ id: 'obj-relic', name: 'Solar Relic' }],
  };

  it('detects visual binding errors and missing references', () => {
    const episode = {
      id: 'ep-1',
      startNodeId: 'node-1',
      nodes: [
        {
          id: 'node-1',
          title: 'Temple Entrance',
          prose: 'Elena enters the Sunken Temple.',
          visualCanon: {
            characterAppearances: [
              { characterId: 'char-ghost', wardrobeId: 'unknown-wardrobe' },
              { characterId: 'char-elena', wardrobeId: 'non-existent-wardrobe' },
            ],
            placeId: 'unknown-place',
            objectIds: ['unknown-obj'],
          },
          transitions: [],
        },
      ],
    };

    const review = analyzeEpisodeContinuity({
      episode,
      universe: sampleUniverse,
    });

    expect(review.passed).toBe(false);
    const codes = review.findings.map((f) => f.code);
    expect(codes).toContain(CONTINUITY_CODES.MISSING_UNIVERSE_CHARACTER);
    expect(codes).toContain(CONTINUITY_CODES.MISSING_WARDROBE_REFERENCE);
    expect(codes).toContain(CONTINUITY_CODES.MISSING_UNIVERSE_PLACE);
    expect(codes).toContain(CONTINUITY_CODES.MISSING_UNIVERSE_OBJECT);
  });

  it('detects unsafe hold loop audio occupancy and interaction misconfigurations', () => {
    const episode = {
      id: 'ep-1',
      startNodeId: 'node-1',
      nodes: [
        {
          id: 'node-1',
          title: 'Dangerous Hold Scene',
          prose: 'Conversation awaits.',
          playbackMode: 'decision',
          interactionWindow: {
            enabled: true,
            protagonistCharacterId: 'char-elena',
            protagonistPresence: 'onscreen',
          },
          playbackAssets: {
            holdLoopVideoHistoryIds: ['video-unsafe-hold'],
            audioOccupancy: {
              'video-unsafe-hold': {
                durationMs: 5000,
                characterDialogue: [{ startMs: 0, endMs: 2000, speaker: 'Elena' }],
                music: [],
                effects: [{ startMs: 3000, endMs: 4000, blocking: true }],
              },
            },
          },
          transitions: [],
        },
      ],
    };

    const review = analyzeEpisodeContinuity({
      episode,
      universe: sampleUniverse,
    });

    const codes = review.findings.map((f) => f.code);
    expect(codes).toContain(CONTINUITY_CODES.HOLD_LOOP_HAS_DIALOGUE);
    expect(codes).toContain(CONTINUITY_CODES.HOLD_LOOP_HAS_BLOCKING_EFFECTS);
    expect(codes).toContain(CONTINUITY_CODES.PROTAGONIST_ONSCREEN_INTERACTION);
  });

  it('detects clipped hold audio', () => {
    const episode = {
      id: 'ep-1',
      startNodeId: 'node-1',
      nodes: [
        {
          id: 'node-1',
          title: 'First scene',
          prose: 'The hero speaks.',
          playbackAssets: {
            holdLoopVideoHistoryIds: ['hold-1'],
            audioOccupancy: { 'hold-1': { durationMs: 2000, clippingDetected: true } },
          },
          transitions: [],
        },
      ],
    };

    const review = analyzeEpisodeContinuity({ episode, universe: sampleUniverse });
    expect(review.findings.map((finding) => finding.code)).toContain(CONTINUITY_CODES.HOLD_LOOP_HAS_CLIPPING);
  });

  it('checks canonical protagonist wardrobe and off-screen visual bindings', () => {
    const review = analyzeEpisodeContinuity({
      loom: {
        participationMode: 'helper',
        protagonistCharacterId: 'char-elena',
        protagonistWardrobeId: 'wardrobe-explorer',
        protagonistWardrobeLocked: false,
      },
      episode: {
        id: 'ep-1',
        startNodeId: 'node-1',
        nodes: [
          {
            id: 'node-1',
            title: 'Visible approach',
            protagonistPresence: 'onscreen',
            visualCanon: {
              mode: 'locked',
              characterAppearances: [{ characterId: 'char-elena', wardrobeId: 'wardrobe-gala' }],
            },
            transitions: [{ id: 'tr-1', targetNodeId: 'node-2', intent: 'Talk' }],
          },
          {
            id: 'node-2',
            title: 'Communicator decision',
            playbackMode: 'decision',
            audienceConnection: 'connected',
            protagonistPresence: 'offscreen',
            visualCanon: {
              mode: 'locked',
              characterAppearances: [{ characterId: 'char-elena', wardrobeId: 'wardrobe-explorer' }],
            },
            transitions: [],
          },
        ],
      },
      universe: sampleUniverse,
    });

    const codes = review.findings.map((finding) => finding.code);
    expect(codes).toContain(CONTINUITY_CODES.CANONICAL_WARDROBE_DRIFT);
    expect(codes).toContain(CONTINUITY_CODES.PROTAGONIST_VISUAL_BINDING_WHILE_OFFSCREEN);
  });

  it('flags live interaction that binds a different protagonist than the loom canon', () => {
    const review = analyzeEpisodeContinuity({
      loom: {
        participationMode: 'helper',
        protagonistCharacterId: 'char-elena',
      },
      episode: {
        id: 'ep-1',
        startNodeId: 'node-1',
        nodes: [{
          id: 'node-1',
          title: 'Wrong communicator binding',
          playbackMode: 'decision',
          audienceConnection: 'connected',
          interactionWindow: {
            enabled: true,
            protagonistCharacterId: 'char-other',
            protagonistPresence: 'offscreen',
          },
          transitions: [],
        }],
      },
      universe: sampleUniverse,
    });

    expect(review.findings.map((finding) => finding.code))
      .toContain(CONTINUITY_CODES.PROTAGONIST_BINDING_MISMATCH);
  });
  describe('graph, wardrobe, anchor, and interaction continuity', () => {
    const graphUniverse = {
      characters: [{
        id: 'char-elena',
        name: 'Elena Vance',
        wardrobes: [{ id: 'wardrobe-explorer' }, { id: 'wardrobe-gala' }],
      }],
      places: [{ id: 'place-temple', name: 'Sunken Temple' }],
      objects: [],
    };
    const edge = (id, targetNodeId) => ({ id, targetNodeId, intent: 'Go' });

    it('flags unreachable scenes and ambiguous convergence by explicit-source validity', () => {
      const build = (visualCanon) => analyzeEpisodeContinuity({
        episode: {
          id: 'ep-1',
          startNodeId: 'a',
          nodes: [
            { id: 'a', title: 'A', transitions: [edge('t1', 'b'), edge('t2', 'c')] },
            { id: 'b', title: 'B', transitions: [edge('t3', 'd')] },
            { id: 'c', title: 'C', transitions: [edge('t4', 'd')] },
            { id: 'd', title: 'D', visualCanon, transitions: [] },
            { id: 'orphan', title: 'Orphan', transitions: [] },
          ],
        },
        universe: graphUniverse,
      });

      const missing = build(null);
      expect(missing.findings.map((f) => [f.code, f.severity, f.nodeId])).toEqual([
        [CONTINUITY_CODES.UNREACHABLE_SCENE_CONTINUITY, 'warning', 'orphan'],
        [CONTINUITY_CODES.AMBIGUOUS_CONVERGENCE, 'info', 'd'],
      ]);
      expect(missing.passed).toBe(true);
      expect(build({ mode: 'draft' }).passed).toBe(true);

      const locked = build({ mode: 'locked' });
      expect(locked.findings.at(-1)).toMatchObject({ code: CONTINUITY_CODES.AMBIGUOUS_CONVERGENCE, severity: 'error', nodeId: 'd' });
      expect(locked.passed).toBe(false);

      const invalid = build({ continuitySourceNodeId: 'orphan' });
      const ambiguous = invalid.findings.find((f) => f.code === CONTINUITY_CODES.AMBIGUOUS_CONVERGENCE);
      expect(ambiguous.severity).toBe('error');
      expect(ambiguous.message).toContain('does not lead into it');
      expect(invalid.passed).toBe(false);

      expect(build({ continuitySourceNodeId: 'b' }).findings.map((f) => f.code))
        .not.toContain(CONTINUITY_CODES.AMBIGUOUS_CONVERGENCE);
    });

    it('blocks the same single-path source as the production plan', () => {
      const episode = {
        id: 'ep-1', startNodeId: 'a',
        nodes: [
          { id: 'a', title: 'A', transitions: [edge('t1', 'b'), edge('t2', 'c')] },
          { id: 'b', title: 'B', imagePrompt: 'B', visualCanon: { continuitySourceNodeId: 'c' }, transitions: [] },
          { id: 'c', title: 'C', transitions: [] },
        ],
      };
      const review = analyzeEpisodeContinuity({ episode, universe: graphUniverse });
      expect(review.passed).toBe(false);
      expect(review.findings).toMatchObject([{ code: CONTINUITY_CODES.AMBIGUOUS_CONVERGENCE, severity: 'error', nodeId: 'b' }]);
      expect(buildEpisodeProductionPlan({ episode, universe: graphUniverse }).convergenceIssues).toMatchObject([{ nodeId: 'b' }]);
    });

    it.each([
      ['an approved voice with live use off', { approval: { status: 'approved' } }, null, /has an approved voice, but live use is off/],
      ['an approved live voice', { approval: { status: 'approved' }, routes: { interactive: { enabled: true } } }, null, null],
      ['a built-in voice only', null, 'kokoro:example', null],
      ['no voice', null, null, /has no approved/],
      ['a live voice of another universe', {
        approval: { status: 'approved' }, routes: { interactive: { enabled: true } }, binding: { universeId: 'other', characterId: 'char-elena' },
      }, null, /has no approved/],
    ])('agrees with the production plan about %s', (_label, profile, voiceId, expected) => {
      const universe = { ...graphUniverse, id: 'universe-1', characters: [{ ...graphUniverse.characters[0], voiceId }] };
      const input = {
        episode: {
          id: 'ep-1', startNodeId: 'a',
          nodes: [{ id: 'a', title: 'A', prose: 'A', transitions: [], interactionWindow: { enabled: true, protagonistCharacterId: 'char-elena' } }],
        },
        universe,
        localVoiceProfiles: profile ? [{ binding: { universeId: 'universe-1', characterId: 'char-elena' }, ...profile }] : [],
      };
      const texts = [
        analyzeEpisodeContinuity(input).findings.filter(({ category }) => category === 'voice').map(({ message }) => message),
        buildEpisodeProductionPlan(input).plannedAssets.find(({ type }) => type === 'image').readiness.reasons,
      ];
      for (const text of texts) {
        if (expected) expect(text).toEqual([expect.stringMatching(expected)]);
        else expect(text).toEqual([]);
      }
    });

    const live = (protagonistCharacterId) => ({ audienceConnection: 'connected', interactionWindow: { enabled: true, protagonistCharacterId } });
    const linked = { ...graphUniverse, id: 'universe-1' };
    const approvedVoice = { binding: { universeId: 'universe-1', characterId: 'char-elena' }, approval: { status: 'approved' } };
    it.each([
      ['NO_APPROVED_VOICE_PROFILE', live('char-elena'), linked, []],
      ['LIVE_VOICE_USE_OFF', live('char-elena'), linked, [approvedVoice]],
      ['LIVE_CHARACTER_NOT_CHOSEN', live(null), linked, []],
      ['LIVE_CHARACTER_UNRESOLVED', live('char-gone'), linked, []],
      ['MISSING_WARDROBE_REFERENCE', {
        visualCanon: { mode: 'draft', characterAppearances: [{ characterId: 'char-elena', wardrobeId: 'gone' }] },
      }, linked, []],
      ['CAST_IDENTITY_PACK_NOT_READY', {
        visualCanon: { mode: 'locked', characterAppearances: [{ characterId: 'char-elena' }] },
      }, linked, []],
      ['BOUND_CANON_WITHOUT_UNIVERSE', { visualCanon: { mode: 'locked' } }, null, []],
      ['BOUND_CANON_WITHOUT_UNIVERSE', { visualCanon: { mode: 'draft' } }, null, []],
    ])('fails the review with %s where the production plan blocks the scene', (code, scene, universe, localVoiceProfiles) => {
      const episode = { id: 'ep-1', startNodeId: 'a', nodes: [{ id: 'a', title: 'Gate', prose: 'A gate.', transitions: [], ...scene }] };
      const review = analyzeEpisodeContinuity({ episode, universe, localVoiceProfiles });
      expect(buildEpisodeProductionPlan({ episode, universe, localVoiceProfiles }).blockedAssetsCount).toBeGreaterThan(0);
      expect(review.passed).toBe(false);
      expect(review.findings).toMatchObject([{ code, severity: 'error', nodeId: 'a', message: expect.stringContaining('"Gate"') }]);
      expect(AUTHOR_ONLY_CONTINUITY_CODES).toContain(code);
    });

    it('plans and passes a scene that is not bound to canon without a Universe', () => {
      const episode = { id: 'ep-1', startNodeId: 'a', nodes: [{ id: 'a', title: 'Gate', prose: 'A gate.', transitions: [] }] };
      expect(buildEpisodeProductionPlan({ episode }).blockedAssetsCount).toBe(0);
      expect(analyzeEpisodeContinuity({ episode }).passed).toBe(true);
    });

    it('takes the protagonist of the story for a live scene without its own character, as hosted play does', () => {
      const universe = { ...linked, characters: [{ ...graphUniverse.characters[0], voiceId: 'kokoro:example' }] };
      const input = {
        loom: { protagonistCharacterId: 'char-elena' }, universe,
        episode: { id: 'ep-1', startNodeId: 'a', nodes: [{ id: 'a', title: 'Gate', prose: 'A gate.', transitions: [], ...live(null) }] },
      };
      expect(analyzeEpisodeContinuity(input).findings.filter(({ severity }) => severity === 'error')).toEqual([]);
      const plan = buildEpisodeProductionPlan(input);
      expect(plan.blockedAssetsCount).toBe(0);
      expect(plan.plannedAssets.at(-1)).toMatchObject({ type: 'dialogue', characterId: 'char-elena' });
      expect(inspectNodeProductionReadiness(input.episode.nodes[0], input).ready).toBe(true);
    });

    it('reports canonical protagonist resolution and identity-pack readiness', () => {
      const episode = { id: 'ep-1', startNodeId: 'a', nodes: [{ id: 'a', title: 'A', transitions: [] }] };
      const codesFor = (loom, universe) => analyzeEpisodeContinuity({ loom, episode, universe })
        .findings.map((f) => f.code);

      expect(codesFor({ protagonistCharacterId: 'char-elena' }, null))
        .toEqual([CONTINUITY_CODES.CANONICAL_PROTAGONIST_UNRESOLVED]);
      expect(codesFor({ protagonistCharacterId: 'char-nobody' }, graphUniverse))
        .toEqual([CONTINUITY_CODES.CANONICAL_PROTAGONIST_UNRESOLVED]);
      expect(codesFor(
        { protagonistCharacterId: 'char-elena', protagonistWardrobeId: 'wardrobe-missing' },
        graphUniverse,
      )).toEqual([
        CONTINUITY_CODES.CANONICAL_WARDROBE_UNRESOLVED,
        CONTINUITY_CODES.CANONICAL_IDENTITY_PACK_NOT_READY,
      ]);
    });

    it.each([
      ['no change when the locked outfit of the story replaces an old scene choice', true, ['wardrobe-explorer', 'wardrobe-gala'], []],
      ['a change from the outfit of the story to one the scene chose', false, [null, 'wardrobe-gala'], [/from "wardrobe-explorer" to "wardrobe-gala"/]],
    ])('reports %s, as the pictures show it', (_case, protagonistWardrobeLocked, outfits, expected) => {
      const [a, b] = outfits.map((wardrobeId) => ({ characterAppearances: [{ characterId: 'char-elena', wardrobeId }] }));
      const review = analyzeEpisodeContinuity({
        loom: { protagonistCharacterId: 'char-elena', protagonistWardrobeId: 'wardrobe-explorer', protagonistWardrobeLocked },
        universe: graphUniverse,
        episode: {
          id: 'ep-1',
          startNodeId: 'a',
          nodes: [
            { id: 'a', title: 'A', image: 'a.png', visualCanon: a, transitions: [edge('t1', 'b')] },
            { id: 'b', title: 'B', image: 'b.png', visualCanon: b, isEnding: true, transitions: [] },
          ],
        },
      });
      expect(review.findings.filter(({ code }) => code === 'WARDROBE_DRIFT').map(({ message }) => message))
        .toEqual(expected.map((text) => expect.stringMatching(text)));
    });

    it.each([
      ['is silent when the locked outfit replaces the choice of the scene', true, 'wardrobe-explorer'],
      ['notes the choice when the scene wears it', false, 'wardrobe-gala'],
    ])('about the outfit of the story, %s', (_case, protagonistWardrobeLocked, worn) => {
      const loom = { protagonistCharacterId: 'char-elena', protagonistWardrobeId: 'wardrobe-explorer', protagonistWardrobeLocked };
      const node = { id: 'a', title: 'A', transitions: [], visualCanon: { mode: 'draft', characterAppearances: [{ characterId: 'char-elena', wardrobeId: 'wardrobe-gala' }] } };
      const { appearances } = resolveSceneCast(node.visualCanon.characterAppearances, {
        node, loom, characterById: new Map(graphUniverse.characters.map((character) => [character.id, character])),
      });
      expect(appearances).toMatchObject([{ wardrobeId: worn }]);
      const drift = analyzeEpisodeContinuity({ loom, universe: graphUniverse, episode: { id: 'ep-1', startNodeId: 'a', nodes: [node] } })
        .findings.filter(({ code }) => code === CONTINUITY_CODES.CANONICAL_WARDROBE_DRIFT);
      expect(drift.map(({ severity }) => severity)).toEqual(worn === 'wardrobe-explorer' ? [] : ['info']);
    });

    it('forgets the character of a live conversation that was turned off', () => {
      const guest = { id: 'char-guest', name: 'Guest' };
      const universe = { ...graphUniverse, characters: [...graphUniverse.characters, guest] };
      const loom = { protagonistCharacterId: 'char-elena' };
      const node = (characterId) => ({
        id: 'a', title: 'A', prose: 'A door.', transitions: [], protagonistPresence: 'offscreen',
        interactionWindow: { enabled: false, protagonistCharacterId: characterId, protagonistPresence: 'offscreen' },
        visualCanon: { mode: 'draft', characterAppearances: [{ characterId: 'char-guest' }] },
      });
      const input = { loom, universe, episode: { id: 'ep-1', startNodeId: 'a', nodes: [node('char-guest')] } };
      expect(liveCharacterId(node('char-guest'), loom)).toBe('char-elena');
      const { appearances } = resolveSceneCast(node('char-guest').visualCanon.characterAppearances, {
        node: node('char-guest'), loom, characterById: new Map(universe.characters.map((character) => [character.id, character])),
      });
      expect(appearances).toEqual([{ characterId: 'char-guest' }]);
      expect(buildEpisodeProductionPlan(input).blockedAssetsCount).toBe(0);
      expect(analyzeEpisodeContinuity(input).findings.filter(({ nodeId }) => nodeId)).toEqual([]);
      const gone = { ...input.episode, nodes: [{ ...node('char-gone'), visualCanon: null }] };
      expect(inspectFableLoomExportCharacters(loom, [gone], universe, { allowDraft: true }).characters.map(({ id }) => id)).toEqual(['char-elena']);
      expect(inspectFableLoomExportCharacters(loom, [gone], universe, { allowDraft: true }).findings.filter(({ severity }) => severity === 'error')).toEqual([]);
    });

    it('keeps finding order, ids, and category counts stable across domains', () => {
      const review = analyzeEpisodeContinuity({
        loom: { participationMode: 'helper', protagonistCharacterId: 'char-elena' },
        localVoiceProfiles: [{ id: 'vp-elena', binding: { characterId: 'char-other' }, approval: { status: 'approved' } }],
        universe: graphUniverse,
        episode: {
          id: 'ep-1',
          startNodeId: 'a',
          nodes: [
            {
              id: 'a',
              title: 'Temple gate',
              image: 'gate.png',
              prose: 'They reach the Sunken Temple.',
              visualCanon: {
                characterAppearances: [{ characterId: 'char-elena', wardrobeId: 'wardrobe-explorer' }],
              },
              transitions: [edge('t1', 'b')],
            },
            {
              id: 'b',
              title: 'Temple depths',
              image: 'depths.png',
              isEnding: true,
              audienceConnection: 'disconnected',
              interactionWindow: { enabled: true, protagonistCharacterId: 'char-elena' },
              visualCanon: {
                characterAppearances: [{ characterId: 'char-elena', wardrobeId: 'wardrobe-gala' }],
              },
              transitions: [],
            },
          ],
        },
      });

      expect(review.findings.map((f) => [f.id, f.category, f.severity, f.code, f.nodeId ?? null])).toEqual([
        ['finding-1', 'visual', 'warning', 'CANONICAL_IDENTITY_PACK_NOT_READY', null],
        ['finding-2', 'voice', 'info', 'MISSING_PRONUNCIATION_ANCHOR', 'a'],
        ['finding-3', 'visual', 'info', 'WARDROBE_DRIFT', 'b'],
        ['finding-4', 'voice', 'error', 'NO_APPROVED_VOICE_PROFILE', 'b'],
        ['finding-5', 'playback', 'error', 'INTERACTION_ON_ENDING_OR_CUT', 'b'],
        ['finding-6', 'playback', 'error', 'DISCONNECTED_INTERACTION_CHANNEL', 'b'],
      ]);
      expect(review.summary).toEqual({
        totalFindings: 6, errors: 3, warnings: 1, info: 2,
        categoryCounts: { visual: 2, voice: 2, playback: 2, graph: 0 },
      });
    });
  });
});
