import { describe, expect, it } from 'vitest';
import {
  analyzeLoomPlaythroughs,
  buildLoomPlaythroughPromptDigest,
  enumerateEpisodePlaythroughs,
  PLAYTEST_ISSUE_CODES,
  PLAYTEST_PROMPT_TRUNCATION_MARKER,
} from './fableLoomPlaytest.js';

const transition = (id, targetNodeId, intent) => ({ id, targetNodeId, intent, triggers: [] });

const branchingEpisode = () => ({
  id: 'episode-1',
  number: 1,
  title: 'Example Episode',
  startNodeId: 'opening',
  nodes: [
    {
      id: 'opening', title: 'Opening', prose: 'The signal splits in two.', playbackMode: 'decision',
      audienceConnection: 'connected', isEnding: false,
      transitions: [
        transition('take-left', 'left', 'Take the left route'),
        transition('take-right', 'right', 'Take the right route'),
      ],
    },
    {
      id: 'left', title: 'Left Route', prose: 'The traveler crosses the glass bridge.', playbackMode: 'cut',
      audienceConnection: 'disconnected', isEnding: false,
      transitions: [transition('left-end', 'ending', 'Continue')],
    },
    {
      id: 'right', title: 'Right Route', prose: 'The traveler follows the buried wire.', playbackMode: 'cut',
      audienceConnection: 'disconnected', isEnding: false,
      transitions: [transition('right-end', 'ending', 'Continue')],
    },
    {
      id: 'ending', title: 'Shared Ending', prose: 'Both routes reveal the same beacon.',
      playbackMode: 'decision', audienceConnection: 'connected', isEnding: true,
      endingLabel: 'Beacon found', transitions: [],
    },
  ],
});

/** `depth` two-way choices in a row. Both ways of a choice are scenes of their own that lead to the next one. */
const choicesInARow = (depth, id = 'episode-1') => {
  const levels = Array.from({ length: depth }, (_, index) => `${id}-choice-${index + 1}`);
  return {
    id,
    startNodeId: levels[0],
    nodes: [
      ...levels.flatMap((level, index) => {
        const next = levels[index + 1] || `${id}-ending`;
        const side = (name) => ({
          id: `${level}-${name}`, title: name, prose: name, playbackMode: 'cut', audienceConnection: 'connected',
          isEnding: false, transitions: [transition(`${level}-${name}-on`, next, 'continue')],
        });
        return [{
          id: level, title: level, prose: level, playbackMode: 'decision', audienceConnection: 'connected', isEnding: false,
          transitions: ['left', 'right'].map((name) => transition(`${level}-to-${name}`, `${level}-${name}`, name)),
        }, side('left'), side('right')];
      }),
      {
        id: `${id}-ending`, title: 'Ending', prose: 'It ends.', playbackMode: 'decision',
        audienceConnection: 'connected', isEnding: true, endingLabel: 'End', transitions: [],
      },
    ],
  };
};

