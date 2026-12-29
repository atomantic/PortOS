import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { audit } from './repo-health-audit.js';

let root;

function write(path, text = '') {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'repo-health-'));
  write('docs/README.md', '[Indexed](features/indexed.md#section)');
  write('server/lib/README.md', '| `documented/` | Helpers |');
  write('server/services/README.md');
});

afterEach(() => rmSync(root, { force: true, recursive: true }));

describe('repository health audit', () => {
  it('counts physical lines and ranks flat prefix clusters', async () => {
    write('server/lib/voiceLarge.js', 'line\n'.repeat(801));
    write('server/lib/voiceExact.js', 'line\n'.repeat(800));
    for (const name of ['Jobs', 'Player', 'Queue']) write(`server/lib/voice${name}.js`);
    write('server/lib/voiceJobs.test.js', 'line\n'.repeat(803));
    write('server/lib/nested/voiceOther.js');
    write('client/src/components/Voice/Voice.jsx');
    expect((await audit(root, 'oversized')).oversized.server).toEqual({
      source: { count: 1, largest: [{ path: 'server/lib/voiceLarge.js', lines: 801 }] },
      tests: { count: 1, largest: [{ path: 'server/lib/voiceJobs.test.js', lines: 803 }] },
    });
    const { sprawl } = await audit(root, 'sprawl');
    expect(sprawl).toContainEqual({ path: 'server/lib', files: 7, clusters: [{ prefix: 'voice', count: 5 }] });
    expect(sprawl).toContainEqual({ path: 'client/src/components/Voice', files: 1, clusters: [] });
  });

  it('counts the static boot closure and distinguishes relative importers', async () => {
    write('server/index.js', "import './services/start.js'; import('./lib/lazy.js');");
    write('server/services/start.js', "export { value } from '../lib/shared.js';");
    write('server/lib/shared.js', 'export const value = 1;');
    write('server/lib/lazy.js');
    write('server/lib/tested.js');
    write('server/lib/orphan.js', "import './orphan.js';");
    write('server/lib/shared.test.js', "vi.mock('./tested.js'); // import './orphan.js';");
    const { boot, hygiene } = await audit(root);
    expect(boot).toEqual({ status: 'complete', files: 3, unresolvedFrom: [],
      largest: [{ path: 'server/services/start.js', files: 2 }] });
    expect(hygiene).toEqual({ status: 'complete', testOnly: ['server/lib/tested.js'], unreferenced: ['server/lib/orphan.js'], testSupport: [],
      unreadable: [], staleDeclarations: [] });
    write('server/index.js', "import './gone.js';");
    expect((await audit(root, 'boot')).boot).toMatchObject({
      status: 'partial', files: 1, unresolvedFrom: ['server/index.js'],
    });
  });

  it('separates fixture support files and recognizes script and path-based references', async () => {
    write('server/index.js');
    write('server/lib/foo.test.fixture.js');
    write('server/lib/dbTestGate.js');
    write('server/lib/eidoverse/eidoverseSequencerPreload.js');
    write('scripts/migrations/example.js', "'server/lib/dbTestGate.js';");
    write('server/lib/eidoverse/eidoverseStartCommand.js', "'eidoverseSequencerPreload.js';");
    expect((await audit(root, 'hygiene')).hygiene).toMatchObject({ testSupport: ['server/lib/foo.test.fixture.js'], testOnly: [] });
  });

  it('marks hygiene partial and excludes sources whose imports could not be parsed', async () => {
    write('client/src/components/Incomplete.jsx', 'export default <div>');
    write('client/src/components/Unreferenced.jsx');
    expect((await audit(root, 'hygiene')).hygiene).toEqual({
      status: 'partial', testSupport: [], testOnly: [], unreferenced: ['client/src/components/Unreferenced.jsx'],
      unreadable: ['client/src/components/Incomplete.jsx'], staleDeclarations: [],
    });
  });

  it('counts literal references from JSON and template sources but not from tests', async () => {
    write('server/lib/manifest.json', '{ "entry": "jsonLoaded.js" }');
    write('server/lib/loader.js', 'export const path = `templated.js`;');
    write('server/lib/loader.test.js', "const name = 'testOnlyNamed.js';");
    for (const name of ['jsonLoaded.js', 'templated.js', 'testOnlyNamed.js']) write(`server/lib/${name}`);
    expect((await audit(root, 'hygiene')).hygiene).toMatchObject({
      unreferenced: ['server/lib/loader.js', 'server/lib/testOnlyNamed.js'],
    });
  });

  it('resolves ./ and ../ string and template literals relative to the caller without masking orphans', async () => {
    write('server/index.js', "import './services/bridges/daemon.js';");
    write('server/services/bridges/daemon.js', `
      const sibling = join(import.meta.dirname, './siblingProcess.js');
      const parent = join(import.meta.dirname, '../shared/parentHelper.js');
      const templatedSibling = \`./templateSibling.js\`;
      const templatedParent = \`../shared/templateParent.js\`;
      const wrongDir = './realOrphan.js';
      const escaped = '../../../../server/lib/escapedOrphan.js';
      const escapedTemplate = \`../../../../server/lib/escapedTemplateOrphan.js\`;
    `);
    write('server/services/bridges/siblingProcess.js');
    write('server/services/bridges/templateSibling.js');
    write('server/services/shared/parentHelper.js');
    write('server/services/shared/templateParent.js');
    write('server/lib/realOrphan.js');
    write('server/lib/escapedOrphan.js');
    write('server/lib/escapedTemplateOrphan.js');
    expect((await audit(root, 'hygiene')).hygiene).toMatchObject({
      status: 'complete',
      unreferenced: [
        'server/lib/escapedOrphan.js',
        'server/lib/escapedTemplateOrphan.js',
        'server/lib/realOrphan.js',
      ],
    });
  });

  it('follows literal worker, require and test process loads', async () => {
    write('server/index.js', `
      import { createRequire } from 'node:module';
      const load = createRequire(import.meta.url);
      new Worker(new URL('./lib/worker.js', import.meta.url));
      require('./lib/legacy.cjs');
      load('./lib/bound.cjs');
      createRequire(import.meta.url)('./lib/inline.cjs');
      // require('./lib/unreferenced');
      unrelated.require('./lib/unreferenced');
      require('./lib/unreferenced' + suffix);
    `);
    for (const name of ['worker.js', 'legacy.cjs', 'bound.cjs', 'inline.cjs', 'unreferenced.cjs', 'runner.test.fixture.mjs']) {
      write(`server/lib/${name}`);
    }
    write('server/lib/process.test.js', `
      spawn(process.execPath, [fileURLToPath(new URL('./runner.test.fixture.mjs', import.meta.url))]);
    `);
    expect((await audit(root, 'hygiene')).hygiene).toMatchObject({
      status: 'complete', testOnly: [], testSupport: ['server/lib/runner.test.fixture.mjs'], unreferenced: ['server/lib/unreferenced.cjs'],
    });
  });

  it('flags a module as unreferenced when its sole import is removed from an existing test or client root loader', async () => {
    write('server/lib/testOnlyHelper.js', 'export const helper = 1;');
    write('server/lib/testOnlyHelper.test.js', "import { helper } from './testOnlyHelper.js';\nexport { helper };");
    write('client/src/lib/viteHelper.js', 'export const plugin = 1;');
    write('client/vite.config.js', "import { plugin } from './src/lib/viteHelper.js';\nexport default { plugin };");

    expect((await audit(root, 'hygiene')).hygiene).toMatchObject({
      status: 'complete',
      testOnly: ['server/lib/testOnlyHelper.js'],
      unreferenced: [],
    });

    // Editing the existing test to drop the sole import orphans testOnlyHelper.js.
    write('server/lib/testOnlyHelper.test.js', 'export const kept = true;');
    // Editing client/vite.config.js to drop its reference orphans viteHelper.js.
    write('client/vite.config.js', 'export default {};');

    expect((await audit(root, 'hygiene')).hygiene).toMatchObject({
      status: 'complete',
      testOnly: [],
      unreferenced: ['client/src/lib/viteHelper.js', 'server/lib/testOnlyHelper.js'],
    });
  });

  it('sums unique entry bytes and walks a plain build, including Vite preloads and CSS assets', async () => {
    expect((await audit(root, 'bundle')).bundle).toEqual({ status: 'missing' });
    const main = `import './vendor.js'; import('./lazy.js'); const deps = ['assets/lazy.css'];`;
    write('client/dist/assets/main.js', main);
    write('client/dist/assets/vendor.js', '12345');
    write('client/dist/assets/style.css', '12');
    write('client/dist/assets/lazy.js', '123456');
    write('client/dist/assets/lazy.css', 'a { background: url(./image.webp); }');
    write('client/dist/assets/image.webp', 'image');
    write('client/dist/assets/old.js', '0'.repeat(1000));
    expect((await audit(root, 'bundle')).bundle).toMatchObject({ status: 'partial', initialBytes: null });
    write('client/dist/index.html', [
      '<script src="/assets/main.js" type="module"></script>',
      '<link href="./assets/vendor.js" rel="modulepreload">',
      '<link rel="stylesheet" href="/assets/style.css">',
      '<link rel="preload" href="/assets/main.js?cached">',
      '<script src="https://example.com/assets/old.js"></script>',
    ].join('\n'));
    const { bundle } = await audit(root, 'bundle');
    expect(bundle).toMatchObject({ status: 'available', initialBytes: main.length + 7, retained: { count: 1, bytes: 1000 } });
    expect(bundle.largest.map(({ path }) => path)).toEqual([
      'assets/main.js', 'assets/lazy.css', 'assets/lazy.js', 'assets/vendor.js', 'assets/style.css',
    ].map((path) => `client/dist/${path}`));
  });

  it('ranks only the newest published build and reports retained bytes including non-chunk assets', async () => {
    write('client/dist/index.html', '<script src="/assets/main-22222222.js"></script>');
    write('client/dist/assets/main-11111111.js', 'older');
    write('client/dist/assets/main-22222222.js', 'new');
    write('client/dist/assets/main-33333333.js', 'x');
    write('client/dist/assets/lazy-22222222.js', 'lazy');
    write('client/dist/assets/old/image.png', 'old image');
    write('client/dist/.published-builds.json', JSON.stringify([
      { assets: ['assets/main-22222222.js', 'assets/main-33333333.js', 'assets/lazy-22222222.js'] },
      { assets: ['assets/main-11111111.js', 'assets/old/image.png'] },
    ]));
    const { bundle } = await audit(root, 'bundle');
    expect(bundle).toMatchObject({ status: 'available', initialBytes: 3, jsChunkCount: 3, retained: { count: 2, bytes: 14 } });
    expect(bundle.largest.map(({ path }) => path)).toEqual(['client/dist/assets/lazy-22222222.js', 'client/dist/assets/main-22222222.js']);
  });

  it('measures representative route static closures from the active build and ignores retained builds', async () => {
    write('client/dist/index.html', '<script type="module" src="/assets/index-aaaaaaaa.js"></script>');
    write('client/dist/assets/index-aaaaaaaa.js', 'import "./app-initial-bbbbbbbb.js"; import("./Wiki-cccccccc.js"); import("./Dashboard-dddddddd.js");');
    write('client/dist/assets/app-initial-bbbbbbbb.js', 'export const a = 1;');
    write('client/dist/assets/Wiki-cccccccc.js', 'import "./shared-eeeeeeee.js"; export default 1;');
    write('client/dist/assets/shared-eeeeeeee.js', 'export const s = 1;');
    write('client/dist/assets/Dashboard-dddddddd.js', 'export default 2;');
    // Retained older Wiki chunk with a bloated import graph must be ignored.
    write('client/dist/assets/Wiki-11111111.js', 'import "./stale-11111111.js";');
    write('client/dist/assets/stale-11111111.js', 'export const stale = 1;');
    write('client/dist/.published-builds.json', JSON.stringify([
      {
        assets: [
          'assets/index-aaaaaaaa.js',
          'assets/app-initial-bbbbbbbb.js',
          'assets/Wiki-cccccccc.js',
          'assets/shared-eeeeeeee.js',
          'assets/Dashboard-dddddddd.js',
        ],
      },
      { assets: ['assets/Wiki-11111111.js', 'assets/stale-11111111.js'] },
    ]));
    const { bundle } = await audit(root, 'bundle');
    expect(bundle.jsChunkCount).toBe(5);
    expect(bundle.routeClosures).toEqual([
      { name: 'Dashboard', path: '/', files: 3, budget: 60 },
      { name: 'Wiki', path: '/wiki', files: 4, budget: 45 },
    ]);
  });

  it('reports unindexed features, undocumented subdirectories and missing READMEs', async () => {
    write('docs/features/indexed.md');
    write('docs/features/unindexed.md');
    write('server/lib/documented/a.js');
    write('server/lib/undocumented/a.js');
    write('server/services/unlisted/a.js');
    const { docs } = await audit(root, 'docs');
    expect(docs).toMatchObject({
      unindexedFeatureCount: 1, unindexedFeatures: ['docs/features/unindexed.md'],
      undocumented: { 'server/lib': ['server/lib/undocumented'], 'server/services': ['server/services/unlisted'] },
      missingReadmes: [],
    });
  });
});

