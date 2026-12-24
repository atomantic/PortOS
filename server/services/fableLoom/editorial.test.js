import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { analyzeLoomPlaythroughs } from '../../lib/fableLoom/fableLoomPlaytest.js';
import {
  applyFableLoomEditorialPatch,
  collectFableLoomEditorialDiagnostics,
  evaluateAndRemediateFableLoom,
  __testing,
} from './editorial.js';
import { addEpisode, addNode, attachNodeImage, createLoom, mutateLoom, sanitizeLoom, updateNode } from './records.js';
import { editorialContentSignature } from './sanitize.js';
import * as pipelineSeries from '../pipeline/series.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('fableloom-editorial-test-'),
}));
const runStageScopedInlineLLM = vi.hoisted(() => vi.fn());
vi.mock('../stageRunner.js', () => ({
  runStagedLLM: vi.fn(),
  runStageScopedInlineLLM,
  resolveStageContext: vi.fn(async () => ({ contextWindow: 128_000 })),
}));
vi.mock('../voice/profiles.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listVoiceProfiles: vi.fn(async () => []),
}));
vi.mock('../promptService.js', async (importOriginal) => ({
  ...(await importOriginal()),
  buildPrompt: vi.fn(async () => 'Example editorial prompt'),
}));

afterEach(() => vi.restoreAllMocks());
afterAll(cleanupTempDataRoots);

const transition = (id, targetNodeId, intent) => ({ id, targetNodeId, intent, triggers: [] });

const makeLoom = () => sanitizeLoom({
  id: 'loom-example',
  name: 'Example Story',
  participationMode: 'protagonist',
  seriesPlan: { storyArc: 'A traveler follows a divided signal.', plotPoints: [], sideQuests: [] },
  episodes: [{
    id: 'episode-example',
    number: 1,
    title: 'The Divided Signal',
    synopsis: 'Two routes reveal one source.',
    startNodeId: 'opening',
    nodes: [
      {
        id: 'opening', title: 'The Split', prose: 'The signal forks.',
        playbackMode: 'decision', audienceConnection: 'connected', isEnding: false,
        transitions: [
          transition('take-left', 'left', 'Take the glass bridge'),
          transition('take-right', 'right', 'Follow the buried wire'),
        ],
      },
      {
        id: 'left', title: 'Glass Bridge', prose: 'The bridge remembers every footstep.',
        playbackMode: 'cut', audienceConnection: 'disconnected', isEnding: false,
        transitions: [transition('left-end', 'ending', 'Reach the beacon')],
      },
      {
        id: 'right', title: 'Buried Wire', prose: 'The wire hums below the frost.',
        playbackMode: 'cut', audienceConnection: 'disconnected', isEnding: false,
        transitions: [transition('right-end', 'ending', 'Reach the beacon')],
      },
      {
        id: 'ending', title: 'The Beacon', prose: 'Both routes reveal the same call.',
        playbackMode: 'decision', audienceConnection: 'connected', isEnding: true,
        endingLabel: 'Signal found', transitions: [],
      },
    ],
  }],
});

/** The same story with every scene bound to Universe canon. */
const makeBoundLoom = () => {
  const loom = makeLoom();
  loom.episodes[0].nodes = loom.episodes[0].nodes.map((node) => ({ ...node, visualCanon: { mode: 'locked' } }));
  return sanitizeLoom(loom);
};

const makeHighVariationLoom = () => {
  const depth = 7;
  const nodes = [];
  for (let level = 0; level < depth; level += 1) {
    const decisionId = `decision-${level + 1}`;
    const nextDecisionId = `decision-${level + 2}`;
    const leftId = level === depth - 1 ? 'ending-left' : `branch-${level + 1}-left`;
    const rightId = level === depth - 1 ? 'ending-right' : `branch-${level + 1}-right`;
    nodes.push({
      id: decisionId,
      title: `Decision ${level + 1}`,
      prose: `The traveler weighs signal fork ${level + 1}.`,
      playbackMode: 'decision',
      audienceConnection: 'connected',
      isEnding: false,
      transitions: [
        transition(`decision-${level + 1}-left`, leftId, 'Follow the left signal'),
        transition(`decision-${level + 1}-right`, rightId, 'Follow the right signal'),
      ],
    });
    if (level < depth - 1) {
      nodes.push(
        {
          id: leftId,
          title: `Left Passage ${level + 1}`,
          prose: 'The left passage reveals one piece of the signal.',
          playbackMode: 'cut',
          audienceConnection: 'disconnected',
          isEnding: false,
          transitions: [transition(`${leftId}-next`, nextDecisionId, 'Continue toward the source')],
        },
        {
          id: rightId,
          title: `Right Passage ${level + 1}`,
          prose: 'The right passage reveals another piece of the signal.',
          playbackMode: 'cut',
          audienceConnection: 'disconnected',
          isEnding: false,
          transitions: [transition(`${rightId}-next`, nextDecisionId, 'Continue toward the source')],
        },
      );
    }
  }
  nodes.push(
    {
      id: 'ending-left', title: 'Left Answer', prose: 'The left answer resolves the signal.',
      playbackMode: 'decision', audienceConnection: 'connected', isEnding: true,
      endingLabel: 'Left answer', transitions: [],
    },
    {
      id: 'ending-right', title: 'Right Answer', prose: 'The right answer resolves the signal.',
      playbackMode: 'decision', audienceConnection: 'connected', isEnding: true,
      endingLabel: 'Right answer', transitions: [],
    },
  );
  return sanitizeLoom({
    id: 'loom-many-variations',
    name: 'Example Many-Path Story',
    participationMode: 'protagonist',
    seriesPlan: { storyArc: 'A traveler follows a layered signal.', plotPoints: [], sideQuests: [] },
    episodes: [{
      id: 'episode-many-variations',
      number: 1,
      title: 'The Layered Signal',
      synopsis: 'Seven choices reveal one source.',
      startNodeId: 'decision-1',
      nodes,
    }],
  });
};

const completeOutline = () => ({
  startKey: 'opening',
  scenes: [
    {
      key: 'opening', title: 'The Split', summary: 'The traveler must choose how to follow the signal.',
      playbackMode: 'decision', audienceConnection: 'connected', protagonistPresence: 'onscreen',
      transitions: [
        { targetKey: 'left', intent: 'Take the glass bridge' },
        { targetKey: 'right', intent: 'Follow the buried wire' },
      ],
    },
    {
      key: 'left', title: 'Glass Bridge', summary: 'The exposed route tests the traveler’s nerve.',
      playbackMode: 'cut', audienceConnection: 'disconnected', protagonistPresence: 'onscreen',
      transitions: [{ targetKey: 'ending', intent: 'Reach the beacon' }],
    },
    {
      key: 'right', title: 'Buried Wire', summary: 'The hidden route reveals who buried the signal.',
      playbackMode: 'cut', audienceConnection: 'disconnected', protagonistPresence: 'onscreen',
      transitions: [{ targetKey: 'ending', intent: 'Reach the beacon' }],
    },
    {
      key: 'ending', title: 'The Beacon', summary: 'The beacon answers with a costly invitation.',
      playbackMode: 'decision', audienceConnection: 'connected', protagonistPresence: 'onscreen',
      isEnding: true, endingLabel: 'Signal found', transitions: [],
    },
  ],
});

