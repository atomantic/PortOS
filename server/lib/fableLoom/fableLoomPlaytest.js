/**
 * FableLoom branching-playthrough test harness.
 *
 * FableLoom branching-playthrough harness: bounded path enumeration, ending/loop/coverage
 * diagnostics, aggregate loom reports, and compact traces for narrative-quality review.
 *
 * This is intentionally deterministic and side-effect free: it walks the
 * paths through an episode graph, records the exact choices taken, and
 * reports coverage/non-termination before an optional AI story editor judges
 * the resulting narrative paths. The service layer owns that AI review.
 *
 * An episode passes when its routes use every scene and path and none of them
 * is stuck. It does not have to list every combination of choices, because
 * their number doubles with each choice.
 */

import { asArray } from '../arrayUtils.js';
import { analyzeEpisodeGraph } from './fableLoomGraph.js';
import { isNonBlankStr } from '../textUtils.js';

export const FABLELOOM_PLAYTEST_LIMITS = Object.freeze({
  DEFAULT_MAX_PATHS: 96,
  MAX_PATHS: 256,
  MAX_TOTAL_PATHS: 256,
  DEFAULT_PROMPT_MAX_CHARS: 400_000,
  MAX_PROMPT_MAX_CHARS: 1_000_000,
});

export const PLAYTEST_PROMPT_TRUNCATION_MARKER = '[PLAYTHROUGH TRACE INCOMPLETE]';

export const PLAYTEST_ISSUE_CODES = Object.freeze({
  NO_START: 'NO_START',
  DANGLING_PATH: 'DANGLING_PATH',
  DEAD_END: 'DEAD_END',
  NON_TERMINATING_CYCLE: 'NON_TERMINATING_CYCLE',
  VARIATION_LIMIT: 'VARIATION_LIMIT',
  UNCOVERED_NODE: 'UNCOVERED_NODE',
  UNCOVERED_TRANSITION: 'UNCOVERED_TRANSITION',
});

const boundedInteger = (value, fallback, max) => (
  Number.isInteger(value) ? Math.max(1, Math.min(max, value)) : fallback
);

const transitionKey = (nodeId, transition, index) => (
  isNonBlankStr(transition?.id) ? transition.id : `${nodeId}:transition-${index + 1}`
);

const transitionCoverageKey = (nodeId, transitionId, index) => (
  `${nodeId}\u0000${index}\u0000${transitionId}`
);

const publicPath = (path, index) => ({
  id: `path-${index + 1}`,
  nodeIds: path.nodeIds,
  transitionIds: path.choices.map((choice) => choice.transitionId),
  choices: path.choices,
  termination: path.termination,
  ended: path.termination === 'ending',
  endingNodeId: path.endingNodeId || null,
  endingLabel: path.endingLabel || '',
  sceneCount: path.nodeIds.length,
  ...(path.problemNodeId ? { problemNodeId: path.problemNodeId } : {}),
  ...(path.problemTransitionId ? { problemTransitionId: path.problemTransitionId } : {}),
});

/** For each scene that a viewer can reach, the path on the shortest way to it. The opening has none. */
const waysFromOpening = (byId, startNodeId) => {
  const ways = new Map([[startNodeId, null]]);
  for (const nodeId of ways.keys()) {
    const node = byId.get(nodeId);
    if (node.isEnding) continue;
    asArray(node.transitions).forEach((transition, index) => {
      const target = transition?.targetNodeId;
      if (byId.has(target) && !ways.has(target)) ways.set(target, { nodeId, index });
    });
  }
  return ways;
};

/** For each scene that an ending can be reached from, the path on the shortest way to one. Endings have none. */
const waysToEnding = (nodes) => {
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  for (const node of nodes) {
    if (node.isEnding) continue;
    asArray(node.transitions).forEach((transition, index) => {
      incoming.get(transition?.targetNodeId)?.push({ nodeId: node.id, index });
    });
  }
  const ways = new Map(nodes.filter((node) => node.isEnding).map((node) => [node.id, null]));
  for (const target of ways.keys()) {
    for (const { nodeId, index } of incoming.get(target)) {
      if (!ways.has(nodeId)) ways.set(nodeId, index);
    }
  }
  return ways;
};

