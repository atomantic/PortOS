import { BASE, TREE, keyOf, memoryFs, options } from './testMemo.testFixtures.js';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { relatedTests } from './testMemo.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';

describe('fixture owners', () => {
  // No package import: a scripts/ owner does not walk up into server/node_modules.
  const stub = "it('pin', () => {});\n";
  const owners = [
    'scripts/setup-image-video.test.js',
    'scripts/setup-image-video.audioRuntimes.test.js',
    'scripts/setup-image-video.imageAndAceStep.test.js',
    'scripts/setup-image-video.privateUv.test.js',
    'scripts/setup-image-video.videoRuntimes.test.js',
    'server/lib/pythonSetup.install.test.js',
    'server/lib/pythonSetup.test.js',
  ];
  const files = {
    ...TREE,
    ...Object.fromEntries(owners.map((owner) => [owner, stub])),
    'scripts/ml/requirements/requirements-ltx25-cuda.txt': 'pillow==1\n',
    'scripts/ml/requirements/requirements-ltx25-cuda-windows.lock.txt': 'torch==1\n',
    'scripts/ml/requirements/requirements-ltx25-cuda-linux.lock.txt': 'torch==1\n',
    'scripts/ml/requirements/requirements-ltx25-cuda-build.lock.txt': 'uv-build==1\n',
    'scripts/ml/requirements/requirements-wan22-cuda.txt': 'diffusers==1\n',
    'scripts/ml/requirements/requirements-minimax-music3-cuda-windows.lock.txt': 'diffusers==1 --hash=sha256:aaa\n',
    'scripts/ml/requirements/requirements-minimax-music3-cuda-linux.lock.txt': 'diffusers==1 --hash=sha256:bbb\n',
    'scripts/ml/requirements/requirements-minimax-h3-cuda-windows.lock.txt': 'torch==1\n',
    'scripts/ml/requirements/requirements-minimax-h3-cuda-linux.lock.txt': 'torch==1\n',
    'scripts/notes.txt': 'unmapped\n',
    'scripts/nested/requirements-extra.txt': 'nested\n',
  };

  it('hashes requirements pins into the installer-contract owners and ignores other text', () => {
    for (const owner of owners) {
      const before = keyOf(files, owner);
      expect(before.floor.memoizable, owner).toBe(true);
      expect(keyOf({ ...files, 'scripts/ml/requirements/requirements-ltx25-cuda.txt': 'pillow==2\n' }, owner).floor.key, owner)
        .not.toBe(before.floor.key);
      expect(keyOf({ ...files, 'scripts/notes.txt': 'changed\n' }, owner).floor.key, owner).toBe(before.floor.key);
      expect(keyOf({ ...files, 'scripts/nested/requirements-extra.txt': 'changed\n' }, owner).floor.key, owner)
        .toBe(before.floor.key);
      for (const target of ['windows', 'linux']) {
        const changed = { ...files, [`scripts/ml/requirements/requirements-minimax-music3-cuda-${target}.lock.txt`]: 'diffusers==2\n' };
        expect(keyOf(changed, owner).floor.key, owner).not.toBe(before.floor.key);
        const records = new Map([[owner, [owner]]]);
        expect(keyOf(changed, owner, { records }).recorded.key, owner)
          .not.toBe(keyOf(files, owner, { records }).recorded.key);
      }
      for (const target of ['windows', 'linux', 'build']) {
        const changed = { ...files, [`scripts/ml/requirements/requirements-ltx25-cuda-${target}.lock.txt`]: 'changed==2\n' };
        const after = keyOf(changed, owner, { records: new Map([[owner, [owner]]]) });
        expect(after.floor.key, owner).not.toBe(before.floor.key);
        expect(after.recorded.key, owner).not.toBe(keyOf(files, owner, { records: new Map([[owner, [owner]]]) }).recorded.key);
      }
      const recorded = keyOf(files, owner, { records: new Map([[owner, [owner]]]) });
      expect(recorded.recorded.memoizable, owner).toBe(true);
      for (const target of ['windows', 'linux']) {
        const changed = { ...files, [`scripts/ml/requirements/requirements-minimax-h3-cuda-${target}.lock.txt`]: 'torch==2\n' };
        const after = keyOf(changed, owner, { records: new Map([[owner, [owner]]]) });
        expect(after.floor.key, owner).not.toBe(before.floor.key);
        expect(after.recorded.key, owner).not.toBe(recorded.recorded.key);
      }
      expect(keyOf(
        { ...files, 'scripts/ml/requirements/requirements-wan22-cuda.txt': 'diffusers==2\n' },
        owner,
        { records: new Map([[owner, [owner]]]) },
      ).recorded.key, owner).not.toBe(recorded.recorded.key);
    }
  });

  it('invalidates both keys when a SuperCollider snapshot verifier, pin or signed fixture changes', () => {
    const owner = 'server/lib/superColliderSnapshot.test.js';
    const inputs = [
      'docker/supercollider/verify-snapshot.sh',
      'docker/supercollider/debian-inrelease.sha256',
      'server/test/fixtures/supercollider-snapshot/trixie.InRelease',
    ];
    const tree = {
      ...TREE,
      [owner]: stub,
      ...Object.fromEntries(inputs.map((path) => [path, 'original\n'])),
    };
    const records = new Map([[owner, [owner]]]);
    const before = keyOf(tree, owner, { records });
    expect(before.floor.memoizable).toBe(true);
    expect(before.recorded.memoizable).toBe(true);
    for (const input of inputs) {
      const after = keyOf({ ...tree, [input]: 'changed\n' }, owner, { records });
      expect(after.floor.key, input).not.toBe(before.floor.key);
      expect(after.recorded.key, input).not.toBe(before.recorded.key);
    }
  });
});

