/** Report which files collect recurring fixes and how often features update registries. */
import { posix } from 'node:path';
import { readWorktreeGit } from '../../lib/gitWorktree.js';
import { areasForFile } from '../../server/lib/featureAreas.js';
import { increment, rankedCounts, runAudit, table } from './report.js';

const CONVENTIONAL = /^(fix|feat)(?:\([^)]+\))?!?:\s/i;
const RELEASE_SUBJECT = /^(?:(?:bump|cut|prepare|publish|start)\s+(?:the\s+)?)?(?:portos\s+)?(?:release\s+)?v?\d+\.\d+\.\d+\b/i;
const REGISTRY_FILE = /(?:registry|manifest|catalog)\.(?:[cm]?js|jsx|tsx?|json|ya?ml)$/i;
const TEST_VARIANT = /\.(?:(?:browser|db|integration|e2e|unit)\.)?(?:test|spec)(?=\.[^./]+$)/;
const SOURCE_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];

function sourcePath(path, knownPaths) {
  if (!TEST_VARIANT.test(path)) return path;
  const candidate = path.replace(TEST_VARIANT, '').replace(/(^|\/)__tests__\//, '$1');
  if (knownPaths.has(candidate)) return candidate;
  const extension = posix.extname(candidate);
  const stem = candidate.slice(0, -extension.length);
  return SOURCE_EXTENSIONS.map(ext => stem + ext).find(file => knownPaths.has(file)) ?? path;
}

const UNOWNED = '(unowned)';

// Feature-area ids that own a file; [] when no area claims it.
const areaIdsFor = (path) => areasForFile(path).map(({ id }) => id);

function collect({ since, area = null }) {
  const cwd = process.cwd();
  const git = args => readWorktreeGit(cwd, args, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const history = git([
    'log', '--no-merges', '--no-renames', '--no-show-signature', '--no-notes', '--no-color',
    `--since-as-filter=${new Date(since).toISOString()}`,
    '--format=%x00%h %s', '--name-only', '-z',
  ]);
  // Git paths and subjects cannot contain NUL. Double NUL marks a new subject.
  const commits = history.slice(1).split('\0\0').filter(Boolean).map(record => {
    const [header, ...files] = record.split('\0');
    const subject = header.slice(header.indexOf(' ') + 1);
    if (files.length) files[0] = files[0].replace(/^\n/, '');
    return { subject, files: files.filter(Boolean) };
  });
  const knownPaths = new Set(git(['ls-files', '-z']).split('\0'));
  for (const { files } of commits) for (const path of files) knownPaths.add(path);

  let fixCommits = 0;
  let featureCommits = 0;
  let featuresTouchingRegistry = 0;
  let fixesAlsoTouchingUnowned = 0;
  const areas = new Map();
  const featureAreas = new Map();
  const files = new Map();
  const pairs = new Map();
  for (const { subject, files: touched } of commits) {
    const match = CONVENTIONAL.exec(subject);
    if (!match) continue;
    const [prefix, kind] = match;
    if (RELEASE_SUBJECT.test(subject.slice(prefix.length))
      || touched.includes('.changelog/RELEASE.md')) continue;
    if (kind.toLowerCase() === 'feat') {
      if (area && !touched.some(path => areaIdsFor(path).includes(area))) continue;
      featureCommits++;
      if (touched.some(path => !TEST_VARIANT.test(path) && REGISTRY_FILE.test(path))) featuresTouchingRegistry++;
      continue;
    }

    const allPaths = [...new Set(touched.map(path => sourcePath(path, knownPaths)))].sort();
    const paths = area ? allPaths.filter(path => areaIdsFor(path).includes(area)) : allPaths;
    if (!paths.length) continue;
    fixCommits++;
    // A commit is unowned only when no touched path has an owner; otherwise the
    // owned areas count it and files without an area are reported separately.
    const ownedIds = new Set(paths.flatMap(areaIdsFor));
    for (const id of ownedIds.size ? ownedIds : [UNOWNED]) increment(featureAreas, id);
    if (ownedIds.size && paths.some(path => !areaIdsFor(path).length)) fixesAlsoTouchingUnowned++;
    for (const topArea of new Set(paths.map(path => path.includes('/') ? path.split('/')[0] : '(root)'))) increment(areas, topArea);
    for (const [index, path] of paths.entries()) {
      increment(files, path);
      for (const other of paths.slice(index + 1)) increment(pairs, JSON.stringify([path, other]));
    }
  }
  return {
    area,
    fixCommits, fixesAlsoTouchingUnowned, featureCommits, featuresTouchingRegistry,
    registryShare: featureCommits ? featuresTouchingRegistry / featureCommits : null,
    areas: rankedCounts(areas).map(([area, count]) => ({ area, count })),
    featureAreas: rankedCounts(featureAreas).map(([id, count]) => ({ area: id, count })),
    files: rankedCounts(files).slice(0, 25).map(([path, count]) => ({ path, count })),
    pairs: rankedCounts(pairs).filter(([, count]) => count >= 3).map(([key, count]) => ({ paths: JSON.parse(key), count })),
  };
}

function markdown(report) {
  const share = report.registryShare === null ? 'n/a' : `${(report.registryShare * 100).toFixed(1)}%`;
  const pairs = report.pairs.slice(0, 25);
  return [
    `${report.area ? `Area \`${report.area}\`: ` : ''}${report.fixCommits} fix commits. ${report.featuresTouchingRegistry} of ${report.featureCommits} feature commits touched a registry (${share}).`,
    '## Top-level areas',
    table(['Area', 'Fixes'], report.areas.map(({ area, count }) => [area, count])),
    '## Feature areas',
    table(['Feature area', 'Fixes'], report.featureAreas.map(({ area, count }) => [area, count])),
    `Also touched shared or unowned files: ${report.fixesAlsoTouchingUnowned} (already counted under their owned area).`,
    '## Top files',
    table(['File', 'Fixes'], report.files.map(({ path, count }) => [path, count])),
    '## File pairs (three or more fixes)',
    table(['File', 'File', 'Fixes'], pairs.map(({ paths, count }) => [...paths, count])),
    ...(report.pairs.length > pairs.length ? ['Showing the top 25 pairs. Use --json for all pairs.'] : []),
  ].join('\n\n');
}

await runAudit('Fix classes', 10, collect, markdown, { area: { type: 'string' } });