const choose = (route, node, index) => {
  const transition = node.transitions[index];
  const transitionId = transitionKey(node.id, transition, index);
  return {
    nodeIds: route.nodeIds,
    choices: [...route.choices, {
      nodeId: node.id,
      transitionId,
      intent: transition?.intent || '',
      automatic: node.playbackMode === 'cut',
    }],
    coverageKeys: [...route.coverageKeys, transitionCoverageKey(node.id, transitionId, index)],
  };
};

/**
 * Continue a route into a scene. The result has a `termination` when the route stops there. Coming back to a
 * scene is a problem only when no ending can be reached from it. Otherwise the viewer can still go on, and
 * the other routes show how.
 */
const arrive = (route, nodeId, byId, toEnding, { mayReturn = false } = {}) => {
  const problemTransitionId = route.choices.at(-1)?.transitionId;
  const node = byId.get(nodeId);
  if (!node) {
    return { ...route, termination: 'dangling-path', problemNodeId: route.nodeIds.at(-1), problemTransitionId };
  }
  const next = { ...route, nodeIds: [...route.nodeIds, nodeId] };
  if (node.isEnding) {
    return { ...next, termination: 'ending', endingNodeId: nodeId, endingLabel: node.endingLabel || node.title || '' };
  }
  if (!asArray(node.transitions).length) return { ...next, termination: 'dead-end', problemNodeId: nodeId };
  if (!route.nodeIds.includes(nodeId)) return next;
  if (!toEnding.has(nodeId)) return { ...next, termination: 'cycle', problemNodeId: nodeId, problemTransitionId };
  return mayReturn ? next : { ...next, termination: 'loops-back' };
};

/** Every route from the opening, in the order of the choices, or null when there are more than `maxPaths`. */
const everyRoute = (opening, byId, toEnding, maxPaths) => {
  if (opening.termination) return [opening];
  const routes = [];
  const walk = (route) => {
    const node = byId.get(route.nodeIds.at(-1));
    return node.transitions.every((transition, index) => {
      if (routes.length >= maxPaths) return false;
      const next = arrive(choose(route, node, index), transition?.targetNodeId, byId, toEnding);
      if (!next.termination) return walk(next);
      routes.push(next);
      return true;
    });
  };
  return walk(opening) ? routes : null;
};

/**
 * Routes that together use every path, up to `maxPaths`. For a path that no route uses yet, this is the
 * shortest way to it and then the shortest way to an ending.
 */
const coveringRoutes = (opening, byId, fromOpening, toEnding, maxPaths) => {
  const covered = new Set();
  const routes = [];
  for (const [nodeId] of fromOpening) {
    const node = byId.get(nodeId);
    if (node.isEnding) continue;
    for (const [index, transition] of asArray(node.transitions).entries()) {
      if (covered.has(transitionCoverageKey(nodeId, transitionKey(nodeId, transition, index), index))) continue;
      if (routes.length >= maxPaths) return routes;
      const steps = [index];
      for (let way = fromOpening.get(nodeId); way; way = fromOpening.get(way.nodeId)) steps.unshift(way.index);
      let route = opening;
      while (!route.termination) {
        const scene = byId.get(route.nodeIds.at(-1));
        const step = steps.shift() ?? toEnding.get(scene.id) ?? 0;
        route = arrive(choose(route, scene, step), scene.transitions[step]?.targetNodeId, byId, toEnding, { mayReturn: true });
      }
      routes.push(route);
      route.coverageKeys.forEach((key) => covered.add(key));
    }
  }
  return routes;
};