describe('recorded key', () => {
  const recorded = ['server/lib/a.test.js', 'server/lib/a.js', 'server/lib/b.js'];
  const withRecord = (files, test = 'server/lib/a.test.js', loaded = recorded) => keyOf(files, test, { records: new Map([[test, loaded]]) });

  it('ignores modules the green run never loaded and moves with the ones it did', () => {
    const baseline = withRecord(TREE);
    expect(baseline.recorded.memoizable).toBe(true);
    expect(withRecord({ ...TREE, 'server/lib/lazy.js': 'export const lazy = 2;\n' }).recorded.key).toBe(baseline.recorded.key);
    expect(withRecord({ ...TREE, 'server/lib/mocked.js': 'export const real = 3;\n' }).recorded.key).toBe(baseline.recorded.key);
    expect(withRecord({ ...TREE, 'server/lib/b.js': "export const load = () => import('./lazy.js'); export const x = 1;\n" }).recorded.key).not.toBe(baseline.recorded.key);
    expect(withRecord({ ...TREE, 'server/lib/fixture.txt': 'v2' }).recorded.key).not.toBe(baseline.recorded.key);
  });

  it('survives an unresolved edge that only the floor key fails on', () => {
    const files = { ...TREE, 'server/lib/b.js': 'export const load = (name) => import(name);\n' };
    const info = withRecord(files);
    expect(info.floor.memoizable).toBe(false);
    expect(info.edgesResolved).toBe(false);
    expect(info.recorded.memoizable).toBe(true);
  });

  it('keeps JS a member reads as text, spawns, loads natively or runs as a worker, with their closures, even when the run never imported it', () => {
    const cases = {
      'text read': {
        test: ["import { it } from 'vitest';", "import { readFileSync } from 'node:fs';", "const src = readFileSync(new URL('../routes/x.js', import.meta.url), 'utf8');", 'it(\'g\', () => {});'],
        mutate: 'server/routes/x.js',
      },
      spawn: {
        test: ["import { it } from 'vitest';", "import { spawnSync } from 'node:child_process';", "import { join } from 'node:path';", "it('c', () => { spawnSync(process.execPath, [join(__dirname, '../routes/x.js')]); });"],
        mutate: 'server/routes/helper.js', // the spawned script's own import
      },
      'spawn target': {
        test: ["import { it } from 'vitest';", "import { fork } from 'node:child_process';", "it('c', () => { fork(new URL('../routes/x.js', import.meta.url)); });"],
        mutate: 'server/routes/x.js',
      },
      worker: {
        test: ["import { it } from 'vitest';", "import { Worker } from 'node:worker_threads';", "it('w', () => new Worker(new URL('../routes/x.js', import.meta.url)));"],
        mutate: 'server/routes/x.js',
      },
      createRequire: {
        test: ["import { it } from 'vitest';", "import { createRequire } from 'node:module';", "const require = createRequire(import.meta.url);", "const legacy = require('../routes/legacy.cjs');", 'it(\'u\', () => {});'],
        mutate: 'server/routes/legacy.cjs',
      },
      'createRequire under another name': {
        test: ["import { it } from 'vitest';", "import { createRequire } from 'node:module';", "const load = createRequire(import.meta.url);", "const legacy = load('../routes/legacy.cjs');", 'it(\'u\', () => {});'],
        mutate: 'server/routes/legacy.cjs',
      },
      'shared source reader': {
        test: ["import { it } from 'vitest';", "import { readServerSource } from './testHelper.js';", "it('r', () => readServerSource('routes/x.js'));"],
        mutate: 'server/routes/x.js',
      },
    };
    const files = {
      ...TREE,
      'server/routes/x.js': "import { h } from './helper.js';\nexport const x = h;\n",
      'server/routes/helper.js': 'export const h = 1;\n',
      'server/routes/legacy.cjs': 'module.exports = 1;\n',
      'server/lib/testHelper.js': "export const readServerSource = (rel) => rel;\n",
    };
    for (const [label, { test, mutate }] of Object.entries(cases)) {
      const tree = { ...files, 'server/lib/side.test.js': test.join('\n') };
      const loaded = ['server/lib/side.test.js', ...(label === 'shared source reader' ? ['server/lib/testHelper.js'] : [])];
      const before = withRecord(tree, 'server/lib/side.test.js', loaded);
      expect(before.recorded.memoizable, label).toBe(true);
      const after = withRecord({ ...tree, [mutate]: `${tree[mutate]}// changed\n` }, 'server/lib/side.test.js', loaded);
      expect(after.recorded.key, label).not.toBe(before.recorded.key);
      expect(after.floor.key, label).not.toBe(before.floor.key);
    }
    // Assembled so this file does not itself read as a tree scanner to server/test/guards/repo-scan-guards.test.js.
    const unresolvable = { ...files, 'server/lib/side.test.js': ["import { it } from 'vitest';", "import { readServerSource } from './testHelper.js';", `it('r', () => ${'readServerSource'}(process.env.TARGET));`].join('\n') };
    expect(withRecord(unresolvable, 'server/lib/side.test.js', ['server/lib/side.test.js']).recorded).toMatchObject({ memoizable: false, reason: expect.stringContaining('readServerSource') });
  });

  it('takes the setup files and custom environment from the record, not their static closure', () => {
    const files = {
      ...TREE,
      'server/vitest.config.js': [
        "import { vitestCiPool } from '../scripts/vitestCiPool.js';",
        "export default { test: { environment: fileURLToPath(new URL('./test/mediaRegistryEnvironment.js', import.meta.url)), setupFiles: ['./vitest.setup.js'] } };",
      ].join('\n'),
      'server/vitest.setup.js': "import { helper } from './lib/setupHelper.js';\nvi.mock('./services/instances.js', async (importOriginal) => importOriginal());\n",
      'server/lib/setupHelper.js': 'export const helper = 1;\n',
      'server/services/instances.js': "import { peer } from '../lib/peerLeaf.js';\nexport const getPeers = () => [peer];\n",
      'server/lib/peerLeaf.js': 'export const peer = 1;\n',
      'server/test/mediaRegistryEnvironment.js': "import { observe } from './envHelper.js';\nexport default { name: 'env', setup: observe };\n",
      'server/test/envHelper.js': 'export const observe = () => ({ teardown() {} });\n',
    };
    const loaded = [...recorded, 'server/vitest.setup.js', 'server/lib/setupHelper.js', 'server/test/mediaRegistryEnvironment.js', 'server/test/envHelper.js'];
    const change = (rel) => ({ ...files, [rel]: `${files[rel]}// changed\n` });
    const baseline = withRecord(files, 'server/lib/a.test.js', loaded);
    expect(baseline.recorded.memoizable).toBe(true);
    // Setup only registers a mock for instances.js; no suite here imports it, so its closure is outside both keys.
    expect(withRecord(change('server/lib/peerLeaf.js'), 'server/lib/a.test.js', loaded).recorded.key).toBe(baseline.recorded.key);
    expect(withRecord(change('server/lib/peerLeaf.js'), 'server/lib/a.test.js', loaded).floor.key).toBe(baseline.floor.key);
    for (const rel of ['server/lib/setupHelper.js', 'server/test/envHelper.js', 'server/vitest.setup.js', 'scripts/vitestCiPool.js']) {
      const changed = withRecord(change(rel), 'server/lib/a.test.js', loaded);
      expect(changed.recorded.key, rel).not.toBe(baseline.recorded.key);
      expect(changed.floor.key, rel).not.toBe(baseline.floor.key);
    }
    // A suite that imports the mocked module keys its closure itself, under both keys.
    const peerTest = "import { it } from 'vitest';\nimport { getPeers } from '../services/instances.js';\nit('p', () => getPeers());\n";
    const peers = { ...files, 'server/lib/peers.test.js': peerTest };
    const peersLoaded = ['server/lib/peers.test.js', 'server/services/instances.js', 'server/lib/peerLeaf.js', ...loaded.slice(recorded.length)];
    const peersBaseline = withRecord(peers, 'server/lib/peers.test.js', peersLoaded);
    const peersChanged = withRecord({ ...peers, 'server/lib/peerLeaf.js': 'export const peer = 2;\n' }, 'server/lib/peers.test.js', peersLoaded);
    expect(peersBaseline.floor.memoizable && peersBaseline.recorded.memoizable).toBe(true);
    expect(peersChanged.floor.key).not.toBe(peersBaseline.floor.key);
    expect(peersChanged.recorded.key).not.toBe(peersBaseline.recorded.key);
    // A record without the environment (a per-file pragma) keeps the full static base, environment closure included.
    const withoutEnv = loaded.filter((rel) => !rel.startsWith('server/test/'));
    expect(withRecord(change('server/test/envHelper.js'), 'server/lib/a.test.js', withoutEnv).recorded.key)
      .not.toBe(withRecord(files, 'server/lib/a.test.js', withoutEnv).recorded.key);
  });

  it('ignores edits to the test-selection modules the config imports', () => {
    const files = {
      ...TREE,
      'server/vitest.config.js': [
        "import { vitestCiPool } from '../scripts/vitestCiPool.js';",
        "import { SERVER_TEST_EXCLUDE } from '../scripts/lib/workspaceTests.js';",
        'export default { test: { exclude: SERVER_TEST_EXCLUDE } };',
      ].join('\n'),
      'scripts/lib/workspaceTests.js': "import { DB_TEST_INCLUDE } from './dbTestFiles.js';\nimport { BROWSER_SUITES } from './browserSuites.js';\nexport const SERVER_TEST_EXCLUDE = [...DB_TEST_INCLUDE, ...BROWSER_SUITES];\n",
      'scripts/lib/dbTestFiles.js': "export const DB_TEST_INCLUDE = ['services/x.db.test.js'];\n",
      'scripts/lib/browserSuites.js': "export const BROWSER_SUITES = ['server/lib/x.browser.test.js'];\n",
    };
    const baseline = withRecord(files);
    expect(baseline.floor.memoizable && baseline.recorded.memoizable).toBe(true);
    const edits = {
      'scripts/lib/dbTestFiles.js': "export const DB_TEST_INCLUDE = ['services/x.db.test.js', 'services/y.db.test.js'];\n",
      'scripts/lib/browserSuites.js': "export const BROWSER_SUITES = ['server/lib/x.browser.test.js', 'server/lib/y.browser.test.js'];\n",
      'scripts/lib/workspaceTests.js': `${files['scripts/lib/workspaceTests.js']}export const extra = 1;\n`,
    };
    for (const [rel, text] of Object.entries(edits)) {
      const changed = withRecord({ ...files, [rel]: text });
      expect(changed.floor.key, rel).toBe(baseline.floor.key);
      expect(changed.recorded.key, rel).toBe(baseline.recorded.key);
    }
    // A test that reads the inventory itself still keys it.
    const guard = { ...files, 'server/lib/inventory.test.js': "import { it } from 'vitest';\nimport { DB_TEST_INCLUDE } from '../../scripts/lib/dbTestFiles.js';\nit('i', () => DB_TEST_INCLUDE);\n" };
    expect(keyOf({ ...guard, 'scripts/lib/dbTestFiles.js': edits['scripts/lib/dbTestFiles.js'] }, 'server/lib/inventory.test.js').floor.key)
      .not.toBe(keyOf(guard, 'server/lib/inventory.test.js').floor.key);
  });

  it('is not memoizable when the loaded set reaches outside the repository', () => {
    const info = keyOf(TREE, 'server/lib/a.test.js', { records: new Map([['server/lib/a.test.js', [...recorded, '../outside/x.js']]]) });
    expect(info.recorded).toMatchObject({ memoizable: false, reason: expect.stringContaining('outside the repository') });
  });
});