describe('editorial prompt graph contract', () => {
  it('carries the exact optional series brief through branching editorial context without making it editable', () => {
    const plain = makeLoom();
    const designed = sanitizeLoom({
      ...plain,
      seriesPlan: {
        ...plain.seriesPlan,
        seriesDesign: {
          mode: 'finite',
          episodeActivity: 'Trace one fork of the divided signal.',
          endingCondition: 'The sender is identified and the beacon is silenced.',
        },
      },
    });

    expect(JSON.parse(__testing.seriesPlanDigest(plain))).not.toHaveProperty('seriesDesign');
    expect(JSON.parse(__testing.seriesPlanDigest(designed)).seriesDesign).toEqual(designed.seriesPlan.seriesDesign);
    expect(__testing.storyContext(designed)).toContain('Series design (author-owned; do not rewrite this brief):');
    expect(__testing.teleplayDigest(designed)).toContain('-> path take-left to [left]');
    expect(__testing.teleplayDigest(designed)).toContain('-> path take-right to [right]');
    expect(__testing.editorialFingerprint(designed)).not.toBe(__testing.editorialFingerprint(plain));
    expect(() => __testing.assertEditorialSnapshotUnchanged(
      designed,
      editorialContentSignature(plain),
      { code: 'STALE', message: 'Series design changed' },
    )).toThrow(/series design changed/i);

    const remediated = applyFableLoomEditorialPatch(designed, {
      seriesPlan: { storyArc: 'Both exclusive routes reveal one source.' },
    }).loom;
    expect(remediated.seriesPlan.seriesDesign).toEqual(designed.seriesPlan.seriesDesign);
    expect(remediated.episodes[0].nodes.map((node) => node.id))
      .toEqual(['opening', 'left', 'right', 'ending']);
  });

  it('gives the editor exact transition, source, and target ids for safe patches', () => {
    const digest = __testing.teleplayDigest(makeLoom());

    expect(digest).toContain('-> path take-left to [left]');
    expect(digest).toContain('-> path right-end to [ending]');
  });

  it('reviews complete narrative fields and rejects excess context instead of clipping their payoffs', async () => {
    const loom = makeLoom();
    loom.seriesPlan.storyArc = `${'The traveler follows the signal. '.repeat(220)}The beacon is their own warning.`;
    const episode = loom.episodes[0];
    episode.synopsis = `${'The two routes approach the beacon. '.repeat(25)}Both reveal who sent the warning.`;
    const ending = episode.nodes.at(-1);
    ending.prose = `${'The traveler climbs toward the light. '.repeat(40)}They recognize their own voice and turn the beacon off.`;
    ending.videoPrompt = `${'Follow the traveler up the stairs. '.repeat(40)}End on the extinguished beacon.`;
    const variables = {
      seriesPlanJson: __testing.seriesPlanDigest(loom),
      teleplayDigest: __testing.teleplayDigest(loom),
    };
    const plan = JSON.parse(variables.seriesPlanJson);
    expect(plan.storyArc).toBe(loom.seriesPlan.storyArc);
    expect(plan.episodes[0].synopsis).toBe(episode.synopsis);
    expect(variables.teleplayDigest).toContain(episode.synopsis);
    expect(variables.teleplayDigest).toContain(ending.prose);
    expect(variables.teleplayDigest).toContain(ending.videoPrompt);

    const rendered = Object.values(variables).join('\n\n');
    const buildPromptFn = async () => rendered;
    await expect(__testing.renderEditorialPrompt(
      'fableloom-review-playthroughs', variables, rendered.length, { buildPromptFn },
    )).resolves.toBe(rendered);
    await expect(__testing.renderEditorialPrompt(
      'fableloom-review-playthroughs', variables, rendered.length - 1, { buildPromptFn },
    )).rejects.toMatchObject({ code: 'FABLELOOM_EDITORIAL_CONTEXT_TOO_LARGE' });
  });
});

