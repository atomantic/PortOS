import { beforeAll, describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { areaDocs, areaUses, fileTests } from './lib/areaUses.js';
import { findFeatureFiles } from './lib/featureFiles.js';
import { catalogModuleNames, discoverSearchDirs, exportedNames, formatEntry, moduleSummary, runCli, searchCatalog, summaryProblems, SUMMARY_MAX } from './lib-catalog.js';

const SCRIPT = join(import.meta.dirname, './lib-catalog.js');

// Shared by the real-tree cases so each module is read and parsed once. Temporary-directory and spawned cases never use it.
const repoCache = new Map();

/** Invoke runCli in-process with captured stdout/stderr so CLI behavior tests skip cold Node startup. */
async function execCli(...args) {
  const out = [];
  const err = [];
  const status = await runCli(args, {
    log: (...parts) => out.push(parts.join(' ')),
    error: (...parts) => err.push(parts.join(' ')),
    cache: repoCache,
  });
  return {
    status,
    stdout: out.length ? `${out.join('\n')}\n` : '',
    stderr: err.length ? `${err.join('\n')}\n` : '',
  };
}

describe('catalogModuleNames', () => {
  it('leaves tests, fixtures and mock factories out of the catalog', () => {
    const root = mkdtempSync(join(tmpdir(), 'catalog-names-'));
    try {
      const dir = 'server/services';
      mkdirSync(join(root, dir), { recursive: true });
      for (const name of ['real.js', 'helperMocks.jsx', 'x.testFixtures.js', 'y.test.js', 'z.fixture.js', '__barFixture.jsx', '_heldMocks.js']) {
        writeFileSync(join(root, dir, name), '// Summary.\n');
      }
      expect(catalogModuleNames(dir, root).sort()).toEqual(['helperMocks.jsx', 'real.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('moduleSummary', () => {
  it.each([
    ['a JSDoc block, stopping at the first blank line', '/**\n * Does one thing\n * well.\n *\n * Rationale.\n */\nexport const a = 1;\n', 'Does one thing well.'],
    ['text on the opening line of a block', '/** Inline summary. */\nexport const a = 1;\n', 'Inline summary.'],
    ['a line-comment run', '// First line\n// continues.\n//\n// Rationale.\nimport x from "y";\n', 'First line continues.'],
    ['a block that stops at a JSDoc tag', '/**\n * Summary.\n * @param {string} a\n */\n', 'Summary.'],
    ['a header after a shebang and tool directives', `#!/usr/bin/env node\n// @${'vitest'}-environment node\n\n// Real summary.\n`, 'Real summary.'],
    ['a file with no leading comment', 'import x from "y";\n// later comment\n', ''],
    ['an empty header', '/**\n *\n */\nexport {};\n', ''],
  ])('reads %s', (_label, source, expected) => {
    expect(moduleSummary(source)).toBe(expected);
  });
});

it('lists declared, re-exported, aliased and default exports once each', () => {
  const source = [
    'export async function load() {}',
    'export const A = 1, B = 2;',
    'export class Store {}',
    'export {',
    '  a, // explains a, including why it stays public',
    '  /* adapter */ b as renamed,',
    '};',
    "export * as ns from './ns.js';",
    "export * from './flat.js';",
    'export default load;',
    'export const A2 = A;',
  ].join('\n');
  expect(exportedNames(source)).toEqual(['load', 'A', 'Store', 'A2', 'default', 'a', 'renamed', 'ns', '* from ./flat.js']);
});

describe('catalog over a directory', () => {
  const withTree = (files, fn) => {
    const root = mkdtempSync(join(tmpdir(), 'lib-catalog-'));
    const remove = () => rmSync(root, { recursive: true, force: true });
    let pending = false;
    try {
      for (const [path, body] of Object.entries(files)) {
        const file = join(root, path.includes('/') ? path : `server/lib/${path}`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, body);
      }
      const result = fn(root);
      pending = result instanceof Promise;
      return pending ? result.finally(remove) : result;
    } finally {
      if (!pending) remove();
    }
  };

  it('reports missing summaries, not long ones, and ignores tests and fixtures', () => withTree({
    'good.js': '// Fine.\nexport const good = 1;\n',
    'bare.js': 'export const bare = 1;\n',
    'long.js': `// ${'x'.repeat(SUMMARY_MAX + 1)}\nexport const long = 1;\n`,
    'bare.test.js': 'export {};\n',
    'bare.spec.js': 'export {};\n',
    'bare.test.fixture.js': 'export {};\n',
    'bare.fixture.jsx': 'export {};\n',
  }, (root) => {
    const problems = summaryProblems('server/lib', root);
    expect(problems).toEqual(['server/lib/bare.js: missing header — open the file with a one-sentence summary comment']);
  }));

  it('prints a long summary cut at a word, and still finds it by a word from the cut part', () => {
    const long = `${'alpha '.repeat(48)}zebra ends.`;
    expect(long.length).toBeGreaterThan(290);
    withTree({ 'long.js': `// ${long}\nexport const long = 1;\n` }, (root) => {
      const [entry] = searchCatalog(['zebra'], { dirs: ['server/lib'], root });
      const printed = formatEntry(entry).split(' — ')[1];
      expect(printed.length).toBeLessThanOrEqual(SUMMARY_MAX);
      expect(printed).toMatch(/^(?:alpha )*alpha…$/);
    });
  });

  it('prints the first sentence of a long summary when that fits', () => {
    const summary = `Reads one thing, e.g. a file. ${'More detail follows here. '.repeat(10)}`;
    expect(formatEntry({ path: 'a.js', summary, exports: [] })).toBe('a.js — Reads one thing, e.g. a file. — (no exports)');
  });

  it('matches every term against path, exports and the whole header', () => withTree({
    'alpha.js': '/**\n * Alpha summary.\n *\n * Mentions retries deep in the rationale.\n */\nexport const runAlpha = 1;\n',
    'beta.js': '// Beta summary.\nexport const runBeta = 1;\n',
  }, (root) => {
    const paths = (terms) => searchCatalog(terms, { dirs: ['server/lib'], root }).map((entry) => entry.path);
    expect(paths(['RETRIES'])).toEqual(['server/lib/alpha.js']);
    expect(paths(['run'])).toEqual(['server/lib/alpha.js', 'server/lib/beta.js']);
    expect(paths(['run', 'beta'])).toEqual(['server/lib/beta.js']);
  }));

  it('ranks exact exports, file tokens, header tokens and substrings in that order', () => withTree({
    'a.js': '// Crocheting.\nexport const assemble = 1;',
    'b.js': '// Uses a crochet hook.\nexport const hook = 1;',
    'makeCrochet.js': '// Shapes.\nexport const make = 1;',
    'z.js': '// Exports.\nexport const crochet = 1;',
    'server/services/assist.js': '// Service.\nexport const crochet = 1;',
  }, (root) => {
    expect(searchCatalog(['crochet'], { root }).map(({ path }) => path)).toEqual([
      'server/lib/z.js', 'server/lib/makeCrochet.js', 'server/lib/b.js', 'server/lib/a.js', 'server/services/assist.js',
    ]);
  }));

  it('treats a quoted phrase as separate terms and boosts their exact export', () => withTree({
    'a.js': '// Presents bytes in the right format.\nexport const format = 1;',
    'b.js': '// Format helper.\nexport const formatBytes = 1;',
    'c.js': '// Formats dates.\nexport const formatDate = 1;',
  }, (root) => {
    const matches = searchCatalog(['format bytes'], { root });
    expect(matches.map(({ path }) => path)).toEqual(['server/lib/b.js', 'server/lib/a.js']);
    expect(searchCatalog(['format', 'bytes'], { root })).toEqual(matches);
    expect(searchCatalog(['formatBytes'], { root })).toEqual(matches.slice(0, 1));
  }));

  it('widens "slugify" to a kebab-case helper, but not "kebab" to a slugify helper', () => withTree({
    'names.js': '// Name helpers.\nexport const kebabCase = 1;',
    'ids.js': '// Id helpers.\nexport const slugify = 1;',
  }, (root) => {
    const paths = (term) => searchCatalog([term], { root }).map(({ path }) => path);
    expect(paths('slugify')).toEqual(['server/lib/ids.js', 'server/lib/names.js']);
    expect(paths('kebab')).toEqual(['server/lib/names.js']);
  }));

  it('finds a feature file by its name without opening files, else by folder and declared components', () => {
    const units = (...typed) => typed.map((word) => [[word]]);
    const sources = {
      'client/src/components/clip/ClipTakeBinList.jsx': '',
      'client/src/components/clip/ClipTakeBin.jsx': '',
      'client/src/components/film/FilmShotEditor.jsx': 'function ShotEffects() {}\nexport default function FilmShotEditor() {}',
      'client/src/components/film/other/Unrelated.jsx': '// film shot effects\n',
    };
    const paths = Object.keys(sources);
    const read = (path) => sources[path];
    const unread = () => { throw new Error('a name match reads no file'); };
    expect(findFeatureFiles(paths, units('take', 'bins'), unread))
      .toEqual(['client/src/components/clip/ClipTakeBin.jsx', 'client/src/components/clip/ClipTakeBinList.jsx']);
    expect(findFeatureFiles(paths, units('film', 'shot', 'effects', 'panel'), read))
      .toEqual(['client/src/components/film/FilmShotEditor.jsx']);
    expect(findFeatureFiles(paths, units('nothing'), unread)).toEqual([]);
  });

  const takeFiles = Array.from({ length: 10 }, (_, i) => `client/src/components/clip/TakeBin${'X'.repeat(i)}.jsx`);

  it('lists up to eight feature files apart from the shared matches, and exits 0 on those alone', () => withTree(
    { ...Object.fromEntries(takeFiles.map((path) => [path, ''])), 'server/lib/other.js': '// Other.\n' },
    async (root) => {
      const search = async (...args) => {
        const out = [];
        const status = await runCli(args, { root, log: (line) => out.push(line) });
        return { status, out };
      };
      expect(await search('take', 'bin')).toEqual({
        status: 0,
        out: ['feature files (by name):', ...takeFiles.slice(0, 8), '2 more: --dir client/src/components/clip'],
      });
      const json = await search('take', 'bin', '--json');
      expect(JSON.parse(json.out[0])).toMatchObject({ total: 0, entries: [], featureFiles: takeFiles.slice(0, 8) });
      expect(await search('libCatalogNoSuchWord')).toEqual({ status: 1, out: [] });
    },
  ));

  it('matches a word of three letters or fewer only as a whole word', () => withTree({
    'combine.js': '// Combines parts.\nexport const join = 1;\n',
    'bins.js': '// Sorts into bins.\nexport const sort = 1;\n',
  }, (root) => {
    expect(searchCatalog(['bin'], { root }).map(({ path }) => path)).toEqual(['server/lib/bins.js']);
  }));

  it.each([
    ['clip timing bar', 'client/src/components/shotStudio/ShotClipTimingBar.jsx'],
    ['take bin', 'client/src/components/shotStudio/ShotTakeBin.jsx'],
    ['render history', 'client/src/components/creative-commission/RenderHistory.jsx'],
    ['commission form', 'client/src/components/creative-commission/CommissionConfigForm.jsx'],
    ['shot timeline', 'client/src/components/musicVideo/shot/ShotTimeline.jsx'],
    ['film shot effects panel', 'client/src/components/film/FilmShotEditor.jsx'],
    ['film stage', 'client/src/components/film/FilmStagePanel.jsx'],
  ])('names the component for "%s" near the top', async (query, path) => {
    const result = await execCli(query);
    expect(result.status, result.stderr).toBe(0);
    const rows = result.stdout.split('\n');
    const label = rows.indexOf('feature files (by name):');
    expect(rows.slice(label + 1, label + 4)).toContain(path);
    expect(label).toBeLessThanOrEqual(6);
  });

  it('counts distinct importer modules and leaves feature components out', () => withTree({
    'client/src/components/ToggleSwitch.jsx': '// Switch.\nexport default function ToggleSwitch() {}',
    'client/src/components/ui/Widget.jsx': '// Widget.\nexport default function Widget() {}',
    'client/src/components/feature/Switch.jsx': '// Switch.\nexport default function Switch() {}',
    'client/src/components/ui/feature/Switch.jsx': '// Switch.\nexport default function Switch() {}',
    'client/src/Page.jsx': "import Toggle from './components/ToggleSwitch';\nimport Again from './components/ToggleSwitch.jsx';",
    'client/src/components/feature/Other.jsx': "import {\n  ToggleSwitch,\n} from '../ToggleSwitch.jsx';",
    'client/src/utils/file.js': "import Item from '../components/ui/Widget';",
  }, (root) => {
    expect(searchCatalog(['switch'], { root })).toMatchObject([
      { path: 'client/src/components/ToggleSwitch.jsx', importers: 2 },
    ]);
    expect(searchCatalog(['widget'], { root })).toMatchObject([
      { path: 'client/src/components/ui/Widget.jsx', importers: 1 },
    ]);
  }));
});

it('prints `path — summary — exports` from the CLI and exits 1 on no match', () => {
  const found = spawnSync(process.execPath, [SCRIPT, 'libCatalogCliProbe-no-such-term', '--dir', 'server/lib'], { encoding: 'utf8' });
  expect(found.status).toBe(1);
  expect(found.stdout).toBe('');
  const hit = spawnSync(process.execPath, [SCRIPT, 'abortTimeout', '--dir', 'server/lib'], { encoding: 'utf8' });
  expect(hit.status, hit.stderr).toBe(0);
  expect(hit.stdout).toMatch(/^server\/lib\/abortTimeout\.js — .+ — .*withAbortTimeout/m);
  const bad = spawnSync(process.execPath, [SCRIPT, 'x', '--dir', 'server/nope'], { encoding: 'utf8' });
  expect(bad.status).toBe(2);
});

it.each(['--help', '-h'])('prints usage for %s and exits 0', async (flag) => {
  const help = await execCli(flag);
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).toMatch(/^Usage:/);
  for (const mode of ['--routes', '--nav', '--scripts', '--area', '--dir', '--all']) expect(help.stdout).toContain(mode);
});

describe('repository discovery from the CLI', () => {
  const run = (...args) => execCli(...args);

  it('finds a mounted route by method and path, including its source file', async () => {
    const hit = await run('--routes', 'get', '/API/AUTH/STATUS');
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout.trim()).toBe('GET /api/auth/status — server/routes/auth.js');
  });

  // What the search finds is proven over a fixed set of pages (lib-catalog.pages.test.js).
  it('prints a row for each page of the app', async () => {
    const all = await run('--nav');
    expect(all.status, all.stderr).toBe(0);
    for (const row of all.stdout.trim().split('\n')) expect(row).toMatch(/^nav\.\S+ — \/\S* — .+ — .+ — area: \S+$/);
  });

  it('lists and filters Socket.IO events with their directions', async () => {
    const all = await run('--sockets');
    const [row] = all.stdout.split('\n');
    expect(row).toMatch(/^[\w:.-]+ — (?:client-to-server|server-to-client)(?:, server-to-client)?$/);
    const hit = await run('--sockets', row.split(' — ')[0].toUpperCase());
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout.split('\n')).toContain(row);
    expect(all.stdout.split('\n').length).toBeGreaterThan(hit.stdout.split('\n').length);
    expect((await run('--sockets', 'catalogCliMissingProbe')).status).toBe(1);
  });

  // One default-tree walk shared by every opt-in tree case below.
  let defaultAll;
  beforeAll(async () => { defaultAll = await run('--all'); });

  it.each([['client/src/components/cos', 'client/src/components/cos/'], ['client/src/pages', 'client/src/pages/'], ['server/routes', 'server/routes/'], ['server/sockets', 'server/sockets/']])(
    'searches opt-in tree %s with --dir without changing default search',
    async (dir, prefix) => {
      const hit = await run('--dir', dir, '--all');
      expect(hit.status, hit.stderr).toBe(0);
      expect(hit.stdout).toContain(prefix);
      expect(defaultAll.stdout).not.toMatch(new RegExp(`^${prefix}`, 'm'));
    },
  );

  it('prints nav paths, mounted routes and code globs for an area', async () => {
    const result = await run('--area', 'post');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/\nNav:\n {2}\/post\S* — .+\n/);
    expect(result.stdout).toMatch(/\nRoutes:\n {2}\/api\/\S+ — server\/\S+\.js/);
    expect(result.stdout).toMatch(/\nCode globs:\n(?: {2}.+\n)* {2}server\/lib\/post\/\*\*\n/);
  });

  it('prints the same ownership patterns for an area ID and a file it owns', async () => {
    const byId = await run('--area', 'post');
    const byFile = await run('--area', '.\\client\\src\\pages\\Post.jsx');
    expect(byId.status, byId.stderr).toBe(0);
    expect(byFile.status, byFile.stderr).toBe(0);
    expect(byId.stdout).toMatch(/^post — /);
    expect(byId.stdout).toContain('  client/src/pages/Post.jsx\n');
    expect(byFile.stdout.startsWith(`${byId.stdout}Tests:\n`)).toBe(true);
  });

  it('takes a Film page to its route, the services it uses and its tests', async () => {
    const result = await run('--area', 'client/src/pages/Film.jsx');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^film — Film\n/);
    expect(result.stdout).toContain('server/routes/film/filmWork.js');
    expect(result.stdout).toMatch(/\nAlso uses:\n(?: {2}.+\n)* {2}server\/services\/writersRoom — /);
    expect(result.stdout).toMatch(/\nTests:\n {2}client\/src\/pages\/Film\.[\s\S]*\nnpm test --prefix client -- src\/pages\/Film\./);
  });

  it.each([['--routes', 'catalogCliMissingProbe'], ['--nav', 'catalogCliMissingProbe']])(
    'exits 1 when %s finds no match',
    async (...args) => {
      const result = await run(...args);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe('');
    },
  );

  it.each([
    ['server/services/xSaved.js', 'x'],
    ['server/services/persistent/persistentMindAdapter.js', 'persistent-mind'],
    ['server/routes/localLlmRuntimes.js', 'local-llm-runtimes'],
  ])('prints the owner of %s', async (file, owner) => {
    const result = await run('--area', file);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split(' — ')[0]).toBe(owner);
  });

  it('identifies tracked files shared across feature areas', async () => {
    const result = await run('--area', 'AGENTS.md');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split('\n')[0]).toBe('shared code: no feature area (server/lib/featureAreas.js)');
  });

  it.each(['server/services/xSavedNotTracked.js', 'server/services/xSaved*', '../outside.js'])(
    'reports %s as an invalid tracked-file lookup',
    async (file) => {
      const result = await run('--area', file);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr.trim()).toBe(`Not a tracked file: ${JSON.stringify(file)}`);
    },
  );

  it.each([['--area', 'post', 'extra'], ['--routes', '--nav'], ['term', '--nav']])(
    'exits 2 for invalid discovery arguments starting with %s',
    async (...args) => {
      const result = await run(...args);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('Usage:');
    },
  );

  it('reports area ownership counts for tracked directories', async () => {
    const result = await run('--area', 'server/services/persistent');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^persistent-mind — .+: \d+ files$/m);
  });

  it('reports the tracked directory rather than the page of the same name', async () => {
    const result = await run('--area', 'autofixer');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/cos — .+: \d+ files\n/);
    expect(result.stdout).toContain('shared code: ');
  });

  it.each([
    [['prompt', 'hashes'], 'scripts/regen-shipped-prompt-hashes.js'],
    [['worktree'], 'scripts/link-worktree-deps.js'],
    [['init-db'], 'scripts/generate-init-db-sql.js'],
    [['eval:agent-context'], 'scripts/agent-context-eval.js'],
  ])('finds the script for --scripts %s', async (terms, path) => {
    const result = await run('--scripts', ...terms);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^${path} — .+`, 'm'));
  });

  it('reports feature ownership counts for tracked directories', async () => {
    const result = await run('--area', 'client/src/components/dashboard');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/dashboard — .*: \d+ files/i);
  });
});

describe('derived area sections over a fixed tree', () => {
  const widgets = ['WidgetList', 'WidgetRow', 'WidgetForm', 'WidgetMenu', 'WidgetBadge'].map((name) => `client/src/components/widget/${name}.jsx`);
  const tree = {
    ...Object.fromEntries(widgets.map((path) => [path, ''])),
    'client/src/components/widget/WidgetList.jsx': "import Row from './WidgetRow';\nimport Dial from '../dial/Dial';\nimport Button from '../ui/Button';\nimport { pad } from '../../lib/pad.js';",
    'client/src/components/widget/WidgetRow.jsx': "import Dial from '../dial/Dial';\nconst knob = () => import('../dial/Knob');",
    'client/src/components/dial/Dial.jsx': '',
    'client/src/components/dial/Knob.jsx': '',
    'client/src/components/ui/Button.jsx': '',
    'client/src/lib/pad.js': '',
    'client/src/components/widget/WidgetList.test.jsx': "import List from './WidgetList';",
    'docs/features/widget.md': widgets.map((path) => path.split('/').pop()).join(' '),
    'docs/features/brief.md': 'WidgetList.jsx and WidgetRow.jsx',
    'docs/internal/AUDIT_LEDGER.md': widgets.join(' '),
  };
  const inputs = { areaFiles: widgets, trackedFiles: Object.keys(tree), readText: (path) => tree[path] };

  it('counts the folders an area imports but does not own, without the ones every area uses', () => {
    expect(areaUses(inputs)).toEqual([{ folder: 'client/src/components/dial', modules: 2, importers: 2 }]);
  });

  it('names the docs that mention enough of the area files, never the ledger', () => {
    expect(areaDocs(inputs)).toEqual(['docs/features/widget.md']);
  });

  it('lists the tests nearest to a file with the command that runs them', async () => {
    const result = await fileTests({
      file: 'client/src/components/widget/WidgetList.jsx',
      trackedFiles: inputs.trackedFiles,
      readText: async (path) => tree[path],
    });
    expect(result).toEqual({
      tests: ['client/src/components/widget/WidgetList.test.jsx'],
      commands: ['npm test --prefix client -- src/components/widget/WidgetList.test.jsx'],
    });
  });
});

describe('auto-discovery', () => {
  const dirs = discoverSearchDirs();

  it('walks shared and nested lib dirs but skips internals, vendored code, and fixture dirs', () => {
    expect(dirs).toEqual(expect.arrayContaining([
      'server/lib', 'server/lib/editorial', 'server/lib/db/schema', 'server/lib/agentGuard',
      'server/lib/story', 'server/lib/aiToolkit', 'scripts/lib', 'client/src/hooks', 'lib',
    ]));
    expect(dirs).not.toContain('server/lib/aiToolkit/internal');
    expect(dirs).not.toContain('lib/slashdo');
    expect(dirs.some((dir) => /(^|\/)(fixtures|__fixtures__|node_modules)(\/|$)/.test(dir))).toBe(false);
    expect(dirs.some((dir) => dir.startsWith('server/services'))).toBe(false);
  });

  it('searchCatalog defaults dirs from the given root', () => {
    const root = mkdtempSync(join(tmpdir(), 'lib-catalog-'));
    try {
      mkdirSync(join(root, 'server/lib/nested'), { recursive: true });
      mkdirSync(join(root, 'lib/slashdo/lib'), { recursive: true });
      writeFileSync(join(root, 'server/lib/nested/deep.js'), '// Deep.\nexport const deepThing = 1;\n');
      writeFileSync(join(root, 'lib/shared.js'), '// Shared helper.\nexport const sharedThing = 1;\n');
      writeFileSync(join(root, 'lib/slashdo/lib/vendor.js'), '// Vendored.\nexport const vendorThing = 1;\n');
      expect(searchCatalog(['thing'], { root }).map((entry) => entry.path))
        .toEqual(['lib/shared.js', 'server/lib/nested/deep.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The first three, so that a new helper with a better name can take the top place.
  it.each([
    ['debounce', 'client/src/hooks/useCancelableDebounce.js'],
    ['format bytes', 'server/lib/fileCore.js'],
    ['atomic write', 'server/lib/fileCore.js'],
    ['parse duration', 'server/lib/fileCore.js'],
    ['deep merge', 'server/lib/objects.js'],
    ['abort timeout', 'server/lib/abortTimeout.js'],
    ['retry fetch', 'server/lib/retryWithBackoff.js'],
    ['spawn with timeout', 'server/lib/bufferedSpawn.js'],
    ['relative time', 'client/src/lib/formatters.js'],
    ['slugify', 'server/lib/textUtils.js'],
  ])('ranks the helper for "%s" (%s) within the first three', (query, path) => {
    const paths = searchCatalog([query], { includePartial: true, cache: repoCache }).slice(0, 3).map((entry) => entry.path);
    expect(paths).toContain(path);
  });

  it.each([
    ['repo for model', 'repoForModel'],
    ['bucket for', 'bucketFor'],
    ['request origin from', 'requestOriginFrom'],
    ['separator for', 'separatorFor'],
  ])('ranks the exact name "%s" (%s) first although it contains a filler word', (query, name) => {
    const [first] = searchCatalog([query], { cache: repoCache });
    expect(first.exports).toContain(name);
  });

  it('ranks a hit on the typed word above a synonym-only hit', () => {
    const root = mkdtempSync(join(tmpdir(), 'lib-catalog-'));
    try {
      mkdirSync(join(root, 'server/lib'), { recursive: true });
      writeFileSync(join(root, 'server/lib/timeout.js'), '// Timers.\nexport const withTimer = 1;\n');
      writeFileSync(join(root, 'server/lib/expiry.js'), '// Expiry.\nexport const deadlineFrom = 1;\n');
      expect(searchCatalog(['deadline'], { dirs: ['server/lib'], root }).map((entry) => entry.path))
        .toEqual(['server/lib/expiry.js', 'server/lib/timeout.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a --json total that --all can print, with the uncapped partial count apart', async () => {
    const result = await execCli('deep', 'merge', '--all', '--json');
    const { total, partialTotal, entries } = JSON.parse(result.stdout);
    expect(total).toBe(entries.length);
    expect(partialTotal).toBeGreaterThan(10);
  });

  it('caps partial matches under --all and leaves them out of the "more" count', async () => {
    const capped = await execCli('deep', 'merge');
    const all = await execCli('deep', 'merge', '--all');
    const rows = all.stdout.trim().split('\n');
    const label = rows.indexOf('partial matches (not every word):');
    expect(label).toBeGreaterThan(0);
    expect(rows.length - label - 1).toBe(10);
    expect(capped.stdout).toBe(all.stdout);
  });

  it('appends labelled partial matches when few modules match every word', async () => {
    const result = await execCli('abortTimeout', 'libCatalogNoSuchWord');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^partial matches \(not every word\):\nserver\/lib\/abortTimeout\.js — /);
  });

  it('finds modules in root lib, nested dirs, and scripts/lib from the CLI', async () => {
    const shared = await execCli('sidecarAuthGate');
    expect(shared.status, shared.stderr).toBe(0);
    expect(shared.stdout).toMatch(/^lib\/sidecarAuthGate\.js — /m);
    const hit = await execCli('directInvocation', '--dir', 'scripts/lib');
    expect(hit.status, hit.stderr).toBe(0);
    expect(hit.stdout).toMatch(/^scripts\/lib\/directInvocation\.js — /m);
    const nested = await execCli('', '--dir', 'server/lib/editorial');
    expect(nested.status, nested.stderr).toBe(0);
    expect(nested.stdout).toMatch(/^server\/lib\/editorial\//m);
  });

  it('searches server/services by default and accepts the legacy option', async () => {
    const unscoped = await execCli('modelPinAuditNotifier');
    expect(unscoped.status, unscoped.stderr).toBe(0);
    expect(unscoped.stdout).toMatch(/^server\/services\/modelPinAuditNotifier\.js — /m);
    const scoped = await execCli('cos', '--dir', 'server/services');
    expect(scoped.status, scoped.stderr).toBe(0);
    expect((await execCli('cos', '--services', '--dir', 'server/services')).stdout).toBe(scoped.stdout);
  });

  it('finds the shared toggle and modal components near the top', async () => {
    const toggle = await execCli('toggle', 'switch');
    expect(toggle.status, toggle.stderr).toBe(0);
    expect(toggle.stdout).toMatch(/^client\/src\/components\/ToggleSwitch\.jsx — [^\n]+ — \d+ importers\n/);
    const modal = await execCli('modal');
    expect(modal.status, modal.stderr).toBe(0);
    const paths = modal.stdout.split('\n').slice(0, 5).map((line) => line.split(' — ')[0]);
    expect(paths).toEqual(expect.arrayContaining([
      'client/src/components/ui/Modal.jsx', 'client/src/components/ui/ConfirmModal.jsx',
    ]));
  });

  it('limits whole-token SSE matches and prints the omitted count', async () => {
    const all = await execCli('sse', '--all');
    const capped = await execCli('sse');
    expect(capped.status, capped.stderr).toBe(0);
    expect(all.status, all.stderr).toBe(0);
    const rows = all.stdout.trim().split('\n');
    const shown = capped.stdout.trim().split('\n');
    expect(shown.slice(0, -1)).toEqual(rows.slice(0, 25));
    expect(shown.at(-1)).toBe(`${rows.length - 25} more: narrow the query or pass --all`);
    expect(rows.some((row) => row.startsWith('server/lib/sseDownload.js — '))).toBe(true);
    expect(shown.some((row) => row.startsWith('server/lib/mimeTypes.js — '))).toBe(false);
  });

  it('caps export lists and line length by default, and supports --exports and --json', async () => {
    const entry = {
      path: 'server/lib/demo.js',
      summary: 'Demo module.',
      exports: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'uploadWidget', 'a10'],
    };
    const compact = formatEntry(entry, { terms: ['upload'] });
    expect(compact).toContain('uploadWidget');
    expect(compact).toContain('(+2 more, --exports for all)');
    expect(compact.length).toBeLessThanOrEqual(400);

    const full = formatEntry(entry, { terms: ['upload'], allExports: true });
    expect(full).toContain('a10');
    expect(full).not.toContain('--exports for all');

    const cliCompact = await execCli('upload', 'file');
    expect(cliCompact.status, cliCompact.stderr).toBe(0);
    expect(Buffer.byteLength(cliCompact.stdout, 'utf8')).toBeLessThan(6000);
    for (const line of cliCompact.stdout.trim().split('\n')) {
      expect(line.length).toBeLessThanOrEqual(400);
    }

    const cliJson = await execCli('abortTimeout', '--dir', 'server/lib', '--json');
    expect(cliJson.status, cliJson.stderr).toBe(0);
    const parsed = JSON.parse(cliJson.stdout);
    expect(parsed.total).toBeGreaterThanOrEqual(1);
    expect(parsed.entries[0].path).toBe('server/lib/abortTimeout.js');
  });
});