describe('enumerateEpisodePlaythroughs', () => {
  it('exercises every branch through convergence and records ending coverage', () => {
    const report = enumerateEpisodePlaythroughs(branchingEpisode());

    expect(report.stats).toMatchObject({
      variationCount: 2,
      endingVariationCount: 2,
      nonEndingVariationCount: 0,
      visitedNodeCount: 4,
      visitedTransitionCount: 4,
      transitionCount: 4,
      enumerationComplete: true,
      passed: true,
    });
    expect(report.paths.map((path) => path.transitionIds)).toEqual([
      ['take-left', 'left-end'],
      ['take-right', 'right-end'],
    ]);
    expect(report.stats.endingCounts).toEqual({ ending: 2 });
  });

  it('accepts a way back to an earlier scene while an ending stays reachable, and reports a loop without a way out', () => {
    const scene = (id, targets) => ({
      id, title: id, prose: `The ${id}.`, playbackMode: targets.length > 1 ? 'decision' : 'cut',
      audienceConnection: 'connected', isEnding: false,
      transitions: targets.map((target) => transition(`${id}-${target}`, target, `Go to the ${target}`)),
    });
    const ending = branchingEpisode().nodes.at(-1);
    const story = (nodes) => enumerateEpisodePlaythroughs({ id: 'episode-1', startNodeId: 'hall', nodes: [...nodes, ending] });

    const desk = story([scene('hall', ['desk', 'ending']), scene('desk', ['hall'])]);
    expect(desk.issues).toEqual([]);
    expect(desk.stats).toMatchObject({ passed: true, enumerationComplete: true, visitedTransitionCount: 3 });
    expect(desk.paths.map((path) => [path.nodeIds.join(' '), path.termination])).toEqual([
      ['hall desk hall', 'loops-back'], ['hall ending', 'ending'],
    ]);

    const trap = story([scene('hall', ['desk', 'ending']), scene('desk', ['chair']), scene('chair', ['desk'])]);
    expect(trap.stats).toMatchObject({ passed: false, nonEndingVariationCount: 1 });
    expect(trap.issues).toEqual([expect.objectContaining({
      code: PLAYTEST_ISSUE_CODES.NON_TERMINATING_CYCLE, severity: 'error', nodeId: 'desk', transitionId: 'chair-desk',
    })]);
  });

  it.each([7, 8])('passes %i choices in a row with a selection of routes that uses every path', (depth) => {
    const report = enumerateEpisodePlaythroughs(choicesInARow(depth));

    expect(report.stats).toMatchObject({
      passed: true, enumerationComplete: false, errorCount: 0,
      transitionCount: depth * 4, visitedTransitionCount: depth * 4, nonEndingVariationCount: 0,
    });
    expect(report.issues).toEqual([expect.objectContaining({
      code: PLAYTEST_ISSUE_CODES.VARIATION_LIMIT, message: expect.stringContaining('selection'),
    })]);
  });

  it('still finds every defect of a story with too many routes to list', () => {
    const defects = (change) => {
      const episode = choicesInARow(8);
      change(Object.fromEntries(episode.nodes.map((node) => [node.id.replace('episode-1-', ''), node])), episode);
      const report = enumerateEpisodePlaythroughs(episode);
      expect(report.stats).toMatchObject({ passed: false, enumerationComplete: false });
      return report.issues.filter((issue) => issue.severity === 'error').map((issue) => [issue.code, issue.nodeId]);
    };

    expect(defects((nodes) => { nodes['choice-8-right'].transitions = []; }))
      .toEqual([[PLAYTEST_ISSUE_CODES.DEAD_END, 'episode-1-choice-8-right']]);
    expect(defects((nodes) => { nodes['choice-8-right'].transitions[0].targetNodeId = 'gone'; }))
      .toEqual([[PLAYTEST_ISSUE_CODES.DANGLING_PATH, 'episode-1-choice-8-right']]);
    expect(defects((nodes) => { nodes['choice-8-right'].transitions[0].targetNodeId = nodes['choice-8-right'].id; }))
      .toEqual([[PLAYTEST_ISSUE_CODES.NON_TERMINATING_CYCLE, 'episode-1-choice-8-right']]);
    expect(defects((nodes, episode) => { episode.nodes.push({ ...nodes.ending, id: 'orphan' }); }))
      .toEqual([[PLAYTEST_ISSUE_CODES.UNCOVERED_NODE, 'orphan']]);
  });

  it('makes a variation cap explicit and marks untested paths as warnings', () => {
    const episode = branchingEpisode();
    episode.nodes[0].transitions = [
      transition('to-a', 'a', 'A'),
      transition('to-b', 'b', 'B'),
      transition('to-c', 'c', 'C'),
    ];
    episode.nodes = [
      episode.nodes[0],
      ...['a', 'b', 'c'].map((id) => ({
        id, title: id.toUpperCase(), prose: `${id} ending`, playbackMode: 'decision',
        audienceConnection: 'connected', isEnding: true, endingLabel: id, transitions: [],
      })),
    ];

    const report = enumerateEpisodePlaythroughs(episode, { maxPaths: 2 });

    expect(report.stats).toMatchObject({ variationCount: 2, enumerationComplete: false, passed: false });
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: PLAYTEST_ISSUE_CODES.VARIATION_LIMIT, severity: 'warning' }),
      expect.objectContaining({ code: PLAYTEST_ISSUE_CODES.UNCOVERED_TRANSITION, severity: 'warning' }),
    ]));
  });

  it('fails an exhaustive run when an authored scene and ending are unreachable', () => {
    const episode = branchingEpisode();
    episode.nodes.push({
      id: 'orphan', title: 'Orphan Ending', prose: 'No route reaches this ending.',
      playbackMode: 'decision', audienceConnection: 'connected', isEnding: true,
      endingLabel: 'Unreachable', transitions: [],
    });

    const report = enumerateEpisodePlaythroughs(episode);

    expect(report.stats).toMatchObject({
      nodeCount: 5,
      visitedNodeCount: 4,
      passed: false,
      endingCounts: { ending: 2, orphan: 0 },
    });
    expect(report.issues).toContainEqual(expect.objectContaining({
      code: PLAYTEST_ISSUE_CODES.UNCOVERED_NODE,
      severity: 'error',
      nodeId: 'orphan',
    }));
  });

  it('counts transition records by owning scene even when ids repeat', () => {
    const episode = branchingEpisode();
    episode.nodes[0].transitions[0].id = 'branch';
    episode.nodes[0].transitions[1].id = 'branch';
    episode.nodes[1].transitions[0].id = 'finish';
    episode.nodes[2].transitions[0].id = 'finish';

    const report = enumerateEpisodePlaythroughs(episode);

    expect(report.stats).toMatchObject({
      transitionCount: 4,
      visitedTransitionCount: 4,
      passed: true,
    });
    expect(report.issues.some((issue) => issue.code === PLAYTEST_ISSUE_CODES.UNCOVERED_TRANSITION)).toBe(false);
    expect(report.paths.map((path) => path.transitionIds)).toEqual([
      ['branch', 'finish'],
      ['branch', 'finish'],
    ]);
  });
});

