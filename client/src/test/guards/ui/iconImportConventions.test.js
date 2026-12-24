/**
 * Rule: Icons come from the owned module `src/components/icons` (#20677). Every named icon import must be one it exports, every export must have an importer, and `lucide-react` stays out of the client.
 * Fix: Missing name: copy the icon's entry from lucide's source into `iconNodes.js` and export it from `index.js`. Unused export: delete it (and its `iconNodes.js` entry and fixture hash if nothing else uses them). A `lucide-react` import: import from `components/icons` instead.
 * What this guard cannot see:
 *   - Scoped to git-tracked sources under `client/src` (comments masked); namespace imports (`import * as icons`) and dynamic imports are not read.
 */

import { describe, expect, it } from 'vitest';
import { dirname, join, posix } from 'node:path';
import { trackedSourceFiles, trackedTestFiles } from '../../trackedFiles.js';
import { lineOf, maskComments } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');
const ICONS_DIR = 'src/components/icons';
const SELF = 'src/test/guards/ui/iconImportConventions.test.js';
const ICON_MODULE_PATHS = new Set([ICONS_DIR, `${ICONS_DIR}/index`, `${ICONS_DIR}/index.js`]);

const NAMED_IMPORT_RE = /(import|export)\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
const LUCIDE_RE = /['"]lucide-react(?:\/[^'"]*)?['"]/g;

/** `{ name, line, reexport }` for each icon a file imports, or re-exports as `navItemIconMap.js` does, from the owned module by name. */
export function iconImports(rawSource, file) {
  const source = maskComments(rawSource);
  const found = [];
  for (const match of source.matchAll(NAMED_IMPORT_RE)) {
    if (!match[3].startsWith('.')) continue;
    if (!ICON_MODULE_PATHS.has(posix.join(dirname(file), match[3]))) continue;
    for (const part of match[2].split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0];
      if (name) found.push({ name, line: lineOf(source, match.index), reexport: match[1] === 'export' });
    }
  }
  return found;
}

/** `<file>:<line>` for each `lucide-react` module reference outside comments. */
export function lucideReferences(rawSource, file) {
  const source = maskComments(rawSource);
  return [...source.matchAll(LUCIDE_RE)].map((match) => `${file}:${lineOf(source, match.index)}`);
}

describe('icon import conventions', () => {
  const sources = trackedSourceFiles(CLIENT_ROOT).filter((file) => !file.startsWith(`${ICONS_DIR}/`));
  // This check's own fixtures name lucide-react, so it is left out of the scan.
  const tests = trackedTestFiles(CLIENT_ROOT).filter((file) => !file.startsWith(`${ICONS_DIR}/`) && file !== SELF);
  const read = (file) => readText(join(CLIENT_ROOT, file));
  const importsBy = (files) => files.flatMap((file) => iconImports(read(file), file).map((entry) => ({ ...entry, file })));

  it('reads named imports by resolved path, not by name', () => {
    const source = "import { Bot, X as Close } from '../components/icons';\nimport { Bot as Other } from '../components/iconsPanel';\n// import { Ghost } from '../components/icons';\n";
    expect(iconImports(source, 'src/pages/Example.jsx').map(({ name }) => name)).toEqual(['Bot', 'X']);
    expect(iconImports("import { Bot } from './icons/index.js';", 'src/components/Example.jsx')).toHaveLength(1);
    expect(iconImports("export {\n  Bot,\n} from '../components/icons';", 'src/lib/example.js').map(({ name }) => name)).toEqual(['Bot']);
    expect(lucideReferences("import { Bot } from 'lucide-react';\n// from 'lucide-react'\n", 'src/a.js')).toEqual(['src/a.js:1']);
  });

  it('imports only icons the owned module exports', async () => {
    const exported = new Set(Object.keys(await import('../../../components/icons/index.js')));
    const imports = importsBy([...sources, ...tests]);
    expect(imports.length).toBeGreaterThan(1000);
    const missing = imports.filter(({ name, reexport }) => !reexport && !exported.has(name)).map(({ file, line, name }) => `${file}:${line} — ${name}`);
    expect(missing).toEqual([]);
  });

  it('exports no icon that nothing imports', async () => {
    const used = new Set(importsBy(sources).map(({ name }) => name));
    const unused = Object.keys(await import('../../../components/icons/index.js')).filter((name) => !used.has(name));
    expect(unused).toEqual([]);
  });

  it('keeps lucide-react out of the client', () => {
    const references = [...sources, ...tests].flatMap((file) => lucideReferences(read(file), file));
    expect(references).toEqual([]);
    const manifest = JSON.parse(readText(join(CLIENT_ROOT, 'package.json')));
    expect(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })).not.toContain('lucide-react');
  });
});