describe('closure-based related selection', () => {
  it('follows static, dynamic and mock edges, JSON inputs, and treats unresolved edges as related to everything', () => {
    const withJson = { ...TREE, 'server/lib/plain.test.js': "import { it } from 'vitest';\nimport manifest from './manifest.json';\nit('plain', () => {});\n", 'server/lib/manifest.json': '{}' };
    expect(relatedTests(computeTestMemoKeys(['server/lib/a.test.js', 'server/lib/plain.test.js'], options(withJson)), ['server/lib/manifest.json'])).toEqual(['server/lib/plain.test.js']);
    const keys = computeTestMemoKeys(['server/lib/a.test.js', 'server/lib/plain.test.js'], options(TREE));
    expect(relatedTests(keys, ['server/lib/lazy.js'])).toEqual(['server/lib/a.test.js']);
    expect(relatedTests(keys, ['server/lib/mocked.js'])).toEqual(['server/lib/a.test.js']);
    expect(relatedTests(keys, ['server/lib/unrelated.js'])).toEqual(['server/lib/plain.test.js']);
    expect(relatedTests(keys, ['server/lib/nothing.js'])).toEqual([]);
    const unresolved = computeTestMemoKeys(['server/lib/a.test.js', 'server/lib/plain.test.js'],
      options({ ...TREE, 'server/lib/plain.test.js': "import { it } from 'vitest';\nconst m = await import(process.env.MODULE);\nit('x', () => {});\n" }));
    expect(relatedTests(unresolved, ['server/lib/nothing.js'])).toEqual(['server/lib/plain.test.js']);
  });

  it.each([false, true])('selects a test for a file outside its guessed read prefix (transitive: %s)', (transitive) => {
    const test = 'server/lib/a.test.js';
    const changed = 'client/src/limits.js';
    const reader = [
      "import { readFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const HERE = import.meta.dirname;',
      'const read = (name) => readFileSync(join(HERE, name));',
      "const pick = () => '../../client/src/limits.js';",
      'read(pick());',
    ].join('\n');
    const files = {
      ...TREE,
      [changed]: 'export const limit = 1;',
      [test]: transitive ? "import './reader.js';" : reader,
      ...(transitive ? { 'server/lib/reader.js': reader } : {}),
    };
    const keys = computeTestMemoKeys([test, 'server/lib/plain.test.js'], options(files));
    expect(keys.get(test).floor.reason).toContain('reads a path through read() that the analyzer cannot resolve');
    expect(relatedTests(keys, [changed])).toEqual([test]);
  });

  it('only selects a test with a contained read when its input changes', () => {
    const test = 'server/lib/a.test.js';
    const files = {
      ...TREE,
      'lib/pathWithin.js': 'export const pathWithin = (dir, ...segments) => join(dir, ...segments);',
      'server/lib/fixtures/fixture.txt': 'fixture',
      [test]: [
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "import { pathWithin } from '../../lib/pathWithin.js';",
        "readFileSync(pathWithin(join(import.meta.dirname, 'fixtures'), process.argv[2]));",
      ].join('\n'),
    };
    const keys = computeTestMemoKeys([test], options(files));
    expect(relatedTests(keys, ['server/lib/fixtures/fixture.txt'])).toEqual([test]);
    expect(relatedTests(keys, ['server/lib/unrelated.js'])).toEqual([]);
  });
});

