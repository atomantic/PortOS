import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
    write('server/lib/voiceJobs.test.js');
    write('server/lib/nested/voiceOther.js');
    write('client/src/components/Voice/Voice.jsx');
    expect((await audit(root, 'oversized')).oversized.server).toEqual({
      count: 1, largest: [{ path: 'server/lib/voiceLarge.js', lines: 801 }],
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
    expect(hygiene).toEqual({ status: 'complete', testOnly: ['server/lib/tested.js'], unreferenced: ['server/lib/orphan.js'], unreadable: [] });
    write('server/index.js', "import './gone.js';");
    expect((await audit(root, 'boot')).boot).toMatchObject({
      status: 'partial', files: 1, unresolvedFrom: ['server/index.js'],
    });
  });

  it('marks hygiene partial and excludes sources whose imports could not be parsed', async () => {
    write('client/src/components/Incomplete.jsx', 'export default <div>');
    write('client/src/components/Unreferenced.jsx');
    expect((await audit(root, 'hygiene')).hygiene).toEqual({
      status: 'partial', testOnly: [], unreferenced: ['client/src/components/Unreferenced.jsx'],
      unreadable: ['client/src/components/Incomplete.jsx'],
    });
  });

  it('sums unique HTML entry and preload bytes and ranks chunks', async () => {
    expect((await audit(root, 'bundle')).bundle).toEqual({ status: 'missing' });
    write('client/dist/assets/main.js', '123');
    write('client/dist/assets/vendor.js', '12345');
    write('client/dist/assets/style.css', '12');
    write('client/dist/assets/lazy.js', '123456');
    expect((await audit(root, 'bundle')).bundle).toMatchObject({ status: 'partial', initialBytes: null });
    write('client/dist/index.html', [
      '<script src="/assets/main.js" type="module"></script>',
      '<link href="./assets/vendor.js" rel="modulepreload">',
      '<link rel="stylesheet" href="/assets/style.css">',
      '<link rel="preload" href="/assets/main.js?cached">',
      '<script src="https://example.com/assets/lazy.js"></script>',
    ].join('\n'));
    const { bundle } = await audit(root, 'bundle');
    expect(bundle).toMatchObject({ status: 'available', initialBytes: 10 });
    expect(bundle.largest.map(({ bytes }) => bytes)).toEqual([6, 5, 3, 2]);
  });

  it('reports unindexed features, undocumented subdirectories and catalog parity', async () => {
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
      catalogWithoutMemoExemption: expect.arrayContaining(['server/lib/acp']),
      memoExemptionWithoutCatalog: [],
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
    cpSync(fileURLToPath(new URL('./repo-health-audit.js', import.meta.url)), script);
    symlinkSync(fileURLToPath(new URL('./lib', import.meta.url)), join(root, 'scripts/lib'), 'junction');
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

  it('selects a named section and rejects invalid sections', () => {
    expect(JSON.parse(run('--json', '--section', 'boot'))).toEqual({
      boot: { status: 'partial', files: 1, unresolvedFrom: ['server/index.js'], largest: [] },
    });
    expect(spawn('--section', 'wrong'))
      .toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('Unknown section') });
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