describe('applyFableLoomEditorialPatch', () => {
  it('repairs a missing outline and selects a valid convergence source without changing membership', () => {
    const loom = makeBoundLoom();
    const originalNodeIds = loom.episodes[0].nodes.map((node) => node.id);
    const originalTransitionIds = loom.episodes[0].nodes.flatMap((node) => (
      node.transitions.map((item) => item.id)
    ));

    const result = applyFableLoomEditorialPatch(loom, {
      episodes: [{
        id: 'episode-example',
        storyOutline: completeOutline(),
        scenes: [{ id: 'ending', visualCanon: { continuitySourceNodeId: 'left' } }],
      }],
    });

    expect(result.changed).toBe(true);
    expect(result.before.outlineErrors).toBeGreaterThan(0);
    expect(result.after.outlineErrors).toBe(0);
    expect(result.loom.episodes[0].storyOutline.validation.status).toBe('valid');
    expect(result.loom.episodes[0].nodes.find((node) => node.id === 'ending')
      .visualCanon.continuitySourceNodeId).toBe('left');
    expect(result.loom.episodes[0].nodes.map((node) => node.id)).toEqual(originalNodeIds);
    expect(result.loom.episodes[0].nodes.flatMap((node) => node.transitions.map((item) => item.id)))
      .toEqual(originalTransitionIds);
  });

  it('validates continuity sources against transition rewires in the same patch', () => {
    const result = applyFableLoomEditorialPatch(makeBoundLoom(), {
      episodes: [{
        id: 'episode-example',
        scenes: [
          { id: 'left', transitions: [{ id: 'left-end', targetNodeId: 'right' }] },
          { id: 'right', visualCanon: { continuitySourceNodeId: 'left' } },
          { id: 'ending', visualCanon: { continuitySourceNodeId: 'right' } },
        ],
      }],
    });

    expect(result.loom.episodes[0].nodes.find((node) => node.id === 'left')
      .transitions[0].targetNodeId).toBe('right');
    expect(result.loom.episodes[0].nodes.find((node) => node.id === 'ending')
      .visualCanon.continuitySourceNodeId).toBe('right');
    expect(result.loom.episodes[0].nodes.find((node) => node.id === 'right')
      .visualCanon.continuitySourceNodeId).toBe('left');
  });

  it.each(['left', null])('leaves a scene that the author did not bind to canon unbound (source %s)', (continuitySourceNodeId) => {
    const { loom, changed } = applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{ id: 'episode-example', scenes: [{ id: 'ending', visualCanon: { continuitySourceNodeId } }] }],
    });
    expect(changed).toBe(false);
    expect(loom.episodes[0].nodes.find((node) => node.id === 'ending').visualCanon).toBeNull();
  });

  it('asks for a continuity source only where production needs one', async () => {
    const diagnose = (loom) => collectFableLoomEditorialDiagnostics(loom, { universe: {}, voiceProfiles: [] });
    const convergenceProblems = (diagnostics) => __testing.compactEditorialDiagnostics(diagnostics).findings
      .filter(({ problem }) => /incoming paths/.test(problem));
    const outlined = { episodes: [{ id: 'episode-example', storyOutline: completeOutline() }] };

    const unbound = await diagnose(applyFableLoomEditorialPatch(makeLoom(), outlined).loom);
    expect(unbound.stats.convergenceIssues).toBe(0);
    expect(convergenceProblems(unbound)).toEqual([]);
    expect(unbound.passed).toBe(true);

    const locked = await diagnose(applyFableLoomEditorialPatch(makeBoundLoom(), outlined).loom);
    expect(locked.stats.convergenceIssues).toBe(1);
    expect(convergenceProblems(locked)).toMatchObject([{ severity: 'high', nodeId: 'ending' }]);
    expect(locked.passed).toBe(false);
  });

  it('finishes without the errors that only the author can repair, and does not send them to the editor', async () => {
    const { loom } = applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{ id: 'episode-example', storyOutline: completeOutline() }],
    });
    loom.episodes[0].nodes[0].interactionWindow = { enabled: true, protagonistCharacterId: 'char-gone' };
    const diagnostics = await collectFableLoomEditorialDiagnostics(loom, { universe: {}, voiceProfiles: [] });
    expect(diagnostics.episodes[0].continuity.passed).toBe(false);
    expect(diagnostics.passed).toBe(true);
    expect(__testing.compactEditorialDiagnostics(diagnostics).findings).toEqual([]);
    expect(__testing.diagnosticLines(diagnostics)).not.toContain('char-gone');
  });

  it.each([
    ['a deleted character', { characterAppearances: [{ characterId: 'gone' }] }, {}],
    ['a deleted place', { placeId: 'gone' }, {}],
    ['a deleted object', { objectIds: ['gone'] }, {}],
    ['a deleted protagonist', {}, { protagonistCharacterId: 'gone' }],
    ['a deleted outfit of the story', {}, { protagonistCharacterId: 'char-1', protagonistWardrobeId: 'gone' }],
  ])('leaves %s to the author, because no patch can change what a story or scene binds', async (_label, canon, story) => {
    const { loom } = applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{ id: 'episode-example', storyOutline: completeOutline() }],
    });
    Object.assign(loom, story);
    loom.episodes[0].nodes[0].visualCanon = { mode: 'draft', characterAppearances: [], objectIds: [], ...canon };
    const universe = { id: 'universe-1', characters: [{ id: 'char-1', name: 'Mara', wardrobes: [] }], places: [], objects: [] };
    const diagnostics = await collectFableLoomEditorialDiagnostics(loom, { universe, voiceProfiles: [] });
    expect(diagnostics.episodes[0].continuity.passed).toBe(false);
    expect(diagnostics.passed).toBe(true);
    expect(__testing.diagnosticLines(diagnostics)).not.toContain('"gone"');
  });

  it.each([
    ['cut', 'left', { playbackMode: 'decision' }],
    ['ending', 'ending', { isEnding: false }],
  ])('leaves live conversation on an automatic %s to the author, because the only patch for it breaks the story', async (_label, id, repair) => {
    const { loom } = applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{ id: 'episode-example', storyOutline: completeOutline() }],
    });
    Object.assign(loom, { protagonistCharacterId: 'char-1' });
    const scene = loom.episodes[0].nodes.find((node) => node.id === id);
    Object.assign(scene, { audienceConnection: 'connected', interactionWindow: { enabled: true, protagonistPresence: 'offscreen' } });
    loom.episodes[0].storyOutline.scenes.find(({ key }) => key === id).audienceConnection = 'connected';
    const universe = { id: 'universe-1', characters: [{ id: 'char-1', name: 'Mara', voiceId: 'kokoro:example' }] };
    const dependencies = { universe, voiceProfiles: [] };
    expect(() => applyFableLoomEditorialPatch(loom, {
      episodes: [{ id: 'episode-example', scenes: [{ id, ...repair }] }],
    }, dependencies)).toThrow(/introduced new/);
    const diagnostics = await collectFableLoomEditorialDiagnostics(loom, dependencies);
    expect(diagnostics.episodes[0].continuity.findings).toContainEqual(expect.objectContaining({ code: 'INTERACTION_ON_ENDING_OR_CUT', nodeId: id }));
    expect(diagnostics.passed).toBe(true);
    expect(__testing.diagnosticLines(diagnostics)).not.toContain('INTERACTION_ON_ENDING_OR_CUT');
  });

  it('rejects a continuity source that is not a direct incoming predecessor', () => {
    expect(() => applyFableLoomEditorialPatch(makeBoundLoom(), {
      episodes: [{
        id: 'episode-example',
        scenes: [{ id: 'ending', visualCanon: { continuitySourceNodeId: 'opening' } }],
      }],
    })).toThrow(/invalid continuity predecessor/i);
  });

  it('rejects a patch that introduces a new deterministic graph error', () => {
    expect(() => applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{
        id: 'episode-example',
        scenes: [{ id: 'opening', playbackMode: 'cut' }],
      }],
    })).toThrow(/introduced new episode graph errors/i);
  });

  it('rejects a new graph error even when the patch fixes a different error', () => {
    const loom = makeLoom();
    loom.episodes[0].nodes[0].playbackMode = 'cut';

    expect(() => applyFableLoomEditorialPatch(loom, {
      episodes: [{
        id: 'episode-example',
        scenes: [{
          id: 'opening',
          playbackMode: 'decision',
          transitions: [{ id: 'take-left', intent: '' }],
        }],
      }],
    })).toThrow(/introduced new episode graph errors/i);
  });

  it('rejects a transition rewire that introduces a non-terminating playthrough', () => {
    expect(() => applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{
        id: 'episode-example',
        scenes: [{
          id: 'left',
          transitions: [{ id: 'left-end', targetNodeId: 'left' }],
        }],
      }],
    })).toThrow(/introduced new playthrough failures/i);
  });

  it('accepts a way back to an earlier scene', () => {
    const { loom } = applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{ id: 'episode-example', scenes: [{ id: 'left', transitions: [{ id: 'left-end', targetNodeId: 'opening' }] }] }],
    });
    expect(analyzeLoomPlaythroughs(loom).passed).toBe(true);
  });

  it('rejects a patch that breaks an additional route with an existing cycle identity', () => {
    const loom = sanitizeLoom({
      id: 'loom-existing-cycle',
      name: 'Example Cycle Story',
      participationMode: 'protagonist',
      episodes: [{
        id: 'episode-existing-cycle',
        number: 1,
        title: 'The Repeating Signal',
        startNodeId: 'opening',
        nodes: [
          {
            id: 'opening', title: 'Four Routes', playbackMode: 'decision',
            audienceConnection: 'connected', protagonistPresence: 'onscreen',
            transitions: [
              transition('already-cycles', 'cycle-c', 'Enter the loop'),
              transition('ending-route-one', 'ending-one', 'Take the first answer'),
              transition('ending-route-two', 'ending-one', 'Take the second answer'),
              transition('ending-route-three', 'ending-two', 'Take the third answer'),
            ],
          },
          {
            id: 'cycle-c', title: 'Cycle C', playbackMode: 'cut',
            audienceConnection: 'disconnected', protagonistPresence: 'onscreen',
            transitions: [transition('cycle-c-to-d', 'cycle-d', 'Continue')],
          },
          {
            id: 'cycle-d', title: 'Cycle D', playbackMode: 'cut',
            audienceConnection: 'disconnected', protagonistPresence: 'onscreen',
            transitions: [transition('cycle-d-to-c', 'cycle-c', 'Repeat')],
          },
          {
            id: 'ending-one', title: 'First Answer', playbackMode: 'decision',
            audienceConnection: 'connected', protagonistPresence: 'onscreen',
            isEnding: true, endingLabel: 'First answer', transitions: [],
          },
          {
            id: 'ending-two', title: 'Second Answer', playbackMode: 'decision',
            audienceConnection: 'connected', protagonistPresence: 'onscreen',
            isEnding: true, endingLabel: 'Second answer', transitions: [],
          },
        ],
      }],
    });
    expect(analyzeLoomPlaythroughs(loom).stats.nonEndingVariationCount).toBe(1);

    expect(() => applyFableLoomEditorialPatch(loom, {
      episodes: [{
        id: 'episode-existing-cycle',
        scenes: [{
          id: 'opening',
          transitions: [{ id: 'ending-route-one', targetNodeId: 'cycle-c' }],
        }],
      }],
    })).toThrow(/introduced new playthrough failures/i);
  });

  it('rejects a patch that introduces a blocking continuity defect', () => {
    const loom = makeLoom();
    const scene = loom.episodes[0].nodes.find((node) => node.id === 'left');
    scene.playbackMode = 'decision';
    scene.protagonistPresence = 'offscreen';
    scene.interactionWindow = { enabled: true };

    expect(() => applyFableLoomEditorialPatch(loom, {
      episodes: [{
        id: 'episode-example',
        scenes: [{ id: 'left', playbackMode: 'cut' }],
      }],
    })).toThrow(/introduced new continuity blockers/i);
  });

  it('takes only log-lines from the returned outline of an expanded episode', () => {
    const subsetOutline = {
      version: 1,
      startKey: 'opening',
      scenes: [
        {
          key: 'opening', title: 'Opening', summary: 'The route begins.', playbackMode: 'cut',
          audienceConnection: 'connected', protagonistPresence: 'onscreen', isEnding: false,
          transitions: [{ targetKey: 'ending', intent: 'Continue' }],
        },
        {
          key: 'ending', title: 'Ending', summary: 'The route resolves.', playbackMode: 'decision',
          audienceConnection: 'connected', protagonistPresence: 'onscreen', isEnding: true,
          endingLabel: 'Signal found', transitions: [],
        },
      ],
    };

    const { storyOutline } = applyFableLoomEditorialPatch(makeLoom(), {
      episodes: [{ id: 'episode-example', storyOutline: subsetOutline }],
    }).loom.episodes[0];
    expect(storyOutline.validation.status).toBe('valid');
    expect(storyOutline.scenes.map(({ title, summary }) => [title, summary])).toEqual([
      ['The Split', 'The route begins.'],
      ['Glass Bridge', 'The bridge remembers every footstep.'],
      ['Buried Wire', 'The wire hums below the frost.'],
      ['The Beacon', 'The route resolves.'],
    ]);
  });

  it('rejects an outline that uses a plot point of another episode', () => {
    const loom = makeLoom();
    loom.episodes[0].nodes = [];
    loom.seriesPlan.plotPoints = [{ id: 'plot-later', title: 'Later reveal', episodeId: 'episode-later' }];
    const storyOutline = completeOutline();
    storyOutline.scenes[0].plotPointId = 'plot-later';
    expect(() => applyFableLoomEditorialPatch(loom, {
      episodes: [{ id: 'episode-example', storyOutline }],
    })).toThrow(/plot point assigned to another episode/i);
  });

  it('updates the outline of a patched scene, and requires one when an unexpanded episode changes', () => {
    const loom = makeLoom();
    loom.episodes[0].storyOutline = {
      ...completeOutline(),
      validation: { status: 'valid', issues: [] },
    };
    const synopsis = 'A different dramatic contract.';
    const { storyOutline } = applyFableLoomEditorialPatch(loom, {
      episodes: [{
        id: 'episode-example',
        synopsis,
        scenes: [{ id: 'opening', title: 'The Fork', transitions: [{ id: 'take-left', intent: 'Flee left' }] }],
      }],
    }).loom.episodes[0];
    expect(storyOutline.validation.status).toBe('valid');
    expect(storyOutline.scenes[0]).toMatchObject({
      title: 'The Fork',
      summary: 'The traveler must choose how to follow the signal.',
      transitions: [{ targetKey: 'left', intent: 'Flee left' }, { targetKey: 'right', intent: 'Follow the buried wire' }],
    });

    loom.episodes[0].nodes = [];
    expect(() => applyFableLoomEditorialPatch(loom, {
      episodes: [{ id: 'episode-example', synopsis }],
    })).toThrow(/without returning its storyOutline/i);
  });

  it('opens live answers on a scene or beat that it turns into a decision, unless the author turned them off', () => {
    const loom = makeLoom();
    const [episode] = loom.episodes;
    episode.nodes[1].transitions.push(transition('left-right', 'right', 'Drop to the wire'));
    const patched = (fields) => applyFableLoomEditorialPatch(loom, { episodes: [{ id: 'episode-example', ...fields }] }).loom.episodes[0];
    const scene = (fields) => patched({ scenes: [{ id: 'left', ...fields }] }).nodes[1].audienceConnection;
    expect(scene({ playbackMode: 'decision' })).toBe('connected');
    expect(scene({ playbackMode: 'decision', audienceConnection: 'disconnected' })).toBe('disconnected');
    const old = { ...loom, episodes: [{ ...episode, updatedAt: '2026-08-01T00:00:00.000Z' }] };
    expect(applyFableLoomEditorialPatch(old, {
      episodes: [{ id: 'episode-example', scenes: [{ id: 'left', playbackMode: 'decision', audienceConnection: 'disconnected' }] }],
    }).loom.episodes[0].nodes[1].audienceConnection).toBe('disconnected');
    Object.assign(episode.nodes[1], { playbackMode: 'decision', audienceConnection: 'disconnected' });
    expect(scene({ playbackMode: 'decision', title: 'The Glass' })).toBe('disconnected');

    episode.nodes = [];
    const outline = completeOutline();
    delete outline.scenes[0].audienceConnection;
    const beat = () => patched({ storyOutline: outline }).storyOutline.scenes[0].audienceConnection;
    expect(beat()).toBe('connected');
    episode.storyOutline = { ...completeOutline(), validation: { status: 'valid', issues: [] } };
    episode.storyOutline.scenes[0].audienceConnection = 'disconnected';
    expect(beat()).toBe('disconnected');
  });

  it('requires explicit intent before clearing populated series-plan collections', () => {
    const loom = makeLoom();
    loom.seriesPlan.sideQuests = [{
      id: 'quest-example', title: 'Recover the map', description: 'Find the missing map.',
      status: 'planned', startEpisodeId: 'episode-example', endEpisodeId: 'episode-example',
    }];

    expect(() => applyFableLoomEditorialPatch(loom, {
      seriesPlan: { sideQuests: [] },
    })).toThrow(/without listing it in clears/i);

    expect(applyFableLoomEditorialPatch(loom, {
      clears: ['seriesPlan.sideQuests'],
      seriesPlan: { sideQuests: [] },
    }).loom.seriesPlan.sideQuests).toEqual([]);
  });

  it('rejects malformed series-plan field types before sanitization can erase data', () => {
    const loom = makeLoom();
    loom.seriesPlan = {
      ...loom.seriesPlan,
      plotPoints: [{ id: 'plot-example', title: 'Signal', description: 'Follow it.' }],
      sideQuests: [{
        id: 'quest-example', title: 'Map', description: 'Recover it.', status: 'planned',
        startEpisodeId: 'episode-example', endEpisodeId: 'episode-example',
      }],
      deliveryOptions: { nextSeasonTeaser: false },
      interEpisodeVoicemails: [{
        id: 'message-example', fromEpisodeId: 'episode-example', toEpisodeId: 'episode-example',
        title: 'Message', transcript: 'Return.',
      }],
      nextSeasonTeaser: { title: 'Beyond', transcript: 'The signal answers.' },
    };

    for (const seriesPlan of [
      { plotPoints: null },
      { sideQuests: {} },
      { deliveryOptions: [] },
      { interEpisodeVoicemails: 'none' },
      { nextSeasonTeaser: [] },
      { plotPoints: [null] },
      { plotPoints: [{ id: null, title: 'Signal', description: 'Follow it.' }] },
      { sideQuests: [{ title: 'Missing fields' }] },
      { deliveryOptions: { ignoredBySanitizer: true } },
      { interEpisodeVoicemails: [{}] },
      { nextSeasonTeaser: {} },
    ]) {
      expect(() => applyFableLoomEditorialPatch(loom, { seriesPlan }))
        .toThrow(/invalid value for seriesPlan/i);
    }
    expect(() => applyFableLoomEditorialPatch(loom, {
      seriesPlan: { nextSeasonTeaser: null },
    })).toThrow(/without listing it in clears/i);
    expect(applyFableLoomEditorialPatch(loom, {
      clears: ['seriesPlan.nextSeasonTeaser'],
      seriesPlan: { nextSeasonTeaser: null },
    }).loom.seriesPlan.nextSeasonTeaser).toBeNull();
    expect(() => applyFableLoomEditorialPatch(loom, {
      seriesPlan: { nextSeasonTeaser: { title: '', transcript: '' } },
    })).toThrow(/without listing it in clears/i);
    expect(applyFableLoomEditorialPatch(loom, {
      clears: ['seriesPlan.nextSeasonTeaser'],
      seriesPlan: { nextSeasonTeaser: { title: '', transcript: '' } },
    }).loom.seriesPlan.nextSeasonTeaser).toEqual({ title: '', transcript: '' });
  });

  it('rejects invented episode references instead of silently unlinking plan items', () => {
    const invalidRef = 'episode-not-in-this-loom';
    for (const seriesPlan of [
      { plotPoints: [{ title: 'Signal', description: 'Follow it.', episodeId: invalidRef }] },
      {
        sideQuests: [{
          title: 'Map', description: 'Recover it.', status: 'planned',
          startEpisodeId: invalidRef, endEpisodeId: null,
        }],
      },
      {
        interEpisodeVoicemails: [{
          fromEpisodeId: 'episode-example', toEpisodeId: invalidRef,
          title: 'Message', transcript: 'Return.',
        }],
      },
    ]) {
      expect(() => applyFableLoomEditorialPatch(makeLoom(), { seriesPlan }))
        .toThrow(/invalid value for seriesPlan/i);
    }
  });

  it('merges sparse delivery-option edits without clearing an omitted flag', () => {
    const loom = makeLoom();
    loom.seriesPlan.deliveryOptions = {
      overnightVoicemails: true,
      nextSeasonTeaser: false,
    };

    const updated = applyFableLoomEditorialPatch(loom, {
      seriesPlan: {
        deliveryOptions: { nextSeasonTeaser: true },
        nextSeasonTeaser: { title: 'Beyond', transcript: 'The signal answers.' },
      },
    }).loom;

    expect(updated.seriesPlan.deliveryOptions).toEqual({
      overnightVoicemails: true,
      nextSeasonTeaser: true,
    });
  });

  it('keeps the fields that an edit to an existing viewer handoff omits', () => {
    const loom = makeLoom();
    Object.assign(loom.seriesPlan, {
      deliveryOptions: { overnightVoicemails: true, nextSeasonTeaser: true },
      interEpisodeVoicemails: [{
        id: 'voicemail-example', fromEpisodeId: 'episode-example', toEpisodeId: null, title: 'First night', transcript: '',
      }],
      nextSeasonTeaser: { title: 'Beyond', transcript: '' },
    });

    const { seriesPlan } = applyFableLoomEditorialPatch(loom, { seriesPlan: {
      interEpisodeVoicemails: [{ id: 'voicemail-example', transcript: 'Stay awake.' }],
      nextSeasonTeaser: { transcript: 'The signal answers.' },
    } }).loom;

    expect(seriesPlan.interEpisodeVoicemails).toEqual([{
      id: 'voicemail-example', fromEpisodeId: 'episode-example', toEpisodeId: null, title: 'First night', transcript: 'Stay awake.',
    }]);
    expect(seriesPlan.nextSeasonTeaser).toEqual({ title: 'Beyond', transcript: 'The signal answers.' });
  });

  it('rejects instructional exemplar text copied into story fields', () => {
    expect(() => applyFableLoomEditorialPatch(makeLoom(), {
      seriesPlan: { storyArc: 'complete replacement only when changed' },
    })).toThrow(/instructional placeholder/i);
    expect(() => applyFableLoomEditorialPatch(makeLoom(), {
      summary: 'concise whole-series editorial assessment',
      strengths: ['specific strength worth preserving'],
      findings: [],
      changes: ["Sharpened one scene's sensory detail without changing its beat."],
      episodes: [{
        id: 'EPISODE_ID_FROM_INPUT',
        scenes: [{
          id: 'SCENE_ID_FROM_INPUT',
          prose: 'The signal shivers through the flooded tunnel walls.',
        }],
      }],
    })).toThrow(/instructional placeholder/i);
  });

  it('rejects unknown or duplicate graph ids instead of silently ignoring patches', () => {
    for (const content of [
      { episodes: [{ id: 'episode-unknown' }] },
      { episodes: [{ id: 'episode-example' }, { id: 'episode-example' }] },
      { episodes: [{ id: 'episode-example', scenes: [{ id: 'scene-unknown' }] }] },
      {
        episodes: [{
          id: 'episode-example',
          scenes: [{ id: 'opening' }, { id: 'opening' }],
        }],
      },
      {
        episodes: [{
          id: 'episode-example',
          scenes: [{ id: 'opening', transitions: [{ id: 'transition-unknown' }] }],
        }],
      },
      {
        episodes: [{
          id: 'episode-example',
          scenes: [{
            id: 'opening',
            transitions: [{ id: 'take-left' }, { id: 'take-left' }],
          }],
        }],
      },
    ]) {
      expect(() => applyFableLoomEditorialPatch(makeLoom(), content))
        .toThrow(/unknown|duplicate/i);
    }
  });

  it('rejects malformed transition triggers instead of sanitizing authored phrases away', () => {
    const loom = makeLoom();
    const existing = loom.episodes[0].nodes.find((node) => node.id === 'left').transitions[0];
    existing.triggers = ['go', 'continue'];

    expect(() => applyFableLoomEditorialPatch(loom, {
      episodes: [{
        id: 'episode-example',
        scenes: [{
          id: 'left',
          transitions: [{ id: 'left-end', triggers: [null, 42, {}] }],
        }],
      }],
    })).toThrow(/invalid triggers/i);
    expect(existing.triggers).toEqual(['go', 'continue']);
  });

  it('maps the scenes of an expanded episode to a playable challenge', () => {
    const loom = makeLoom();
    loom.seriesPlan.plotPoints = [{
      id: 'plot-signal', kind: 'challenge', title: 'Read the signal', description: 'Choose a route.', episodeId: 'episode-example',
    }];
    const mapped = applyFableLoomEditorialPatch(loom, {
      episodes: [{ id: 'episode-example', scenes: [{ id: 'opening', plotPointId: 'plot-signal', challengePhase: 'decision' }] }],
    }).loom;
    expect(mapped.episodes[0].nodes[0]).toMatchObject({ plotPointId: 'plot-signal', challengePhase: 'decision' });

    for (const scene of [{ plotPointId: 'plot-unknown' }, { challengePhase: 'finale' }]) {
      expect(() => applyFableLoomEditorialPatch(loom, {
        episodes: [{ id: 'episode-example', scenes: [{ id: 'opening', ...scene }] }],
      })).toThrow(/plot point|challenge phase/i);
    }
  });

  it('rejects a claimed remediation that contains no applicable change', () => {
    expect(() => applyFableLoomEditorialPatch(makeLoom(), {
      summary: 'The series is already coherent.',
      changes: ['Adjusted the opening.'],
    })).toThrow(/claimed editorial changes/i);
  });
});

