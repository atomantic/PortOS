import { describe, expect, it } from 'vitest';
import {
  asFableLoomRenderPreferences,
  asFableLoomRenderSettings,
  buildEpisodeProductionPlan,
  computeTopologicalNodeOrder,
  inspectEpisodeProductionOrder,
} from './fableLoomProduction.js';

describe('fableLoomProduction', () => {
  const sampleEpisode = {
    id: 'ep-1',
    startNodeId: 'node-1',
    nodes: [
      {
        id: 'node-1',
        title: 'Opening Scene',
        prose: 'Opening scene prose.',
        imagePrompt: 'A wide vista at sunset.',
        videoPrompt: 'Camera slowly pans left.',
        transitions: [
          { id: 'tr-1', targetNodeId: 'node-2', intent: 'Go north' },
          { id: 'tr-2', targetNodeId: 'node-3', intent: 'Go south' },
        ],
      },
      {
        id: 'node-2',
        title: 'North Forest',
        prose: 'Dark misty woods.',
        imagePrompt: 'Misty forest path.',
        videoPrompt: 'Tracking shot through trees.',
        transitions: [
          { id: 'tr-3', targetNodeId: 'node-4', intent: 'Enter cave' },
        ],
      },
      {
        id: 'node-3',
        title: 'South Bridge',
        prose: 'Old stone bridge over river.',
        imagePrompt: 'Ancient stone bridge.',
        videoPrompt: 'Aerial shot over water.',
        transitions: [
          { id: 'tr-4', targetNodeId: 'node-4', intent: 'Cross into cave' },
        ],
      },
      {
        id: 'node-4',
        title: 'Convergence Cave',
        prose: 'Deep subterranean cavern.',
        imagePrompt: 'Crystal cave interior.',
        videoPrompt: 'Dolly forward into cavern.',
        isEnding: true,
        transitions: [],
      },
      {
        id: 'node-unreachable',
        title: 'Floating Island',
        prose: 'An unreachable island in the clouds.',
        transitions: [],
      },
    ],
  };

  it('defaults every loom to an explicit 16:9 landscape render format', () => {
    expect(asFableLoomRenderSettings()).toEqual({
      formatId: 'landscape-16-9',
      aspectRatio: '16:9',
      width: 1024,
      height: 576,
    });
    expect(asFableLoomRenderSettings({ formatId: 'portrait-9-16' })).toMatchObject({
      aspectRatio: '9:16', width: 576, height: 1024,
    });
    expect(asFableLoomRenderSettings({ formatId: 'unknown' })).toMatchObject({
      aspectRatio: '16:9', width: 1024, height: 576,
    });
  });

  it('normalizes persisted image and video rendering preferences', () => {
    expect(asFableLoomRenderPreferences({
      imageMode: 'local',
      imageModel: '  image-model  ',
      videoMode: 'grok',
      videoModel: 'stale-local-model',
      effort: 'high',
    })).toEqual({
      imageMode: 'local',
      imageModel: 'image-model',
      videoMode: 'grok',
      videoModel: null,
      effort: 'high',
    });
  });

  it('computes topological node ordering and detects convergence', () => {
    const topo = computeTopologicalNodeOrder(sampleEpisode);
    expect(topo.orderedNodes.map((n) => n.id)).toEqual(['node-1', 'node-2', 'node-3', 'node-4']);
    expect(topo.depthById.get('node-1')).toBe(0);
    expect(topo.depthById.get('node-2')).toBe(1);
    expect(topo.depthById.get('node-3')).toBe(1);
    expect(topo.depthById.get('node-4')).toBe(2);

    expect(topo.convergenceNodeIds.has('node-4')).toBe(true);
    expect(topo.unreachableNodeIds.has('node-unreachable')).toBe(true);
  });

  it('requires prior episodes to have reachable storyboard images before production', () => {
    const firstEpisode = {
      id: 'ep-1', number: 1, startNodeId: 'first-node', nodes: [
        { id: 'first-node', title: 'First image', image: 'first.png', isEnding: true, transitions: [] },
      ],
    };
    const secondEpisode = {
      id: 'ep-2', number: 2, startNodeId: 'second-node', nodes: [
        { id: 'second-node', title: 'Second image', transitions: [] },
      ],
    };
    const loom = { episodes: [firstEpisode, secondEpisode] };

    expect(inspectEpisodeProductionOrder(loom, firstEpisode)).toMatchObject({
      ready: true, previousEpisodeCount: 0,
    });
    expect(inspectEpisodeProductionOrder(loom, secondEpisode)).toMatchObject({
      ready: true, previousEpisodeCount: 1,
    });

    firstEpisode.nodes[0].image = '';
    const blocked = inspectEpisodeProductionOrder(loom, secondEpisode);
    expect(blocked.ready).toBe(false);
    expect(blocked.reason).toContain('Episode 1');
    expect(blocked.missingScenes).toEqual([
      expect.objectContaining({ episodeId: 'ep-1', nodeId: 'first-node' }),
    ]);
  });

  it('builds comprehensive episode production plan with assets and dependencies', () => {
    const plan = buildEpisodeProductionPlan({
      episode: sampleEpisode,
      loom: { id: 'loom-1' },
    });

    expect(plan.totalNodes).toBe(5);
    expect(plan.reachableNodeCount).toBe(4);
    expect(plan.unreachableNodeCount).toBe(1);
    expect(plan.assetsByType.image).toBe(4);
    expect(plan.assetsByType.video).toBeGreaterThanOrEqual(4);

    // Node-1 (opening) should have no image dependencies
    const node1Image = plan.plannedAssets.find((a) => a.id === 'asset-node-1-still');
    expect(node1Image.dependencies).toEqual([]);

    // Node-2 (child of node-1) should depend on node-1 still
    const node2Image = plan.plannedAssets.find((a) => a.id === 'asset-node-2-still');
    expect(node2Image.dependencies).toEqual(['asset-node-1-still']);

    // Video should depend on own still
    const node1Video = plan.plannedAssets.find((a) => a.id === 'asset-node-1-video-entry');
    expect(node1Video.dependencies).toEqual(['asset-node-1-still']);

    // Convergence note for node-4
    expect(plan.convergenceIssues.length).toBe(1);
    expect(plan.convergenceIssues[0].nodeId).toBe('node-4');
    expect(plan.plannedAssets.find((a) => a.id === 'asset-node-4-still').temporalSourceNodeId).toBeNull();

    const stillStage = plan.executionStages.find((stage) => stage.assetIds.includes('asset-node-1-still'));
    const videoStage = plan.executionStages.find((stage) => stage.assetIds.includes('asset-node-1-video-entry'));
    expect(videoStage.stageIndex).toBeGreaterThan(stillStage.stageIndex);
  });

  it('plans one clip per cut and ending, and a hold and an exit per choice only for a decision', () => {
    const cut = (id, target, extra = {}) => ({
      id, prose: id, playbackMode: 'cut', transitions: [{ id: `to-${target}`, targetNodeId: target, description: '' }], ...extra,
    });
    const plan = buildEpisodeProductionPlan({
      episode: {
        id: 'ep-mixed',
        startNodeId: 'shot-1',
        nodes: [
          cut('shot-1', 'shot-2'),
          // A batch before this rule rendered an exit here. It is neither planned nor counted.
          cut('shot-2', 'choice', { playbackAssets: { exitByTransition: { 'to-choice': 'old-exit' } } }),
          {
            id: 'choice', prose: 'Choose.', playbackMode: 'decision', transitions: [
              { id: 'left', targetNodeId: 'end', description: 'Go left.' }, { id: 'right', targetNodeId: 'end', description: 'Go right.' },
            ],
          },
          { id: 'end', prose: 'The end.', isEnding: true, transitions: [{ id: 'stray', targetNodeId: 'shot-1' }] },
        ],
      },
    });
    expect(plan.plannedAssets.filter(({ type }) => type.startsWith('video_')).map(({ id }) => id).sort()).toEqual([
      'asset-choice-video-entry', 'asset-choice-video-exit-left', 'asset-choice-video-exit-right', 'asset-choice-video-hold-0',
      'asset-end-video-entry', 'asset-shot-1-video-entry', 'asset-shot-2-video-entry',
    ]);
    expect(plan.assetsByType.video).toBe(7);
  });

  describe('media asset status policy', () => {
    const NO_APPROVAL = 'Locked canon video requires an author-approved storyboard image.';
    const NO_VIDEO_PROMPT = 'Scene has neither videoPrompt nor prose for video.';
    const NO_EXIT_PROMPT = 'Transition has no description or scene video prompt.';
    const protagonistReason = 'Canonical protagonist "char-x" is not present in the linked Universe.';

    // One scene with a still, an entry clip, a hold loop and a transition exit.
    const sceneEpisode = ({ node = {}, assets = {}, transition = {} } = {}) => ({
      id: 'ep-status',
      startNodeId: 'scene',
      nodes: [
        {
          id: 'scene',
          title: 'Scene',
          imagePrompt: 'A still.',
          videoPrompt: 'A clip.',
          image: 'still.png',
          playbackAssets: {
            entryVideoHistoryId: 'entry-1',
            holdLoopVideoHistoryIds: ['hold-1'],
            exitByTransition: { 'tr-exit': 'exit-1' },
            ...assets,
          },
          transitions: [{ id: 'tr-exit', targetNodeId: 'end', description: 'Leave.', ...transition }],
          ...node,
        },
        { id: 'end', title: 'End', prose: 'The end.', isEnding: true, transitions: [] },
      ],
    });
    const noExisting = {
      entryVideoHistoryId: null, holdLoopVideoHistoryIds: [], exitByTransition: {},
    };
    const plan = (episode, options = {}) => buildEpisodeProductionPlan({
      loom: { id: 'loom-1' }, episode, ...options,
    });
    const sceneStatuses = (result) => Object.fromEntries(result.plannedAssets
      .filter((asset) => asset.nodeId === 'scene')
      .map((asset) => [asset.role, [asset.status, asset.readiness.ready, asset.readiness.reasons]]));

    it('reuses every existing asset and counts them as already rendered', () => {
      const result = plan(sceneEpisode());
      expect(sceneStatuses(result)).toEqual({
        image: ['already_rendered', true, []],
        entry: ['already_rendered', true, []],
        hold: ['already_rendered', true, []],
        exit: ['already_rendered', true, []],
      });
      expect(result.plannedAssets.filter((asset) => asset.status === 'already_rendered')).toHaveLength(4);
      expect(result.isFullyReady).toBe(true);
    });

    it('keeps every existing asset reusable without prompts', () => {
      const result = plan(sceneEpisode({
        node: { imagePrompt: '', videoPrompt: '' },
        transition: { description: '' },
      }));
      expect(sceneStatuses(result)).toEqual({
        image: ['already_rendered', false, ['Scene has neither imagePrompt nor prose.']],
        entry: ['already_rendered', false, [NO_VIDEO_PROMPT]],
        hold: ['already_rendered', false, [NO_VIDEO_PROMPT]],
        exit: ['already_rendered', false, [NO_EXIT_PROMPT]],
      });
    });

    it('keeps a scene without its own text blocked when the story has style notes', () => {
      const result = plan(sceneEpisode({
        node: { imagePrompt: '', videoPrompt: '', image: null, cameraMovement: 'slow-dolly-in' },
        assets: noExisting,
        transition: { description: '' },
      }), { loom: { id: 'loom-1', styleNotes: 'Muted watercolor.' } });
      expect(sceneStatuses(result)).toEqual({
        image: ['blocked', false, ['Scene has neither imagePrompt nor prose.']],
        entry: ['blocked', false, [NO_VIDEO_PROMPT]],
        hold: ['blocked', false, [NO_VIDEO_PROMPT]],
        exit: ['blocked', false, [NO_EXIT_PROMPT]],
      });
    });

    it('gives the prose to the entry clip only when the scene has no video prompt', () => {
      const texts = (transition) => {
        const result = plan(sceneEpisode({ node: { videoPrompt: '', prose: 'ARIA Left or right?' }, assets: noExisting, transition }));
        return Object.fromEntries(result.plannedAssets.filter(({ nodeId, type }) => nodeId === 'scene' && type !== 'image')
          .map(({ role, prompt, status, readiness }) => [role, [prompt, status, readiness.reasons]]));
      };
      expect(texts({ description: '', intent: 'Go left' })).toEqual({
        entry: ['ARIA Left or right?', 'ready', []], hold: ['', 'ready', []], exit: ['Go left', 'ready', []],
      });
      expect(texts({ description: '', intent: '' }).exit).toEqual(['', 'blocked', [NO_EXIT_PROMPT]]);
    });

    it('blocks every existing asset on a blocker common to the scene', () => {
      const result = plan(sceneEpisode(), {
        loom: { id: 'loom-1', protagonistCharacterId: 'char-x' },
        universe: { id: 'universe-1', characters: [] },
      });
      expect(sceneStatuses(result)).toEqual({
        image: ['blocked', false, [protagonistReason]],
        entry: ['blocked', false, [protagonistReason]],
        hold: ['blocked', false, [protagonistReason]],
        exit: ['blocked', false, [protagonistReason]],
      });
    });

    it('reports an unsafe hold loop once while preserving live voice blocking', () => {
      const interactionNode = {
        interactionWindow: { enabled: true, protagonistCharacterId: 'char-1' },
      };
      const options = {
        loom: { id: 'loom-1', protagonistCharacterId: 'char-1' },
        universe: { id: 'universe-1', characters: [{ id: 'char-1', voiceId: 'voice-1' }] },
      };
      const unsafe = plan(sceneEpisode({
        node: interactionNode,
        assets: {
          audioOccupancy: {
            'hold-1': {
              durationMs: 5000,
              characterDialogue: [{ startMs: 0, endMs: 2000, characterId: 'char-1' }],
            },
          },
        },
      }), options);
      const unsafeAssets = unsafe.plannedAssets.filter((asset) => asset.nodeId === 'scene');
      const warning = 'Hold loop "hold-1" is not safe for live voice.';

      for (const asset of unsafeAssets) {
        expect(asset.readiness.reasons.filter((reason) => reason === warning)).toHaveLength(1);
        expect(asset.status).toBe('blocked');
      }
      expect(unsafeAssets.find((asset) => asset.type === 'video_hold').existingAssetId).toBe('hold-1');

      const safe = plan(sceneEpisode({
        node: interactionNode,
        assets: {
          audioOccupancy: {
            'hold-1': { durationMs: 5000, music: [{ startMs: 0, endMs: 5000 }] },
          },
        },
      }), options);
      const safeAssets = safe.plannedAssets.filter((asset) => asset.nodeId === 'scene');
      expect(safeAssets.find((asset) => asset.type === 'video_hold')).toMatchObject({
        status: 'already_rendered',
        readiness: { ready: true, reasons: [] },
      });
      expect(safeAssets.some((asset) => asset.readiness.reasons.includes(warning))).toBe(false);
    });

    it('requires an approved storyboard for new locked-canon video but not for existing clips', () => {
      const universe = { id: 'universe-1', characters: [] };
      const lockedNode = { visualCanon: { mode: 'locked' } };

      const unapproved = plan(sceneEpisode({ node: { ...lockedNode, image: null }, assets: noExisting }), { universe });
      expect(sceneStatuses(unapproved)).toEqual({
        image: ['ready', true, []],
        entry: ['blocked', false, [NO_APPROVAL]],
        hold: ['blocked', false, [NO_APPROVAL]],
        exit: ['blocked', false, [NO_APPROVAL]],
      });

      const approved = plan(sceneEpisode({
        node: { visualCanon: { mode: 'locked', storyboardImageApproved: true } },
        assets: noExisting,
      }), { universe });
      expect(Object.values(sceneStatuses(approved)).map(([status]) => status)).toEqual(['already_rendered', 'ready', 'ready', 'ready']);

      const existing = plan(sceneEpisode({ node: lockedNode }), { universe });
      expect(Object.values(sceneStatuses(existing)).map(([status]) => status))
        .toEqual(['already_rendered', 'already_rendered', 'already_rendered', 'already_rendered']);
    });
  });

  it('blocks production when the canonical protagonist cannot resolve in the linked Universe', () => {
    const plan = buildEpisodeProductionPlan({
      episode: sampleEpisode,
      loom: { id: 'loom-1', protagonistCharacterId: 'char-elena' },
      universe: { id: 'universe-1', characters: [] },
    });

    expect(plan.isFullyReady).toBe(false);
    expect(plan.plannedAssets
      .filter((asset) => asset.status === 'blocked')
      .some((asset) => asset.readiness.reasons.some((reason) => /canonical protagonist/i.test(reason))))
      .toBe(true);
  });

  it('requires the interactive route before an approved studio voice satisfies live casting', () => {
    const episode = { ...sampleEpisode, nodes: [{ ...sampleEpisode.nodes[0], transitions: [],
      interactionWindow: { enabled: true, protagonistCharacterId: 'char-1' } }] };
    const profile = { id: 'voice-1', binding: { universeId: 'u1', characterId: 'char-1' },
      approval: { status: 'approved' }, routes: { studio: { enabled: true }, interactive: { enabled: false } } };
    const options = { episode, universe: { id: 'u1', characters: [{ id: 'char-1', name: 'Example' }] },
      loom: { id: 'loom-1', protagonistCharacterId: 'char-1' }, localVoiceProfiles: [profile] };
    const reasons = () => buildEpisodeProductionPlan(options).plannedAssets.find(asset => asset.type === 'dialogue').readiness.reasons;
    expect(reasons().some(reason => /approved voice, but live use is off/i.test(reason))).toBe(true);
    profile.routes.interactive.enabled = true;
    expect(reasons().some(reason => /voice/i.test(reason))).toBe(false);
  });

  it('reports each missing protagonist and voice-binding blocker once on the dialogue asset', () => {
    const episode = { ...sampleEpisode, nodes: [{ ...sampleEpisode.nodes[0], transitions: [],
      interactionWindow: { enabled: true, protagonistCharacterId: 'char-1' } }] };
    const plan = buildEpisodeProductionPlan({ episode, universe: { id: 'u1', characters: [] },
      loom: { id: 'loom-1' }, localVoiceProfiles: [] });
    const reasons = plan.plannedAssets.find(asset => asset.type === 'dialogue').readiness.reasons;
    expect(reasons.filter(reason => /not present in the linked Universe/i.test(reason))).toHaveLength(1);
    expect(reasons.filter(reason => /no approved voice binding/i.test(reason))).toHaveLength(1);
    expect(reasons.some(reason => /not found in Universe|No approved voice binding for/.test(reason))).toBe(false);
    expect(new Set(reasons).size).toBe(reasons.length);
  });

  describe('episode-wide blockers and convergence', () => {
    const lockedCanon = (extra = {}) => ({ mode: 'locked', storyboardImageApproved: false, ...extra });
    const convergentEpisode = {
      id: 'ep-conv',
      startNodeId: 'a',
      nodes: [
        { id: 'a', title: 'A', prose: 'A.', transitions: [{ id: 't1', targetNodeId: 'b' }, { id: 't2', targetNodeId: 'c' }] },
        { id: 'b', title: 'B', prose: 'B.', transitions: [{ id: 't3', targetNodeId: 'd' }] },
        {
          id: 'c',
          title: 'C',
          prose: 'C.',
          visualCanon: lockedCanon({ continuitySourceNodeId: 'a-not-a-predecessor' }),
          transitions: [{ id: 't4', targetNodeId: 'd' }],
        },
        { id: 'd', title: 'D', prose: 'D.', isEnding: true, visualCanon: lockedCanon(), transitions: [] },
      ],
    };

    it('repeats the canonical protagonist blocker identically on every reachable node, ahead of per-node blockers', () => {
      const plan = buildEpisodeProductionPlan({
        episode: convergentEpisode,
        loom: { id: 'loom-1', protagonistCharacterId: 'char-hero', protagonistWardrobeId: 'wardrobe-x' },
        universe: { id: 'u-1', characters: [{ id: 'char-hero', wardrobes: [{ id: 'wardrobe-y' }] }], places: [], objects: [] },
      });
      const wardrobe = 'Canonical wardrobe "wardrobe-x" is not present on protagonist "char-hero".';
      const stills = plan.plannedAssets.filter((asset) => asset.type === 'image');
      expect(stills.map((asset) => asset.nodeId)).toEqual(['a', 'b', 'c', 'd']);
      for (const still of stills) expect(still.readiness.reasons).toContain(wardrobe);
      expect(stills.find((asset) => asset.nodeId === 'c').readiness.reasons).toEqual([
        wardrobe,
        'Locked visual canon names a predecessor that does not lead into this scene.',
      ]);
      expect(stills.find((asset) => asset.nodeId === 'd').readiness.reasons).toEqual([
        wardrobe,
        'Locked convergent scene needs an explicit temporal continuity source.',
      ]);
      expect(stills.find((asset) => asset.nodeId === 'a').readiness.reasons).toEqual([wardrobe]);
    });

    it('reports missing protagonists and an unavailable Universe on every node', () => {
      const missing = buildEpisodeProductionPlan({
        episode: convergentEpisode,
        loom: { id: 'loom-1', protagonistCharacterId: 'char-hero' },
        universe: { id: 'u-1', characters: [] },
      });
      const noUniverse = buildEpisodeProductionPlan({
        episode: convergentEpisode,
        loom: { id: 'loom-1', protagonistCharacterId: 'char-hero' },
      });
      const reasonsFor = (plan, nodeId) => plan.plannedAssets.find((asset) => asset.id === `asset-${nodeId}-still`).readiness.reasons;
      expect(reasonsFor(missing, 'a')).toEqual(['Canonical protagonist "char-hero" is not present in the linked Universe.']);
      expect(reasonsFor(missing, 'b')).toEqual(reasonsFor(missing, 'a'));
      expect(reasonsFor(noUniverse, 'd')).toEqual([
        'Locked visual canon cannot be resolved because its Universe is unavailable.',
        'The canonical protagonist cannot be resolved because the linked Universe is unavailable.',
        'Locked convergent scene needs an explicit temporal continuity source.',
      ]);
    });

    it('records convergence issues without inheritance for invalid explicit and missing sources', () => {
      const plan = buildEpisodeProductionPlan({ episode: convergentEpisode });
      expect(plan.convergenceIssues.map(({ nodeId, predecessorCount, reason }) => [nodeId, predecessorCount, reason])).toEqual([
        ['c', 1, 'invalid-explicit-source'],
        ['d', 2, 'ambiguous-convergence'],
      ]);
      const stills = Object.fromEntries(plan.plannedAssets.filter((asset) => asset.type === 'image').map((asset) => [asset.nodeId, asset]));
      expect(stills.b.temporalSourceNodeId).toBe('a');
      expect(stills.c.temporalSourceNodeId).toBeNull();
      expect(stills.d.temporalSourceNodeId).toBeNull();
    });

    describe('render order', () => {
      const universe = { id: 'u-1', characters: [], places: [], objects: [] };
      const scene = (id, targets, extra = {}) => ({
        id, prose: `${id}.`, transitions: targets.map((targetNodeId, index) => ({ id: `${id}-${index}`, targetNodeId })), ...extra,
      });
      const planFor = (nodes, startNodeId = 'open') => buildEpisodeProductionPlan({ episode: { id: 'ep', startNodeId, nodes }, universe });
      const sources = (plan) => Object.fromEntries(plan.plannedAssets
        .filter(({ type }) => type === 'image').map(({ nodeId, temporalSourceNodeId }) => [nodeId, temporalSourceNodeId]));
      // Every asset waits only for earlier stages, and the listed stages are the stamped ones in order.
      const expectRenderable = (plan) => {
        const stage = new Map(plan.executionStages.flatMap(({ assetIds, stageIndex }) => assetIds.map((id) => [id, stageIndex])));
        expect(stage.size).toBe(plan.plannedAssets.length);
        expect(plan.executionStages.map(({ stageIndex }) => stageIndex)).toEqual(plan.executionStages.map((_stage, index) => index));
        for (const { id, dependencies } of plan.plannedAssets) {
          for (const dependency of dependencies) expect(stage.get(dependency), `${id} after ${dependency}`).toBeLessThan(stage.get(id));
        }
      };

      it('starts at the opening when a later scene leads back to it', () => {
        const plan = planFor([scene('open', ['b']), scene('b', ['open', 'end']), scene('end', [], { isEnding: true })]);
        expect(sources(plan)).toEqual({ open: null, b: 'open', end: 'b' });
        expectRenderable(plan);
      });

      it('renders a chosen source first when it is listed later', () => {
        const plan = planFor([
          scene('open', ['meet', 'side']),
          scene('meet', [], { isEnding: true, visualCanon: lockedCanon({ continuitySourceNodeId: 'side' }) }),
          scene('side', ['meet']),
        ]);
        expect(sources(plan).meet).toBe('side');
        expectRenderable(plan);
      });

      it.each([['draft', false], ['locked', true]])('drops a chosen source that follows from the scene (%s canon)', (mode, blocked) => {
        const plan = planFor([
          scene('open', ['ask', 'end']),
          scene('ask', ['answer'], { visualCanon: { mode, continuitySourceNodeId: 'answer' } }),
          scene('answer', ['ask', 'end']),
          scene('end', [], { isEnding: true, visualCanon: { mode: 'draft', continuitySourceNodeId: 'answer' } }),
        ]);
        expect(sources(plan)).toEqual({ open: null, ask: null, answer: 'ask', end: 'answer' });
        expect(plan.convergenceIssues).toEqual([expect.objectContaining({
          nodeId: 'ask', reason: 'circular-source', remediation: expect.stringContaining('Choose an earlier scene'),
        })]);
        const still = plan.plannedAssets.find(({ id }) => id === 'asset-ask-still');
        expect(still.status).toBe(blocked ? 'blocked' : 'ready');
        expectRenderable(plan);
      });

      it('counts two choices that lead to one scene as one way in', () => {
        const plan = planFor([scene('open', ['end', 'end']), scene('end', [], { isEnding: true, visualCanon: lockedCanon() })]);
        expect(sources(plan).end).toBe('open');
        expect(plan.convergenceIssues).toEqual([]);
        expect(plan.plannedAssets.find(({ id }) => id === 'asset-end-still').status).toBe('ready');
      });

      it('orders any episode graph', () => {
        let seed = 7;
        const random = (limit) => { seed = (seed * 48271) % 2147483647; return Math.floor((seed / 2147483647) * limit); };
        let circles = 0;
        for (let round = 0; round < 300; round += 1) {
          const ids = Array.from({ length: 2 + random(9) }, (_id, index) => `n${index}`);
          const any = () => ids[random(ids.length)];
          const nodes = ids.map((id) => scene(id, Array.from({ length: 1 + random(3) }, any)));
          for (const node of nodes) {
            const before = nodes.filter(({ transitions }) => transitions.some(({ targetNodeId }) => targetNodeId === node.id));
            node.visualCanon = { mode: 'draft', continuitySourceNodeId: before[random(before.length)]?.id || any() };
          }
          const plan = planFor(nodes, any());
          expectRenderable(plan);
          circles += plan.convergenceIssues.filter(({ reason }) => reason === 'circular-source').length;
        }
        expect(circles).toBeGreaterThan(20);
      });
    });

    it('requires an approved storyboard for each locked video role unless that asset already exists', () => {
      const message = 'Locked canon video requires an author-approved storyboard image.';
      const episode = {
        id: 'ep-roles',
        startNodeId: 'n',
        nodes: [
          { id: 'n', prose: 'N.', visualCanon: lockedCanon(), transitions: [{ id: 't1', targetNodeId: 'm', intent: 'Stay' }, { id: 't2', targetNodeId: 'm', intent: 'Go' }] },
          { id: 'm', prose: 'M.', isEnding: true, transitions: [] },
        ],
      };
      const withVideos = structuredClone(episode);
      withVideos.nodes[0].videoHistoryId = 'entry-1';
      withVideos.nodes[0].playbackAssets = { holdLoopVideoHistoryIds: ['hold-1'], exitByTransition: { t1: 'exit-1' } };
      const reasons = (plan, type) => plan.plannedAssets.filter((asset) => asset.nodeId === 'n' && asset.type === type).map((asset) => asset.readiness.reasons);
      const universe = { id: 'u-1', characters: [], places: [], objects: [] };
      const bare = buildEpisodeProductionPlan({ episode, universe });
      expect(reasons(bare, 'video_entry')).toEqual([[message]]);
      expect(reasons(bare, 'video_hold')).toEqual([[message]]);
      expect(reasons(bare, 'video_exit')).toEqual([[message], [message]]);
      const existing = buildEpisodeProductionPlan({ episode: withVideos, universe });
      expect(reasons(existing, 'video_entry')).toEqual([[]]);
      expect(reasons(existing, 'video_hold')).toEqual([[]]);
      expect(reasons(existing, 'video_exit')).toEqual([[], [message]]);
      withVideos.nodes[0].image = 'still.png';
      withVideos.nodes[0].visualCanon.storyboardImageApproved = true;
      expect(reasons(buildEpisodeProductionPlan({ episode: withVideos, universe }), 'video_exit')).toEqual([[], []]);
    });
  });
});