describe('repository health CLI', () => {
  let script;
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const spawn = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

  beforeEach(() => {
    write('package.json', '{"type":"module"}');
    mkdirSync(join(root, 'scripts'));
    script = join(root, 'scripts/repo-health-audit.js');
    cpSync(join(import.meta.dirname, './repo-health-audit.js'), script);
    symlinkSync(join(import.meta.dirname, './lib'), join(root, 'scripts/lib'), 'junction');
    write('server/index.js', "import './missing.js';");
  });

  it('reports all sections in Markdown and JSON with missing metadata', () => {
    rmSync(join(root, 'server/services/README.md'));
    write('server/services/undocumented/service.js');
    write('docs/features/unindexed.md');
    write('client/dist/assets/main.js', '123');
    write('client/dist/index.html', '<script src="/assets/missing.js"></script>');
    const markdown = run();
    for (const sample of ['# Repository health audit', 'server/index.js', 'server/services/README.md',
      'server/services/undocumented', 'docs/features/unindexed.md', 'client/dist/assets/missing.js']) {
      expect(markdown).toContain(sample);
    }
    const report = JSON.parse(run('--json'));
    expect(Object.keys(report)).toEqual(['oversized', 'sprawl', 'boot', 'hygiene', 'bundle', 'docs']);
    expect(report.docs.missingReadmes).toEqual(['server/services/README.md']);
  });

  it('recognizes declared text loads and fails when their loader stops naming the file', () => {
    const asset = 'server/services/fableLoom/static-player/player.js';
    const loader = 'server/services/fableLoom/staticPlayerFiles.js';
    write(asset, 'export {};');
    write(loader, "export const files = ['player.js'];");
    write('server/index.js', "import './services/fableLoom/staticPlayerFiles.js';");
    const args = ['--section', 'hygiene', '--json'];
    expect(JSON.parse(run(...args, '--fail-on', 'unreferenced')).hygiene).toMatchObject({
      status: 'complete', unreferenced: [], staleDeclarations: [],
    });
    write(loader, "export const files = ['player.jsx'];");
    const stale = spawn(...args);
    expect(stale.status).toBe(1);
    expect(JSON.parse(stale.stdout).hygiene).toMatchObject({
      status: 'partial', unreferenced: [], staleDeclarations: [`${asset} (${loader}:7)`],
    });
  });

  it('fails on an orphan only when the hygiene failure option is active', () => {
    write('server/lib/orphan.js');
    const args = ['--section', 'hygiene'];
    expect(run(...args)).toContain('**unreferenced**: 1');
    expect(spawn(...args, '--fail-on', 'unreferenced').status).toBe(1);
  });

  it('selects a named section and rejects invalid sections', () => {
    expect(JSON.parse(run('--json', '--section', 'boot'))).toEqual({
      boot: { status: 'partial', files: 1, unresolvedFrom: ['server/index.js'], largest: [] },
    });
    expect(spawn('--section', 'wrong'))
      .toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('Unknown section') });
  });

  it('prints help successfully', () => {
    expect(spawn('--help')).toMatchObject({ status: 0, stdout: expect.stringContaining('Usage:') });
    expect(spawn('-h').status).toBe(0);
  });

  it('preserves other section output when one section fails', () => {
    rmSync(join(root, 'server/services/README.md'));
    mkdirSync(join(root, 'server/services/README.md'));
    const partial = spawn('--json');
    expect(partial.status).toBe(1);
    expect(JSON.parse(partial.stdout)).toMatchObject({
      boot: { status: 'partial' },
      docs: { status: 'error' },
    });
  });
});
