import { expect, it } from 'vitest';
import { guardCorpus } from '../../../../scripts/lib/guardCorpus.js';

const CLUSTER_THRESHOLD = 8;
// Lower ceilings and grandfathered counts when moving modules out. Drop a
// grandfathered prefix once it falls below the threshold.
const FLAT_LIMITS = {
  'server/lib': {
    ceiling: 1105,
    clusters: {
      api: 8, character: 11, code: 11, creative: 9, git: 10, greybox: 9,
      image: 23, local: 19, media: 15, model: 16, peer: 9, pipeline: 9,
      post: 14, process: 8, quota: 10, story: 13, storyboard: 11, task: 13,
      tui: 8, universe: 12, video: 26, voice: 10,
    },
  },
  'server/services': {
    ceiling: 776,
    clusters: {
      app: 24, database: 8, fleet: 8, goal: 8, image: 9, local: 19, media: 23,
      message: 11, model: 20, music: 17, pr: 10, quota: 9, review: 12, task: 19,
      universe: 19,
    },
  },
  'server/routes': {
    ceiling: 261,
    clusters: { brain: 16, catalog: 10, cos: 14, meatspace: 10, media: 8, music: 19, video: 11 },
  },
  'client/src/components/musicVideo': {
    ceiling: 303,
    clusters: { cast: 9, project: 8, publish: 10, scene: 56, shot: 24, use: 24 },
  },
  'server/services/musicVideo': {
    ceiling: 249,
    clusters: { cast: 18, document: 8, lyric: 11, production: 10, project: 10, render: 11, shot: 11 },
  },
};

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(?:test|spec)\.[^.]+$/;
// First word of a camelCase or PascalCase filename, including an acronym
// before a capitalized word (e.g. APIClient → api).
const PREFIX = /^(?:[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z0-9]+|[A-Z]+[0-9]*)/;
const MODULE_GUIDE = '.claude/skills/portos-add-module/SKILL.md';

it.each(Object.entries(FLAT_LIMITS))('keeps flat source growth in %s within its ratchet', (dir, { ceiling, clusters }) => {
  const files = guardCorpus().workingTree([':(glob)*'], { cwd: dir })
    .filter((name) => SOURCE_FILE.test(name) && !TEST_FILE.test(name));
  const counts = new Map();
  for (const name of files) {
    const prefix = PREFIX.exec(name)?.[0].toLowerCase();
    if (prefix) counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
  }

  const problems = [];
  if (files.length > ceiling) problems.push(`${files.length} flat source files (ceiling ${ceiling})`);
  for (const [prefix, count] of counts) {
    const limit = Object.hasOwn(clusters, prefix) ? clusters[prefix] : CLUSTER_THRESHOLD - 1;
    if (count > limit) problems.push(`${prefix}* has ${count} flat source files (ceiling ${limit})`);
  }

  const guidance = `Group cohesive modules in a named subdirectory and import them directly. See ${MODULE_GUIDE}.`;
  expect(problems, [guidance, ...problems].join('\n')).toEqual([]);
});
