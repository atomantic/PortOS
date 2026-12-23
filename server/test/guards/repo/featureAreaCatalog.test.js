/**
 * The feature-area catalog (server/lib/featureAreas.js) must stay total and live as the tree changes.
 *
 * Every nav page resolves to an area, every instance feature has an area or an explicit exception,
 * and tracked feature-directory sources must have an owner or a shared-code declaration.
 */
import { describe, it, expect } from 'vitest';
import { posix } from 'node:path';
import { REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';
import { NAV_COMMANDS, getNavCommandForPath } from '../../../lib/navManifest.js';
import { INSTANCE_FEATURE_IDS } from '../../../lib/instanceFeatureRegistry.js';
import {
  FEATURE_AREAS,
  INSTANCE_FEATURES_WITHOUT_AREA,
  SHARED_CODE_DIRS,
  SHARED_CODE_FILES,
  areaForNavPath,
  expandCodeGlob,
  matchesCodeGlob,
  areasForFile,
  getFeatureArea,
} from '../../../lib/featureAreas.js';
import { collectTierInventory } from '../../../../scripts/audit/areas.js';

const files = trackedFiles(REPO_ROOT);
const sourceFiles = files.filter((file) => /\.(js|jsx|mjs)$/.test(file)
  && !/\.(test|spec|fixture|testFixtures)\.|\/(__tests__|__mocks__|fixtures|__fixtures__)\//.test(file));
const featureRoots = ['server/routes/', 'server/services/', 'server/sockets/', 'client/src/components/', 'client/src/routes/'];
// Compare whole name segments across PascalCase, camelCase and kebab-case.
const nameWords = (name) => name.split('.')[0]
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
  .replace(/[-_]+/g, ' ')
  .toLowerCase();
// Independent of the catalog's ownership index: retain every tracked path under each literal prefix.
const filesByPrefix = new Map();
const filesUnder = (prefix) => {
  if (!filesByPrefix.has(prefix)) filesByPrefix.set(prefix, files.filter((file) => file.startsWith(prefix)));
  return filesByPrefix.get(prefix);
};
const foldsGlobCase = process.platform === 'darwin' || process.platform === 'win32';
const startsWithGlobPrefix = (prefix) => {
  if (!foldsGlobCase) return (file) => file.startsWith(prefix);
  // A wildcard segment can match a differently cased literal prefix. Folding the
  // directory too keeps either matcher's case rules from hiding a disagreement.
  const start = new RegExp(`^${RegExp.escape(prefix)}`, 'iu');
  return (file) => start.test(file);
};
const equivalencePrefix = (pattern, directory) => {
  // Escapes and path normalization can change the apparent literal directory.
  if (/\\|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(pattern)) return '';
  // Brackets and extglobs keep their full directory bucket. In simple patterns,
  // everything before the first star or question mark is literal.
  if (!/^[A-Za-z0-9_./*?-]+$/.test(pattern)) return directory;
  const wildcard = pattern.search(/[*?]/);
  return wildcard === -1 ? pattern : pattern.slice(0, wildcard);
};
const equivalenceBuckets = new Map();
const equivalenceCandidates = (pattern, directory) => {
  const prefix = equivalencePrefix(pattern, directory);
  if (!foldsGlobCase) return filesUnder(prefix);
  if (!equivalenceBuckets.has(prefix)) {
    equivalenceBuckets.set(prefix, files.filter(startsWithGlobPrefix(prefix)));
  }
  return equivalenceBuckets.get(prefix);
};
// Ownership of the whole tree is computed once; each guard below reads it.
let ownersByFile;
const owners = () => ownersByFile ??= new Map(files.map((file) => [file, areasForFile(file)]));
const globMatches = (glob) => expandCodeGlob(glob).flatMap(({ glob: pattern, prefix }) => filesUnder(prefix)
  .filter((file) => matchesCodeGlob(file, pattern)));
const isLive = (glob) => expandCodeGlob(glob).some(({ glob: pattern, prefix }) => filesUnder(prefix)
  .some((file) => matchesCodeGlob(file, pattern)));

describe('feature area catalog', () => {
  it('has unique kebab-case ids and one owner per nav path prefix', () => {
    const ids = FEATURE_AREAS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]*$/);
    const prefixes = FEATURE_AREAS.flatMap((entry) => entry.navPathPrefixes);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const prefix of prefixes) expect(prefix).toMatch(/^\/(?:[^/?#](?:[^?#]*[^/?#])?)?$/);
  });

  it('resolves every nav command path to an area', () => {
    const unresolved = NAV_COMMANDS
      .map((command) => command.path)
      .filter((path) => !areaForNavPath(path));
    expect(unresolved).toEqual([]);
  });

  it('puts a feature-gated page in its own feature area unless a prefix or a twin command at the same path claims it', () => {
    const misplaced = NAV_COMMANDS
      .filter((command) => command.feature && getNavCommandForPath(command.path)?.id === command.id)
      .filter((command) => areaForNavPath(command.path)?.instanceFeatureId !== command.feature)
      .map((command) => `${command.path} -> ${areaForNavPath(command.path)?.id}`);
    expect(misplaced).toEqual([]);
  });

  it('covers every instance feature exactly once and references only registered features', () => {
    const owned = FEATURE_AREAS.map((entry) => entry.instanceFeatureId).filter(Boolean);
    expect(new Set(owned).size).toBe(owned.length);
    for (const id of owned) expect(INSTANCE_FEATURE_IDS).toContain(id);
    for (const id of INSTANCE_FEATURE_IDS) {
      expect(owned.includes(id) || INSTANCE_FEATURES_WITHOUT_AREA.includes(id), id).toBe(true);
    }
    for (const id of INSTANCE_FEATURES_WITHOUT_AREA) {
      expect(INSTANCE_FEATURE_IDS).toContain(id);
      expect(owned).not.toContain(id);
    }
  });

  it.each([
    ['server/routes/cosMindRoutes.js', 'persistent-mind'],
    ['server/services/persistent/persistentMindRuntime.js', 'persistent-mind'],
    ['client/src/components/cos/tabs/MindTab.jsx', 'persistent-mind'],
    ['client/src/themes/portosThemes.js', 'settings-core'],
    ['server/sockets/apps.js', 'apps-devtools'],
    ['server/sockets/fableLoomHosted.js', 'story-studio'],
    ['autofixer/server.js', 'cos'],
    ['browser/server.js', 'browser'],
    ['server/routes/localLlmRuntimes.js', 'local-llm-runtimes'],
    ['server/services/ollamaManager.js', 'local-llm-runtimes'],
    ['client/src/components/settings/LocalLlmRuntimesView.jsx', 'local-llm-runtimes'],
    ['client/src/pages/LocalLlmPlayground.jsx', 'local-llm-runtimes'],
    ['server/routes/cos.js', 'cos'],
    ['server/routes/film/filmDevelopment.js', 'film'],
    ['server/routes/filmBundle.js', 'film'],
    ['server/lib/film/filmScript.js', 'film'],
    ['server/services/writersRoom/filmDevelopment.js', 'film'],
    ['server/services/provider/providerReadiness.js', 'models-ai'],
    ['client/src/pages/HtmlPageLaunch.jsx', 'media-gen'],
    ['client/src/services/apiMusicVideoPlanning.js', 'music-video'],
    ['client/src/services/apiFilmDevelopment.js', 'film'],
    ['client/src/services/apiJira.js', 'jira'],
    ['server/cos-runner/index.js', 'cos'],
  ])('assigns %s exclusively to %s', (file, areaId) => {
    expect(owners().get(file)?.map((entry) => entry.id)).toEqual([areaId]);
  });

  it('keeps every code glob live so a rename fails here instead of emptying an area', () => {
    const dead = FEATURE_AREAS.flatMap((entry) => entry.codeGlobs
      .filter((glob) => !isLive(glob))
      .map((glob) => `${entry.id}: ${glob}`));
    expect(dead).toEqual([]);
  });

  it('compiles globs to the same matches the platform matchesGlob finds across the tracked tree', () => {
    const disagreements = FEATURE_AREAS.flatMap((entry) => entry.codeGlobs
      .flatMap((glob) => expandCodeGlob(glob).flatMap(({ glob: pattern, prefix }) => equivalenceCandidates(pattern, prefix)
        .filter((file) => matchesCodeGlob(file, pattern) !== posix.matchesGlob(file, pattern))
        .map((file) => `${entry.id}: ${pattern} vs ${file}`))));
    expect(disagreements.slice(0, 20)).toEqual([]);
    expect(globMatches('server/lib/featureAreas.js')).toEqual(['server/lib/featureAreas.js']);
  });

  it('keeps platform matches when narrowing simple wildcard buckets', () => {
    const paths = ['src/Clip.js', 'src/clip.js', 'Src/Clip.js', 'src/Other.js', 'src/nested/Clip.js'];
    for (const [glob, expectedPrefix] of [
      ['src/Clip.js', 'src/Clip.js'],
      ['src/Clip*.js', 'src/Clip'],
      ['src/Cl?p.js', 'src/Cl'],
      ['src/**/Clip*.js', 'src/'],
      ['src/Clip[.-]*', 'src/'],
      ['src/Clip!(Test)*', 'src/'],
      ['src//Clip*.js', ''],
    ]) {
      const [{ prefix }] = expandCodeGlob(glob);
      const candidatePrefix = equivalencePrefix(glob, prefix);
      const candidates = paths.filter(startsWithGlobPrefix(candidatePrefix));
      expect(candidatePrefix, glob).toBe(expectedPrefix);
      for (const matcher of [posix.matchesGlob, matchesCodeGlob]) {
        const matches = (file) => matcher(file, glob);
        expect(candidates.filter(matches), glob).toEqual(paths.filter(matches));
      }
    }
  });

  it('writes globs that match the same files on case-insensitive and case-sensitive platforms', () => {
    const risky = FEATURE_AREAS.flatMap((entry) => entry.codeGlobs
      .filter((glob) => /\[[^\]]*[A-Za-z]-[A-Za-z]/.test(glob))
      .map((glob) => `${entry.id}: ${glob}`));
    expect(risky).toEqual([]);
  });

  it('owns the contents of every directory an area claims, not just the directory entry', () => {
    const directoryOwners = new Map();
    const orphaned = new Set();
    for (const [file, fileOwners] of owners()) {
      const parts = file.split('/');
      for (let depth = 2; depth < parts.length; depth += 1) {
        const dir = parts.slice(0, depth).join('/');
        if (!directoryOwners.has(dir)) directoryOwners.set(dir, areasForFile(dir));
        for (const entry of directoryOwners.get(dir)) {
          if (!fileOwners.includes(entry)) orphaned.add(`${entry.id}: claims directory ${dir} but not ${file}`);
        }
      }
    }
    expect([...orphaned].slice(0, 20)).toEqual([]);
  });

  it('owns source in every feature-layer directory or declares the directory shared', () => {
    const directories = new Map();
    const looseFiles = [];
    for (const file of sourceFiles) {
      const root = featureRoots.find((prefix) => file.startsWith(prefix));
      if (!root) continue;
      const [name, child] = file.slice(root.length).split('/');
      if (!child) {
        looseFiles.push(file);
        continue;
      }
      const directory = root + name;
      if (!directories.has(directory)) directories.set(directory, []);
      directories.get(directory).push(file);
    }

    const names = new Set(sourceFiles
      .filter((file) => file.startsWith('client/src/pages/') && owners().get(file).length)
      .map((file) => nameWords(posix.basename(file))));
    const missing = [];
    for (const [directory, sources] of directories) {
      if (Object.hasOwn(SHARED_CODE_DIRS, directory)) continue;
      if (sources.some((file) => owners().get(file).length)) names.add(nameWords(posix.basename(directory)));
      missing.push(...sources.filter((file) => !owners().get(file).length));
    }
    for (const file of looseFiles) {
      if (Object.hasOwn(SHARED_CODE_FILES, file)) continue;
      if (owners().get(file).length) continue;
      const name = nameWords(posix.basename(file));
      if ([...names].some((prefix) => name === prefix || name.startsWith(`${prefix} `))) missing.push(file);
    }

    expect(missing, 'Add a feature-area code glob or declare a shared directory in server/lib/featureAreas.js').toEqual([]);
    for (const [directory, reason] of Object.entries(SHARED_CODE_DIRS)) {
      expect(reason.trim(), directory).not.toBe('');
      expect(directories.has(directory), directory).toBe(true);
      expect(directories.get(directory).some((file) => !owners().get(file).length), directory).toBe(true);
    }
    const sourceSet = new Set(sourceFiles);
    for (const [file, reason] of Object.entries(SHARED_CODE_FILES)) {
      expect(reason.trim(), file).not.toBe('');
      expect(sourceSet.has(file), file).toBe(true);
      expect(owners().get(file), file).toEqual([]);
    }
  });

  // Pages and API clients are the client entry points of a feature: an unowned one leaks into scheduled audits of
  // a dormant area and stays invisible to `lib-catalog --area`. Shared ones are listed in SHARED_CODE_FILES.
  it('owns every page and client service module or declares it shared', () => {
    const unowned = sourceFiles
      .filter((file) => file.startsWith('client/src/pages/') || file.startsWith('client/src/services/'))
      .filter((file) => !owners().get(file).length && !Object.hasOwn(SHARED_CODE_FILES, file));
    expect(unowned, 'Add a feature-area code glob or a SHARED_CODE_FILES entry in server/lib/featureAreas.js').toEqual([]);
  });

  it('owns every server/lib/<dir>/ whose name matches a feature area id', () => {
    const areaIds = new Set(FEATURE_AREAS.map((entry) => entry.id));
    const mismatches = [];
    for (const file of sourceFiles) {
      if (!file.startsWith('server/lib/')) continue;
      const parts = file.split('/');
      if (parts.length < 4) continue;
      const dir = parts[2];
      const kebab = dir.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
      const expectedArea = areaIds.has(dir) ? dir : (areaIds.has(kebab) ? kebab : null);
      if (!expectedArea) continue;
      const fileOwners = owners().get(file).map((entry) => entry.id);
      if (fileOwners.length !== 1 || fileOwners[0] !== expectedArea) {
        mismatches.push(`${file}: expected [${expectedArea}], got [${fileOwners.join(', ')}]`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  // An audit drops a dormant area by subtracting its globs from the inventory (`audit:areas --inventory`) and from
  // the complexity shortlist (`complexity-report.js --exclude-area`). That subtraction is exact only while no other area
  // claims the same file: a shared file would leave a P1 area's code unaudited.
  it('builds the same tier inventory the area patterns describe: P3 removed, unlisted files P1', () => {
    const ids = { p0: ['brain', 'cos'], p2: ['jira'], p3: ['gsd', 'music-video', 'settings-core'] };
    // The patterns an audit used to be told to apply by hand, applied with the matcher it was told to use.
    const matching = (tier) => files.filter((file) => ids[tier]
      .some((id) => getFeatureArea(id).codeGlobs.some((glob) => posix.matchesGlob(file, glob))));
    const [p0, p2, p3] = ['p0', 'p2', 'p3'].map(matching);
    const listed = new Set([...p0, ...p2, ...p3]);
    expect(p3.length).toBeGreaterThan(0);
    expect(collectTierInventory({ ...ids, files })).toEqual({ P0: p0, P1: files.filter((file) => !listed.has(file)), P2: p2, P3: [] });

    // An exempt lane removes nothing.
    const exempt = collectTierInventory({ p3: ids.p3, keepP3: true, files });
    expect(exempt.P3).toEqual(p3);
    expect(Object.values(exempt).flat().sort()).toEqual([...files].sort());
  });

  it('gives every file at most one owning area', () => {
    const shared = [...owners()]
      .filter(([, areas]) => areas.length > 1)
      .map(([file, areas]) => `${file}: ${areas.map((owner) => owner.id).join(', ')}`);
    expect(shared).toEqual([]);
  });

});