/** Test the routes through one episode graph: all of them, or a selection that uses every path when there are too many. */
export function enumerateEpisodePlaythroughs(episode, options = {}) {
  const nodes = asArray(episode?.nodes);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const maxPaths = boundedInteger(
    options.maxPaths,
    FABLELOOM_PLAYTEST_LIMITS.DEFAULT_MAX_PATHS,
    FABLELOOM_PLAYTEST_LIMITS.MAX_PATHS,
  );
  const structural = analyzeEpisodeGraph(episode, options.graphOptions);
  const startNodeId = byId.has(episode?.startNodeId) ? episode.startNodeId : null;
  const fromOpening = startNodeId ? waysFromOpening(byId, startNodeId) : new Map();
  const toEnding = waysToEnding(nodes);
  const opening = startNodeId
    ? arrive({ nodeIds: [], choices: [], coverageKeys: [] }, startNodeId, byId, toEnding)
    : null;
  const allRoutes = opening ? everyRoute(opening, byId, toEnding, maxPaths) : [];
  const enumerationComplete = allRoutes !== null;
  const routes = allRoutes ?? coveringRoutes(opening, byId, fromOpening, toEnding, maxPaths);

  const paths = routes.map(publicPath);
  const visitedNodeIds = new Set(paths.flatMap((path) => path.nodeIds));
  const visitedTransitionKeys = new Set(routes.flatMap((route) => route.coverageKeys));
  const allTransitions = nodes.flatMap((node) => asArray(node.transitions).map((transition, index) => ({
    nodeId: node.id,
    transitionId: transitionKey(node.id, transition, index),
    coverageKey: transitionCoverageKey(node.id, transitionKey(node.id, transition, index), index),
    targetNodeId: transition?.targetNodeId || null,
  })));
  const uncoveredTransitions = allTransitions.filter((transition) => (
    !visitedTransitionKeys.has(transition.coverageKey)
  ));
  const uncoveredNodes = nodes.filter((node) => !visitedNodeIds.has(node.id));
  const everythingCovered = !uncoveredNodes.length && !uncoveredTransitions.length;
  const issues = [];
  const push = (code, severity, message, extra = {}) => issues.push({ code, severity, message, ...extra });

  if (!startNodeId) {
    push(PLAYTEST_ISSUE_CODES.NO_START, 'error', 'Playthrough testing cannot start because the opening scene is missing.');
  }
  for (const path of paths) {
    if (path.termination === 'dangling-path') {
      push(PLAYTEST_ISSUE_CODES.DANGLING_PATH, 'error', `Variation ${path.id} follows a path to a missing scene.`, {
        pathId: path.id,
        nodeId: path.problemNodeId,
        ...(path.problemTransitionId ? { transitionId: path.problemTransitionId } : {}),
      });
    } else if (path.termination === 'dead-end') {
      push(PLAYTEST_ISSUE_CODES.DEAD_END, 'error', `Variation ${path.id} stops at a scene that is not an ending.`, {
        pathId: path.id,
        nodeId: path.problemNodeId,
      });
    } else if (path.termination === 'cycle') {
      push(PLAYTEST_ISSUE_CODES.NON_TERMINATING_CYCLE, 'error', `Variation ${path.id} repeats scenes that no ending can be reached from.`, {
        pathId: path.id,
        nodeId: path.problemNodeId,
        ...(path.problemTransitionId ? { transitionId: path.problemTransitionId } : {}),
      });
    }
  }
  if (!enumerationComplete) {
    push(
      PLAYTEST_ISSUE_CODES.VARIATION_LIMIT,
      'warning',
      `This episode has more than ${maxPaths} variations, so the report lists a selection of them. ${everythingCovered
        ? 'The selection uses every scene and path.'
        : 'The limit leaves some scenes or paths untested.'}`,
    );
  }
  // Only the limit can leave out something that a viewer can reach.
  for (const node of uncoveredNodes) {
    push(
      PLAYTEST_ISSUE_CODES.UNCOVERED_NODE,
      fromOpening.has(node.id) ? 'warning' : 'error',
      'A story scene was not reached by any generated playthrough variation.',
      { nodeId: node.id },
    );
  }
  for (const transition of uncoveredTransitions) {
    const { coverageKey: _coverageKey, ...publicTransition } = transition;
    push(
      PLAYTEST_ISSUE_CODES.UNCOVERED_TRANSITION,
      fromOpening.has(transition.nodeId) && !byId.get(transition.nodeId).isEnding ? 'warning' : 'error',
      'A story path was not exercised by the generated playthrough variations.',
      publicTransition,
    );
  }

  const endingCounts = Object.fromEntries(nodes.filter((node) => node.isEnding).map((node) => [
    node.id,
    paths.filter((path) => path.endingNodeId === node.id).length,
  ]));
  const errorCount = issues.filter((issue) => issue.severity === 'error').length;
  const warningCount = issues.filter((issue) => issue.severity === 'warning').length;
  return {
    episodeId: episode?.id || null,
    structural,
    paths,
    issues,
    stats: {
      variationCount: paths.length,
      endingVariationCount: paths.filter((path) => path.ended).length,
      // A route that comes back to a scene with a way out is neither an ending nor stuck.
      nonEndingVariationCount: paths.filter((path) => !['ending', 'loops-back'].includes(path.termination)).length,
      nodeCount: nodes.length,
      visitedNodeCount: visitedNodeIds.size,
      transitionCount: allTransitions.length,
      visitedTransitionCount: visitedTransitionKeys.size,
      endingCounts,
      errorCount,
      warningCount,
      enumerationComplete,
      passed: everythingCovered
        && errorCount === 0
        && structural.stats.errorCount === 0
        && paths.length > 0,
    },
  };
}