describe('record-aware related selection (#16424)', () => {
  // hub.js is a lazy hub: it statically imports util.js and lazily imports
  // lazy.js. user.test.js calls load(), so its green run loaded lazy.js;
  // bystander.test.js imports the hub and never calls it.
  const HUB = {
    ...BASE,
    'server/lib/hub.js': "import { u } from './util.js';\nexport const load = () => import('./lazy.js');\nexport const hub = u;\n",
    'server/lib/util.js': 'export const u = 1;\n',
    'server/lib/lazy.js': 'export const lazy = 1;\n',
    'server/lib/newLazy.js': 'export const fresh = 1;\n',
    'server/lib/user.test.js': "import { it } from 'vitest';\nimport { load } from './hub.js';\nit('u', async () => { await load(); });\n",
    'server/lib/bystander.test.js': "import { it } from 'vitest';\nimport { hub } from './hub.js';\nit('b', () => hub);\n",
    'server/lib/unrecorded.test.js': "import { it } from 'vitest';\nimport { hub } from './hub.js';\nit('n', () => hub);\n",
  };
  const TESTS = ['server/lib/bystander.test.js', 'server/lib/unrecorded.test.js', 'server/lib/user.test.js'];
  const LOADED = {
    'server/lib/user.test.js': ['server/lib/hub.js', 'server/lib/lazy.js', 'server/lib/user.test.js', 'server/lib/util.js'],
    'server/lib/bystander.test.js': ['server/lib/bystander.test.js', 'server/lib/hub.js', 'server/lib/util.js'],
  };
  // The digest a v2 record stores, computed independently of the analyzer: sha256, 16 hex.
  const digest = (files, rel) => (rel in files ? createHash('sha256').update(files[rel]).digest('hex').slice(0, 16) : '0'.repeat(16));
  /** Keys for `now`, with v2 records written when the tree was `recordedFrom` (default: `now`). */
  const keysFor = (now, { recordedFrom = now, loaded = LOADED, digests = true, tests = TESTS } = {}) => computeTestMemoKeys(tests, options(now, {
    records: new Map(Object.entries(loaded)),
    digests: digests ? new Map(Object.entries(loaded).map(([test, modules]) => [test, modules.map((rel) => digest(recordedFrom, rel))])) : new Map(),
  }));
  const unnarrowed = (now) => computeTestMemoKeys(TESTS, options(now));

  it('selects a recorded test only through what it loaded, and an unrecorded test through the whole lazy closure', () => {
    const keys = keysFor(HUB);
    expect(keys.get('server/lib/user.test.js').narrowed).not.toBeNull();
    expect(keys.get('server/lib/unrecorded.test.js').narrowed).toBeNull();
    expect(relatedTests(keys, ['server/lib/lazy.js'])).toEqual(['server/lib/unrecorded.test.js', 'server/lib/user.test.js']);
    // Before: the lazy edge put every hub importer in the selection.
    expect(relatedTests(unnarrowed(HUB), ['server/lib/lazy.js'])).toEqual(TESTS);
    // Static closures and the hub itself still select every importer.
    for (const source of ['server/lib/hub.js', 'server/lib/util.js']) expect(relatedTests(keys, [source]), source).toEqual(TESTS);
    expect(relatedTests(keys, ['server/lib/nothing.js'])).toEqual([]);
  });

  it('selects a test with no record, or with a record from before digests, exactly as before', () => {
    const variants = {
      ...HUB,
      'server/lib/hub.js': "import { u } from './util.js';\nexport const load = (name) => import(name);\nexport const more = () => import('./lazy.js');\nexport const hub = u;\n",
    };
    for (const tree of [HUB, variants]) {
      const before = unnarrowed(tree);
      const legacy = keysFor(tree, { digests: false });
      for (const info of legacy.values()) expect(info.narrowed).toBeNull();
      for (const source of Object.keys(tree)) {
        expect(relatedTests(legacy, [source]), source).toEqual(relatedTests(before, [source]));
        // In a mixed store the unrecorded test keeps exactly its old membership.
        const mixed = relatedTests(keysFor(tree), [source]).includes('server/lib/unrecorded.test.js');
        expect(mixed, source).toBe(relatedTests(before, [source]).includes('server/lib/unrecorded.test.js'));
      }
    }
  });

  it('keeps selecting every test that recorded an importer once it gains a new lazy edge', () => {
    // Another change added `import('./newLazy.js')` to the hub after the records were written.
    const gained = { ...HUB, 'server/lib/hub.js': "import { u } from './util.js';\nexport const load = () => import('./lazy.js');\nexport const next = () => import('./newLazy.js');\nexport const hub = u;\n" };
    const keys = keysFor(gained, { recordedFrom: HUB });
    // The change that adds the edge selects every recorder of the importer...
    expect(relatedTests(keys, ['server/lib/hub.js'])).toEqual(TESTS);
    // ...and so does a later change to the new lazy target alone, before any re-record:
    // the hub's digest no longer matches, so its closure is walked whole.
    expect(relatedTests(keys, ['server/lib/newLazy.js'])).toEqual(TESTS);
    // Once a green run re-records with the new bytes, a bystander that never calls it narrows again.
    expect(relatedTests(keysFor(gained), ['server/lib/newLazy.js'])).toEqual(['server/lib/unrecorded.test.js']);
  });

  it('fails closed on an unresolved edge only where the record cannot vouch for the walk', () => {
    const dynamic = { ...HUB, 'server/lib/util.js': 'export const u = 1;\nexport const any = (name) => import(name);\n' };
    // util.js is recorded and unchanged: the run's record covers what it loaded.
    expect(relatedTests(keysFor(dynamic), ['server/lib/nothing.js'])).toEqual(['server/lib/unrecorded.test.js']);
    // Changed since the record: its non-literal import could reach anything now.
    const changed = { ...dynamic, 'server/lib/util.js': `${dynamic['server/lib/util.js']}// edited\n` };
    expect(relatedTests(keysFor(changed, { recordedFrom: dynamic }), ['server/lib/nothing.js'])).toEqual(TESTS);
  });

  it('keeps a spawned side module whole and fails closed on its unresolved edges, but not on a tree only copied as data', () => {
    const tree = {
      ...HUB,
      'server/lib/templates/page.js': 'export const page = (name) => import(name);\n',
      'server/lib/worker.js': "export const run = (name) => import(name);\nimport './helper.js';\n",
      'server/lib/helper.js': 'export const h = 1;\n',
      'lib/pathWithin.js': 'export const pathWithin = (dir, ...segments) => join(dir, ...segments);\n',
      'server/lib/hub.js': [
        "import { readdir } from 'node:fs/promises';",
        "import { spawn } from 'node:child_process';",
        "import { join } from 'node:path';",
        "import { pathWithin } from '../../lib/pathWithin.js';",
        "import { u } from './util.js';",
        // Joined with pathWithin(): a library module's unbounded read refuses its importers too (#16660).
        "export const copy = (id) => readdir(pathWithin(join(import.meta.dirname, 'templates'), id));",
        "export const start = () => spawn(process.execPath, [new URL('./worker.js', import.meta.url).pathname]);",
        'export const hub = u;',
      ].join('\n'),
    };
    const only = (test) => keysFor(tree, { tests: [test], loaded: { [test]: LOADED['server/lib/bystander.test.js'] } });
    const keys = only('server/lib/bystander.test.js');
    // The spawned worker's whole closure is in reach, and its non-literal import fails closed.
    expect(keys.get('server/lib/bystander.test.js').narrowed.failClosed).toMatch(/worker\.js/);
    const copied = { ...tree, 'server/lib/hub.js': tree['server/lib/hub.js'].replace(/^export const start.*$/m, '') };
    const quiet = keysFor(copied, { tests: ['server/lib/bystander.test.js'], loaded: { 'server/lib/bystander.test.js': LOADED['server/lib/bystander.test.js'] } });
    expect(quiet.get('server/lib/bystander.test.js').narrowed.failClosed).toBeNull();
    // A copied template is still an input: editing it selects the test.
    expect(relatedTests(quiet, ['server/lib/templates/page.js'])).toEqual(['server/lib/bystander.test.js']);
    expect(relatedTests(keys, ['server/lib/helper.js'])).toEqual(['server/lib/bystander.test.js']);
  });

  it('counts JS read as text by its bytes, and by its closure only when the reader can evaluate it', () => {
    const reader = (extra = '') => ({
      ...HUB,
      'server/lib/source.js': "import './sourceDep.js';\nexport const s = 1;\n",
      'server/lib/sourceDep.js': 'export const d = 1;\n',
      'server/lib/bystander.test.js': [
        "import { it } from 'vitest';",
        "import { readFileSync } from 'node:fs';",
        "import { hub } from './hub.js';",
        "const text = readFileSync(new URL('./source.js', import.meta.url), 'utf8');",
        extra,
        "it('b', () => hub && text);",
      ].join('\n'),
    });
    const test = 'server/lib/bystander.test.js';
    const keysOf = (files) => keysFor(files, { tests: [test], loaded: { [test]: LOADED[test] } });
    const plain = keysOf(reader());
    expect(relatedTests(plain, ['server/lib/source.js'])).toEqual([test]);
    expect(relatedTests(plain, ['server/lib/sourceDep.js'])).toEqual([]);
    // Evaluating the text through a data: URL runs its imports, so they count too (and cannot fail closed).
    const evaluating = keysOf(reader("const mod = await import(`data:text/javascript,${encodeURIComponent(text)}`);"));
    expect(evaluating.get(test).narrowed.failClosed).toBeNull();
    expect(relatedTests(evaluating, ['server/lib/sourceDep.js'])).toEqual([test]);
  });

  it('does not narrow a record the recorded key rejects: a deleted member or one outside the repository', () => {
    const gone = { ...HUB };
    delete gone['server/lib/lazy.js'];
    gone['server/lib/hub.js'] = "import { u } from './util.js';\nexport const hub = u;\n";
    // The record names a module that no longer exists, so the test is selected as before: the
    // importer edit that dropped the import selects it, as it does every hub importer.
    const deleted = keysFor(gone, { recordedFrom: HUB });
    expect(deleted.get('server/lib/user.test.js').narrowed).toBeNull();
    expect(relatedTests(deleted, ['server/lib/hub.js'])).toEqual(TESTS);
    // A record that reaches outside the repository is not memoizable, so it cannot narrow either.
    const outside = keysFor(HUB, { loaded: { ...LOADED, 'server/lib/user.test.js': [...LOADED['server/lib/user.test.js'], '../outside/x.js'] } });
    expect(outside.get('server/lib/user.test.js').recorded.memoizable).toBe(false);
    expect(outside.get('server/lib/user.test.js').narrowed).toBeNull();
  });
});

