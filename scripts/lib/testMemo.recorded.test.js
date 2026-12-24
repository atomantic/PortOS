import { TREE, keyOf, memoryFs, options } from './testMemo.testFixtures.js';
import { describe, expect, it } from 'vitest';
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

  it('is not memoizable when a loaded module is gone or lies outside the repository', () => {
    expect(withRecord(TREE, 'server/lib/a.test.js', [...recorded, 'server/lib/deleted.js']).recorded)
      .toMatchObject({ memoizable: false, reason: expect.stringContaining('missing file') });
    expect(withRecord(TREE, 'server/lib/a.test.js', [...recorded, '../outside/x.js']).recorded)
      .toMatchObject({ memoizable: false, reason: expect.stringContaining('outside the repository') });
  });
});

// A warm memo answers most tests from the recorded key. Walking their static
// closure first cost CI most of its planning time (#17617).
describe('lazy floor analysis', () => {
  const test = 'server/lib/a.test.js';
  const records = new Map([[test, [test, 'server/lib/a.js', 'server/lib/b.js', 'server/vitest.setup.js']]]);
  const analyzeWith = (fs, extra = {}) => computeTestMemoKeys([test], { ...options(TREE), fs, ...extra }).get(test);

  it('computes the recorded verdict without walking the static closure', () => {
    const fs = memoryFs(TREE);
    const reads = [];
    const info = analyzeWith({ ...fs, read: (rel) => { reads.push(rel); return fs.read(rel); } }, { records });
    expect(info.recorded.memoizable).toBe(true);
    // lazy.js sits only behind b.js's `import()`: the record vouches for that edge, the floor walks it.
    expect(reads).not.toContain('server/lib/lazy.js');
    expect(info.floor.memoizable).toBe(true);
    expect(reads).toContain('server/lib/lazy.js');
  });

  it('gives the same keys in whichever order they are read', () => {
    const floorFirst = analyzeWith(memoryFs(TREE), { records });
    const keys = { floor: floorFirst.floor.key, recorded: floorFirst.recorded.key };
    const recordedFirst = analyzeWith(memoryFs(TREE), { records });
    expect({ recorded: recordedFirst.recorded.key, floor: recordedFirst.floor.key }).toEqual(keys);
    // A test with no record still exposes a full floor verdict on demand.
    expect(analyzeWith(memoryFs(TREE)).floor.key).toBe(keys.floor);
  });
});