/** Aggregate the deterministic harness across every episode in a loom. */
export function analyzeLoomPlaythroughs(loom, options = {}) {
  const sourceEpisodes = asArray(loom?.episodes);
  const perEpisodeMaxPaths = boundedInteger(
    options.maxPaths,
    FABLELOOM_PLAYTEST_LIMITS.DEFAULT_MAX_PATHS,
    FABLELOOM_PLAYTEST_LIMITS.MAX_PATHS,
  );
  let remainingPaths = FABLELOOM_PLAYTEST_LIMITS.MAX_TOTAL_PATHS;
  const episodes = sourceEpisodes.map((episode, index) => {
    // An early branch-heavy episode takes only its share, and what it leaves
    // over goes to the later ones. The series-wide cap keeps API responses and
    // AI review prompts bounded even at the record limits.
    const episodeMaxPaths = Math.max(1, Math.min(
      perEpisodeMaxPaths,
      Math.floor(remainingPaths / (sourceEpisodes.length - index)),
    ));
    const report = enumerateEpisodePlaythroughs(episode, {
      ...options,
      maxPaths: episodeMaxPaths,
      graphOptions: {
        participationMode: loom?.participationMode,
        requireAudienceIntroduction: index === 0,
      },
    });
    remainingPaths -= report.stats.variationCount;
    return {
      number: episode.number || index + 1,
      title: episode.title || `Episode ${episode.number || index + 1}`,
      ...report,
    };
  });
  const errorCount = episodes.reduce((total, episode) => (
    total + episode.stats.errorCount + episode.structural.stats.errorCount
  ), 0);
  const warningCount = episodes.reduce((total, episode) => (
    total + episode.stats.warningCount + episode.structural.stats.warningCount
  ), 0);
  return {
    passed: episodes.length > 0 && episodes.every((episode) => episode.stats.passed),
    complete: episodes.length > 0 && episodes.every((episode) => episode.stats.enumerationComplete),
    stats: {
      episodeCount: episodes.length,
      variationCount: episodes.reduce((total, episode) => total + episode.stats.variationCount, 0),
      endingVariationCount: episodes.reduce((total, episode) => total + episode.stats.endingVariationCount, 0),
      nonEndingVariationCount: episodes.reduce((total, episode) => total + episode.stats.nonEndingVariationCount, 0),
      nodeCount: episodes.reduce((total, episode) => total + episode.stats.nodeCount, 0),
      visitedNodeCount: episodes.reduce((total, episode) => total + episode.stats.visitedNodeCount, 0),
      transitionCount: episodes.reduce((total, episode) => total + episode.stats.transitionCount, 0),
      visitedTransitionCount: episodes.reduce((total, episode) => total + episode.stats.visitedTransitionCount, 0),
      errorCount,
      warningCount,
    },
    episodes,
  };
}

const choiceDigestKey = (choice, targetNodeId) => [
  choice?.nodeId || '',
  choice?.transitionId || '',
  targetNodeId || '',
  choice?.automatic === true ? 'auto' : 'choice',
  choice?.intent || '',
].join('\u0000');

/**
 * Build bounded path traces for the AI playthrough-quality stage.
 *
 * Scene and choice legends keep long authored labels out of every repeated
 * path. The result says explicitly when the caller's context budget cannot
 * hold every variation; service callers fail closed rather than presenting a
 * partial review as whole-series quality assurance.
 */