// A warm memo answers most tests from the recorded key or the narrowed reach.
// Walking their static closure first cost CI most of its planning time (#17617).
describe('lazy floor analysis', () => {
  const test = 'server/lib/a.test.js';
  const loaded = [test, 'server/lib/a.js', 'server/lib/b.js', 'server/vitest.setup.js'];
  const digestOf = (rel) => createHash('sha256').update(TREE[rel]).digest('hex').slice(0, 16);
  const counting = (files) => {
    const fs = memoryFs(files);
    const reads = [];
    return { reads, fs: { ...fs, read: (rel) => { reads.push(rel); return fs.read(rel); } } };
  };
  const analyzeWith = (fs, extra = {}) => computeTestMemoKeys([test], { ...options(TREE), fs, ...extra }).get(test);

  it('computes the recorded verdict and narrowing without walking the static closure', () => {
    const { reads, fs } = counting(TREE);
    const info = analyzeWith(fs, { records: new Map([[test, loaded]]), digests: new Map([[test, loaded.map(digestOf)]]) });
    expect(info.recorded.memoizable).toBe(true);
    expect(info.narrowed.failClosed).toBeNull();
    // lazy.js sits only behind b.js's `import()`: the record vouches for that edge, the floor would walk it.
    expect(relatedTests(new Map([[test, info]]), ['server/lib/unrelated.js'])).toEqual([]);
    expect(reads).not.toContain('server/lib/lazy.js');
    expect(info.floor.memoizable).toBe(true);
    expect(reads).toContain('server/lib/lazy.js');
  });

  it('gives the same keys and closure in whichever order they are read', () => {
    const records = new Map([[test, loaded]]);
    const eager = analyzeWith(memoryFs(TREE), { records });
    const floorFirst = { floor: eager.floor.key, closure: [...eager.closure].sort(), inputs: [...eager.inputs].sort(), edgesResolved: eager.edgesResolved, hasOpenReads: eager.hasOpenReads, recorded: eager.recorded.key };
    const later = analyzeWith(memoryFs(TREE), { records });
    const recordedFirst = { recorded: later.recorded.key, hasOpenReads: later.hasOpenReads, edgesResolved: later.edgesResolved, inputs: [...later.inputs].sort(), closure: [...later.closure].sort(), floor: later.floor.key };
    expect(recordedFirst).toEqual(floorFirst);
    expect(floorFirst.closure).toContain('server/lib/lazy.js');
    // A test with no record still exposes a full floor verdict on demand.
    expect(analyzeWith(memoryFs(TREE)).floor.key).toBe(eager.floor.key);
  });
});