describe('analyzeLoomPlaythroughs', () => {
  it('aggregates episode coverage', () => {
    const episode = branchingEpisode();
    const loom = { participationMode: 'helper', episodes: [episode] };
    const report = analyzeLoomPlaythroughs(loom);

    expect(report).toMatchObject({
      passed: true,
      complete: true,
      stats: { episodeCount: 1, variationCount: 2, visitedTransitionCount: 4 },
    });
  });

  it('shares the routes of a story between its episodes', () => {
    const episodes = Array.from({ length: 5 }, (_, index) => choicesInARow(6, `episode-${index + 1}`));
    const report = analyzeLoomPlaythroughs({ participationMode: 'protagonist', episodes });

    expect(report).toMatchObject({ passed: true, stats: { transitionCount: 120, visitedTransitionCount: 120 } });
    expect(report.stats.variationCount).toBeLessThanOrEqual(256);
  });

  it('bounds maximal authored labels and reports when every trace cannot fit', () => {
    const sharedNodes = Array.from({ length: 103 }, (_, index) => ({
      id: `node-${index + 1}`,
      title: 'T'.repeat(300),
      prose: 'The route continues.',
      playbackMode: index === 102 ? 'decision' : 'cut',
      audienceConnection: 'connected',
      isEnding: false,
      transitions: index === 102 ? [] : [transition(
        `transition-${index + 1}`,
        `node-${index + 2}`,
        'I'.repeat(120),
      )],
    }));
    const endings = Array.from({ length: 96 }, (_, index) => ({
      id: `ending-${index + 1}`,
      title: 'E'.repeat(300),
      prose: 'The route resolves.',
      playbackMode: 'decision',
      audienceConnection: 'connected',
      isEnding: true,
      endingLabel: `Ending ${index + 1}`,
      transitions: [],
    }));
    sharedNodes.at(-1).transitions = endings.map((ending, index) => transition(
      `ending-transition-${index + 1}`,
      ending.id,
      'I'.repeat(120),
    ));
    const episode = {
      id: 'maximal-episode',
      number: 1,
      title: 'Maximal Episode',
      startNodeId: 'node-1',
      nodes: [...sharedNodes, ...endings],
    };
    const loom = { participationMode: 'protagonist', episodes: [episode] };
    const report = analyzeLoomPlaythroughs(loom);
    const complete = buildLoomPlaythroughPromptDigest(loom, report, { maxChars: 400_000 });
    const bounded = buildLoomPlaythroughPromptDigest(loom, report, { maxChars: 20_000 });

    expect(complete.complete).toBe(true);
    expect(complete.text.length).toBeLessThanOrEqual(400_000);
    expect(complete.includedVariationCount).toBe(96);
    expect(bounded.complete).toBe(false);
    expect(bounded.text.length).toBeLessThanOrEqual(20_000);
    expect(bounded.text).toContain(PLAYTEST_PROMPT_TRUNCATION_MARKER);
  });

  it('enforces one variation budget across a branch-heavy series', () => {
    const episodes = Array.from({ length: 30 }, (_, episodeIndex) => {
      const id = `episode-${episodeIndex + 1}`;
      const endNodes = Array.from({ length: 12 }, (_, pathIndex) => ({
        id: `${id}-end-${pathIndex + 1}`,
        title: `Ending ${pathIndex + 1}`,
        prose: 'The route resolves.',
        playbackMode: 'decision',
        audienceConnection: 'connected',
        isEnding: true,
        endingLabel: `Ending ${pathIndex + 1}`,
        transitions: [],
      }));
      return {
        id,
        number: episodeIndex + 1,
        title: `Episode ${episodeIndex + 1}`,
        startNodeId: `${id}-opening`,
        nodes: [{
          id: `${id}-opening`,
          title: 'Opening',
          prose: 'Twelve routes open.',
          playbackMode: 'decision',
          audienceConnection: 'connected',
          isEnding: false,
          transitions: endNodes.map((node, pathIndex) => transition(
            `${id}-path-${pathIndex + 1}`,
            node.id,
            `Choose route ${pathIndex + 1}`,
          )),
        }, ...endNodes],
      };
    });

    const report = analyzeLoomPlaythroughs({ participationMode: 'protagonist', episodes }, {
      maxPaths: 256,
    });

    expect(report.stats.variationCount).toBeLessThanOrEqual(256);
    expect(report.episodes.every((episode) => episode.stats.variationCount >= 1)).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.episodes.some((episode) => (
      episode.issues.some((issue) => issue.code === PLAYTEST_ISSUE_CODES.VARIATION_LIMIT)
    ))).toBe(true);
  });
});