export function buildLoomPlaythroughPromptDigest(loom, report, options = {}) {
  const maxChars = boundedInteger(
    options.maxChars,
    FABLELOOM_PLAYTEST_LIMITS.DEFAULT_PROMPT_MAX_CHARS,
    FABLELOOM_PLAYTEST_LIMITS.MAX_PROMPT_MAX_CHARS,
  );
  const episodesById = new Map(asArray(loom?.episodes).map((episode) => [episode.id, episode]));
  const episodeSections = [];
  const totalVariationCount = asArray(report?.episodes).reduce((total, episode) => (
    total + asArray(episode?.paths).length
  ), 0);
  let includedVariationCount = 0;

  for (const episodeReport of asArray(report?.episodes)) {
    const episode = episodesById.get(episodeReport.episodeId);
    const nodesById = new Map(asArray(episode?.nodes).map((node) => [node.id, node]));
    const nodeIds = [...new Set(asArray(episodeReport.paths).flatMap((path) => path.nodeIds))];
    const nodeAliases = new Map(nodeIds.map((nodeId, index) => [nodeId, `N${index + 1}`]));
    const choicesByKey = new Map();
    asArray(episodeReport.paths).forEach((path) => {
      asArray(path.choices).forEach((choice, index) => {
        const targetNodeId = path.nodeIds[index + 1] || null;
        const key = choiceDigestKey(choice, targetNodeId);
        if (!choicesByKey.has(key)) choicesByKey.set(key, { choice, targetNodeId });
      });
    });
    const choiceAliases = new Map([...choicesByKey.keys()].map((key, index) => [key, `C${index + 1}`]));
    const sceneLegend = nodeIds.map((nodeId) => {
      const node = nodesById.get(nodeId);
      return `${nodeAliases.get(nodeId)} = [${nodeId}] ${node?.title || 'Untitled scene'}`;
    });
    const choiceLegend = [...choicesByKey.entries()].map(([key, { choice, targetNodeId }]) => [
      `${choiceAliases.get(key)} = [${choice?.transitionId || 'unlabeled'}]`,
      `${nodeAliases.get(choice?.nodeId) || `[${choice?.nodeId || '?'}]`} -> ${nodeAliases.get(targetNodeId) || `[${targetNodeId || '?'}]`};`,
      `${choice?.automatic ? 'auto' : 'choice'}; intent: ${choice?.intent || '(unlabeled)'}`,
    ].join(' '));
    const traces = asArray(episodeReport.paths).map((path) => {
      const beats = path.nodeIds.flatMap((nodeId, index) => {
        const nodeAlias = nodeAliases.get(nodeId) || `[${nodeId}]`;
        const choice = path.choices[index];
        if (!choice) return [nodeAlias];
        const key = choiceDigestKey(choice, path.nodeIds[index + 1] || null);
        return [nodeAlias, `-${choiceAliases.get(key) || `[${choice.transitionId || '?'}]`}->`];
      });
      const end = path.ended
        ? `END ${nodeAliases.get(path.endingNodeId) || `[${path.endingNodeId}]`}`
        : path.termination === 'loops-back' ? 'LOOPS BACK (an ending stays reachable)' : `STOPPED ${path.termination}`;
      return `[${path.id}] ${[...beats, end].join(' ')}`;
    });
    const section = [
      `## Episode ${episodeReport.number}: ${episodeReport.title}`,
      `${episodeReport.stats.variationCount} variation(s); ${episodeReport.stats.visitedTransitionCount}/${episodeReport.stats.transitionCount} paths exercised; exhaustive: ${episodeReport.stats.enumerationComplete ? 'yes' : 'no, a selection'}`,
      'Scene aliases:',
      ...sceneLegend,
      'Choice aliases:',
      ...choiceLegend,
      'Variations:',
      ...traces,
    ].join('\n');
    const candidate = [...episodeSections, section].join('\n\n');
    if (candidate.length > maxChars) break;
    episodeSections.push(section);
    includedVariationCount += traces.length;
  }

  const complete = includedVariationCount === totalVariationCount;
  if (complete) {
    return {
      text: episodeSections.join('\n\n'),
      complete,
      includedVariationCount,
      totalVariationCount,
      maxChars,
    };
  }

  const markerText = () => `${PLAYTEST_PROMPT_TRUNCATION_MARKER} Included ${includedVariationCount}/${totalVariationCount} variations within the ${maxChars}-character digest budget.`;
  while (episodeSections.length && [...episodeSections, markerText()].join('\n\n').length > maxChars) {
    const removed = episodeSections.pop();
    const removedMatch = removed.match(/^## Episode[\s\S]*?\n(\d+) variation\(s\);/);
    includedVariationCount -= Number(removedMatch?.[1] || 0);
  }
  return {
    text: [...episodeSections, markerText()].join('\n\n').slice(0, maxChars),
    complete: false,
    includedVariationCount,
    totalVariationCount,
    maxChars,
  };
}