describe('editorial generation guards', () => {
  it('keeps a repair for a story whose main-clip fields disagree', async () => {
    let loom = await createLoom({ name: 'Example Story' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    await addNode(loom.id, loom.episodes[0].id, { title: 'Gate', prose: 'You wait.', isEnding: true });
    await mutateLoom(loom.id, (current) => {
      Object.assign(current.episodes[0].nodes[0], { videoHistoryId: 'newer', playbackAssets: { entryVideoHistoryId: 'batch' } });
      return current;
    });
    runStageScopedInlineLLM.mockResolvedValueOnce({
      content: { summary: 'A clear spine.', seriesPlan: { storyArc: 'Both routes reveal one source.' } }, runId: 'run-example',
    });

    await expect(evaluateAndRemediateFableLoom(loom.id)).resolves.toMatchObject({ changed: true });
  });

  it('saves a repair, and keeps the image and position that a scene got while the editor was working', async () => {
    let loom = await createLoom({ name: 'Example Story' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = loom.episodes[0].id;
    loom = await addNode(loom.id, episodeId, { title: 'Gate', prose: 'You wait.', isEnding: true });
    const nodeId = loom.episodes[0].nodes[0].id;
    const answerAfter = (save) => runStageScopedInlineLLM.mockImplementationOnce(async () => {
      await save();
      return { content: { summary: 'A clear spine.', episodes: [{ id: episodeId, scenes: [{ id: nodeId, prose: 'You listen.' }] }] }, runId: 'run-example' };
    });

    answerAfter(async () => {
      await attachNodeImage(loom.id, episodeId, nodeId, { filename: 'gate.png', jobId: 'job-example' });
      await updateNode(loom.id, episodeId, nodeId, { pos: { x: 40, y: 80 } });
    });
    const { loom: repaired } = await evaluateAndRemediateFableLoom(loom.id);
    expect(repaired.episodes[0].nodes[0]).toMatchObject({ prose: 'You listen.', image: 'gate.png', pos: { x: 40, y: 80 } });

    answerAfter(() => updateNode(loom.id, episodeId, nodeId, { prose: 'You leave.' }));
    await expect(evaluateAndRemediateFableLoom(loom.id)).rejects.toMatchObject({ status: 409, code: 'LOOM_CHANGED_DURING_GENERATION' });
  });

  it('uses the requested complete playthrough report throughout diagnostics', async () => {
    const loom = makeHighVariationLoom();
    const deterministic = analyzeLoomPlaythroughs(loom, { maxPaths: 128 });

    expect(deterministic.complete).toBe(true);
    expect(deterministic.stats.variationCount).toBe(128);
    const diagnostics = await collectFableLoomEditorialDiagnostics(
      loom,
      { universe: null, voiceProfiles: [], canonDigest: '' },
      { playthroughReport: deterministic },
    );

    expect(diagnostics.playthrough).toBe(deterministic);
    expect(diagnostics.stats.variationCount).toBe(128);
    expect(diagnostics.playthrough.complete).toBe(true);
  });

  it('fingerprints every semantic persisted field and ignores timestamps only', () => {
    const loom = makeLoom();
    const fingerprint = __testing.editorialFingerprint(loom);

    for (const patch of [
      { format: 'teleplay' },
      { playSettings: { providerId: 'writer' } },
      { universeId: 'universe-example' },
      { seriesId: 'series-example' },
    ]) {
      expect(__testing.editorialFingerprint({ ...loom, ...patch })).not.toBe(fingerprint);
    }
    expect(__testing.editorialFingerprint({ ...loom, updatedAt: 'later' })).toBe(fingerprint);
  });

  it('rejects stale review snapshots and oversized single-editor prompts', () => {
    const loom = makeLoom();
    expect(() => __testing.assertEditorialSnapshotUnchanged(
      { ...loom, format: 'teleplay' },
      editorialContentSignature(loom),
      { code: 'LOOM_CHANGED_DURING_REVIEW', message: 'Story changed' },
    )).toThrow(/story changed/i);

    expect(() => __testing.assertEditorialPromptBudget({
      teleplayDigest: 'x'.repeat(240_001),
    }, 240_000)).toThrow(/selected model's .* single-editor limit/i);
    expect(__testing.editorialPromptBudgetChars(128_000)).toBeGreaterThan(0);
    expect(__testing.editorialPromptBudgetChars(128_000)).toBeLessThan(1_000_000);
  });

  it('budgets the fully rendered customized stage prompt before any provider run', async () => {
    const buildPromptFn = vi.fn(async () => `Custom instructions\n${'x'.repeat(240_000)}`);

    await expect(__testing.renderEditorialPrompt(
      'fableloom-review-playthroughs',
      { playthroughDigest: 'small' },
      200_000,
      { buildPromptFn },
    )).rejects.toMatchObject({
      status: 413,
      code: 'FABLELOOM_EDITORIAL_CONTEXT_TOO_LARGE',
    });
    expect(buildPromptFn).toHaveBeenCalledTimes(1);
  });

  it('fails dependency reads closed and fingerprints canon and voice changes', async () => {
    const loom = { ...makeLoom(), universeId: 'universe-example' };
    await expect(__testing.loadEditorialDependencies(loom, {
      getUniverseFn: async () => { throw new Error('canon unavailable'); },
      listVoiceProfilesFn: async () => [],
    })).rejects.toThrow(/canon unavailable/i);
    await expect(__testing.loadEditorialDependencies(loom, {
      getUniverseFn: async () => ({ characters: [], places: [], objects: [] }),
      listVoiceProfilesFn: async () => { throw new Error('voices unavailable'); },
    })).rejects.toThrow(/voices unavailable/i);

    const original = {
      universe: { characters: [], places: [], objects: [] },
      voiceProfiles: [],
      canonDigest: 'Original canon',
    };
    expect(() => __testing.assertEditorialDependenciesUnchanged(
      { ...original, canonDigest: 'Changed canon' },
      __testing.editorialDependencyFingerprint(original),
      { code: 'STALE', message: 'Dependencies changed' },
    )).toThrow(/dependencies changed/i);
  });

  it('emits success only after validation and reports post-provider failures', async () => {
    const status = { complete: vi.fn(), error: vi.fn() };
    await expect(__testing.finalizeEditorialOperation(status, 'run-example', async () => {
      throw new Error('Story changed');
    })).rejects.toThrow(/story changed/i);
    expect(status.complete).not.toHaveBeenCalled();
    expect(status.error).toHaveBeenCalledWith('Story changed', { runId: 'run-example' });

    await expect(__testing.finalizeEditorialOperation(status, 'run-example', async () => 'done'))
      .resolves.toBe('done');
    expect(status.complete).toHaveBeenCalledWith(
      'Editorial operation complete',
      { runId: 'run-example', shellReady: false },
    );
  });
});

describe('editorial canon dependencies carry authored psychology (#6416)', () => {
  // Obviously-fake placeholder canon — the authored causal chain the editor
  // needs in order to tell a broken arc from an intended one.
  const authoredUniverse = (over = {}) => ({
    characters: [{
      id: 'character-example',
      name: 'Mara',
      role: 'protagonist',
      description: 'silver-eyed courier',
      lie: 'Asking for help is how couriers get killed.',
      want: 'Run the deep line alone and clear the debt.',
      need: 'Let the harbour crew carry half the run.',
    }],
    places: [],
    objects: [],
    ...over,
  });
  const loomWithUniverse = () => ({
    ...makeLoom(), universeId: 'universe-example', protagonistCharacterId: 'character-example',
  });
  const load = (universe, loom = loomWithUniverse()) => __testing.loadEditorialDependencies(loom, {
    getUniverseFn: async () => universe,
    listVoiceProfilesFn: async () => [],
  });

  it('reviews a story against the universe of its series', async () => {
    vi.spyOn(pipelineSeries, 'getSeries').mockResolvedValue({ id: 'series-example', universeId: 'universe-example' });
    const loom = { ...loomWithUniverse(), universeId: null, seriesId: 'series-example' };
    expect((await load(authoredUniverse(), loom)).canonDigest).toContain('- Mara [protagonist]');
  });

  it('renders the same engines block the generation stages receive', async () => {
    const { canonDigest } = await load(authoredUniverse());
    expect(canonDigest).toContain('Verified Universe protagonist: id=character-example; name=Mara.');
    expect(canonDigest).toContain('lie=Asking for help is how couriers get killed.');
    expect(canonDigest).toContain('want=Run the deep line alone and clear the debt.');
    expect(canonDigest).toContain('need=Let the harbour crew carry half the run.');
  });

  it('reports the cast it could not fit instead of implying a complete review', async () => {
    const crowd = Array.from({ length: 20 }, (_, index) => ({
      id: `extra-${index}`, name: `Extra ${index}`, want: 'a berth off the dock',
    }));
    const { canonDigest } = await load(authoredUniverse({
      characters: [...crowd, ...authoredUniverse().characters],
    }));
    expect(canonDigest).toContain('- Mara [protagonist]');
    expect(canonDigest).toContain('more characters not shown');
    expect(canonDigest).toContain('do not treat this cast list as complete');
  });

it('still shows the editorial reviewer a reveal-gated character in full (#6426)', async () => {
    // The generation stages now mask a spoiler character's concealed history in
    // BOTH canon blocks. The editorial pass must not inherit that: its
    // continuity checks exist to catch a premature reveal, and a reviewer handed
    // the masked view cannot tell concealed history from history that was never
    // written.
    const { canonDigest } = await load(authoredUniverse({
      characters: [{
        id: 'character-masked', name: 'The Auditor', role: 'antagonist', spoiler: true,
        surfaceDescriptor: 'a clerk with a ledger',
        background: 'Signed off on the collapse.',
        lie: 'The ledger is the only honest thing left.',
      }],
    }));
    expect(canonDigest).toContain('background: Signed off on the collapse.');
    expect(canonDigest).toContain('lie=The ledger is the only honest thing left.');
    expect(canonDigest).not.toContain('reveal-gated');
  });

  it('invalidates an in-flight editorial result when a belief is edited mid-run', async () => {
    const before = await load(authoredUniverse());
    const edited = authoredUniverse();
    edited.characters[0].lie = 'Debt is the only honest contract.';
    const after = await load(edited);

    expect(after.canonDigest).not.toBe(before.canonDigest);
    expect(() => __testing.assertEditorialDependenciesUnchanged(
      after,
      __testing.editorialDependencyFingerprint(before),
      { code: 'LOOM_DEPENDENCIES_CHANGED_DURING_GENERATION', message: 'Linked canon changed' },
    )).toThrow(/linked canon changed/i);
  });

  it('counts the engines block against the single-editor context budget', async () => {
    const { canonDigest } = await load(authoredUniverse());
    expect(() => __testing.assertEditorialPromptBudget({ canonDigest }, canonDigest.length - 1))
      .toThrow(/single-editor limit/i);
  });
});

describe('FableLoom editorial cast integrity (#6415)', () => {
  // Obviously-fake placeholder canon.
  const lead = {
    id: 'character-lead',
    name: 'Mara',
    role: 'protagonist',
    ghost: 'Lost the harbour crew on the deep line.',
    wound: 'Nobody came back for her.',
    lie: 'Asking for help is how couriers get killed.',
    want: 'Run the deep line alone and clear the debt.',
    need: 'Let the harbour crew carry half the run.',
    motivations: 'Clear the debt before the season closes.',
  };
  const spearCarrier = {
    id: 'character-dockhand',
    name: 'Dockhand',
    role: 'minor background dockhand',
    motivations: 'Finish the shift.',
    want: 'A quiet night.',
  };
  const explained = {
    id: 'character-auditor',
    name: 'The Auditor',
    role: 'antagonist',
    psychology: {
      assessment: 'unknown',
      assessmentNote: 'The story is told from outside this one. Its interior stays closed on purpose.',
    },
  };
  const offstage = { id: 'character-offstage', name: 'Never Seen', role: 'protagonist' };
  const universe = { characters: [lead, spearCarrier, explained, offstage] };

  const stagedLoom = () => {
    const loom = makeLoom();
    return {
      ...loom,
      universeId: 'universe-example',
      protagonistCharacterId: lead.id,
      episodes: loom.episodes.map((episode, index) => (index > 0 ? episode : {
        ...episode,
        nodes: episode.nodes.map((node, nodeIndex) => {
          if (nodeIndex === 1) {
            return {
              ...node,
              visualCanon: { mode: 'locked', characterAppearances: [{ characterId: spearCarrier.id }] },
            };
          }
          if (nodeIndex === 2) {
            return {
              ...node,
              visualCanon: { mode: 'locked', characterAppearances: [{ characterId: explained.id }] },
            };
          }
          return node;
        }),
      })),
    };
  };

  it('measures only the cast the story actually stages', () => {
    // The universe holds every character its author ever wrote. Handing the
    // editor binding depth rulings about people this loom never puts on screen
    // spends the block's budget saying nothing and invites findings against
    // scenes that do not exist.
    expect([...__testing.loomCastCharacterIds(stagedLoom())].sort())
      .toEqual([explained.id, spearCarrier.id, lead.id].sort());
    const speaking = { interactionWindow: { enabled: true, protagonistCharacterId: explained.id } };
    expect([...__testing.loomCastCharacterIds({ protagonistCharacterId: null, episodes: [{ nodes: [speaking] }] })])
      .toEqual([explained.id]);

    const report = __testing.loomCastIntegrityReport(stagedLoom(), universe);
    expect(report.coverage.map((row) => row.characterId).sort())
      .toEqual([explained.id, spearCarrier.id, lead.id].sort());
    expect(report.findings.some((finding) => finding.characterId === offstage.id)).toBe(false);
  });

  it('falls back to the linked cast when a loom has staged nobody yet', () => {
    // A loom with no protagonist and no visual bindings stages nobody, and an
    // empty block would silently exempt exactly the early stories that most
    // need the ruling.
    const unbound = { ...makeLoom(), universeId: 'universe-example', protagonistCharacterId: null };
    expect(__testing.loomCastIntegrityReport(unbound, universe).castCount)
      .toBe(universe.characters.length);
  });

  it('holds a spear-carrier and an explained unknown to lighter requirements', () => {
    const report = __testing.loomCastIntegrityReport(stagedLoom(), universe);
    const depths = Object.fromEntries(report.coverage.map((row) => [row.characterId, row.depth]));
    expect(depths[lead.id]).toBe('full');
    expect(depths[spearCarrier.id]).toBe('light');
    expect(depths[explained.id]).toBe('explained');
    // No manufactured trauma: the ONLY thing this block may report about a
    // declared minor role or an author-closed interior is nothing at all.
    const ownFields = (characterId) => report.findings
      .filter((finding) => finding.characterId === characterId)
      .map((finding) => finding.field);
    expect(ownFields(spearCarrier.id)).toEqual([]);
    expect(ownFields(explained.id)).toEqual([]);
    // And the lead's unwritten interior IS reported — the psychology profile is
    // the one thing no blank count or canon digest reaches.
    expect(ownFields(lead.id)).toContain('psychology');
  });

  it('renders the depth rulings as binding, in this surface\'s own terms', () => {
    const block = __testing.renderLoomCastIntegrity(
      __testing.loomCastIntegrityReport(stagedLoom(), universe),
      100_000,
    );
    expect(block).toContain('story-linked characters');
    expect(block).toContain('Depth rulings are BINDING');
    expect(block).toContain('**Dockhand** [light]');
    expect(block).toContain('**The Auditor** [explained]');
    expect(block).toContain('**Mara** [full]');
  });

  it('is carved out of the editorial budget, never added beside it', () => {
    // The whole "no budget growth" claim rests on this: the block can never
    // cost more than the budget it is subtracted from, so the digest that
    // receives the remainder is always offered a non-negative share.
    const report = __testing.loomCastIntegrityReport(stagedLoom(), universe);
    for (const budget of [200, 1_000, 500_000]) {
      expect(__testing.castIntegrityBudgetChars(budget)).toBeLessThanOrEqual(budget);
    }
    // Rows are dropped to fit; the header is the one line that always survives,
    // so a truncated block can never read to the editor as a clean cast.
    const tight = __testing.renderLoomCastIntegrity(report, 2_000);
    expect(tight.length).toBeLessThanOrEqual(2_000);
    expect(__testing.renderLoomCastIntegrity(report, 1)).toContain(
      "Depth rulings are BINDING",
    );
  });

  it('reports the cast integrity count without gating the autopilot on it', async () => {
    // A thin spear-carrier must not block a FableLoom run the way a broken
    // graph does — the editor is TOLD about it, the pass/fail contract is not.
    const withCast = await collectFableLoomEditorialDiagnostics(
      stagedLoom(),
      { universe, voiceProfiles: [], canonDigest: '' },
    );
    const withoutCast = await collectFableLoomEditorialDiagnostics(
      stagedLoom(),
      { universe: { characters: [] }, voiceProfiles: [], canonDigest: '' },
    );
    expect(withCast.stats.castCharacterCount).toBe(3);
    expect(withCast.stats.castIntegrityFindings).toBeGreaterThan(0);
    expect(withoutCast.stats.castIntegrityFindings).toBe(0);
    expect(withCast.passed).toBe(withoutCast.passed);
  });
});

describe('character evolution branch coverage in the editorial diagnostics (#6444)', () => {
  const dependencies = { universe: null, voiceProfiles: [], canonDigest: '' };

  const evolutionStage = (stageId, sceneKey) => ({
    stageId,
    characterChoice: 'She stops negotiating and walks onto the bridge.',
    evidence: { episodeId: 'episode-example', sceneKey },
  });

  const lensedLoom = (stages, outcome = 'full-change') => {
    const base = makeLoom();
    return sanitizeLoom({
      ...base,
      seriesPlan: {
        ...base.seriesPlan,
        characterEvolutions: [{
          characterId: 'chr-mara',
          characterName: 'Mara',
          evolution: { outcome, stages },
        }],
      },
    });
  };

  it('adds nothing at all to a loom that never opted into the lens', async () => {
    // The optional-lens non-negotiable, asserted as a literal baseline: a
    // pre-#6444 install's diagnostics must be byte-identical, so the coverage
    // block and every stat it contributes are omitted rather than nulled.
    const diagnostics = await collectFableLoomEditorialDiagnostics(makeLoom(), dependencies);

    expect(Object.hasOwn(diagnostics, 'evolutionCoverage')).toBe(false);
    expect(Object.keys(diagnostics.stats).filter((key) => /evolution/i.test(key))).toEqual([]);
    expect(__testing.diagnosticLines(diagnostics)).not.toMatch(/evolution/i);
    expect(__testing.compactEditorialDiagnostics(diagnostics).findings
      .some((finding) => finding.category === 'character')).toBe(false);
  });

  it('reports an unearned inheritance as a character finding without gating the run', async () => {
    // `left` and `right` rejoin at the ending scene, and only `left` proves the
    // commitment — a viewer who took `right` arrives having never watched it.
    const lensed = lensedLoom([evolutionStage('commitment-to-change', 'left')]);
    const plain = await collectFableLoomEditorialDiagnostics(makeLoom(), dependencies);
    const diagnostics = await collectFableLoomEditorialDiagnostics(lensed, dependencies);

    expect(diagnostics.evolutionCoverage.stats.unearnedInheritanceCount).toBe(1);
    expect(diagnostics.stats.evolutionCoverageStatus).toBe('findings');
    const characterFindings = __testing.compactEditorialDiagnostics(diagnostics).findings
      .filter((item) => item.category === 'character');
    // The rejoin scene is also this graph's only ending, so it is both the
    // inherited convergence and the ending the declared change never reaches.
    const inherited = characterFindings.find((item) => item.problem.includes('Buried Wire'));
    expect(inherited).toMatchObject({
      severity: 'medium', episodeId: 'episode-example', nodeId: 'ending',
    });
    expect(inherited.suggestion).toBeTruthy();
    expect(characterFindings.some((item) => item.problem.includes('Signal found'))).toBe(true);
    expect(characterFindings.every((item) => item.pathId)).toBe(true);
    // Reported, never gating — and the graph the editor is handed is untouched.
    expect(diagnostics.passed).toBe(plain.passed);
    expect(__testing.teleplayDigest(lensed)).toBe(__testing.teleplayDigest(makeLoom()));
  });

  it('carries an unreviewed lens through to the editor instead of a silent pass', async () => {
    const diagnostics = await collectFableLoomEditorialDiagnostics(
      lensedLoom([evolutionStage('final-proof', 'a-deleted-scene')]),
      dependencies,
    );

    expect(diagnostics.stats.evolutionCoverageStatus).toBe('unreviewed');
    expect(diagnostics.stats.unreviewedEvolutionLenses).toBe(1);
    expect(__testing.diagnosticLines(diagnostics)).toContain('Character evolution coverage: unreviewed');
  });
});

describe('plot points in a whole-series patch', () => {
  const planned = () => {
    const loom = makeLoom();
    loom.seriesPlan.plotPoints = [
      { id: 'plot-gate', kind: 'challenge', title: 'The gate', description: 'Open it.', episodeId: 'episode-example' },
      { id: 'plot-end', kind: 'beat', title: 'The end', description: 'It closes.', episodeId: null },
    ];
    return loom;
  };
  const patched = (plotPoints) => applyFableLoomEditorialPatch(planned(), {
    seriesPlan: { plotPoints },
  }).loom.seriesPlan.plotPoints;

  it('keeps the fields a returned item omits and drops an item that is not returned', () => {
    expect(patched([{ id: 'plot-gate', title: 'The sealed gate' }])).toEqual([
      { id: 'plot-gate', kind: 'challenge', title: 'The sealed gate', description: 'Open it.', episodeId: 'episode-example' },
    ]);
  });

  it('changes a kind the response states', () => {
    expect(patched([{ id: 'plot-gate', kind: 'beat' }])[0].kind).toBe('beat');
  });
});
