/**
 * Tree-wide guard: every entry script that is safe to import must link under
 * real Node (#21721).
 *
 * Vitest's transform resolves a named import its target does not export to
 * `undefined`, so a suite that imports a script stays green while
 * `node scripts/<name>.js` dies at module link. This check imports each script
 * in one plain Node process instead. A script is safe to import when it guards
 * its entry point with `isDirectlyInvoked(`; the libraries those scripts load
 * are linked with them.
 *
 * Only link failures count: a named export that does not exist, or a module
 * file that does not exist. A package that is not installed in this checkout
 * and anything a script throws while loading are other checks' concerns.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';

const MARKER = 'script-module-links:';
const LINK_CHILD = `
import { pathToFileURL } from 'node:url';
const broken = [];
for (const file of process.argv.slice(1)) {
  try { await import(pathToFileURL(file).href); }
  catch (error) {
    const message = String(error?.message).split('\\n')[0];
    const missingExport = message.includes('does not provide an export named');
    const missingFile = error?.code === 'ERR_MODULE_NOT_FOUND' && message.startsWith('Cannot find module');
    if (missingExport || missingFile) broken.push({ file, at: String(error?.stack).split('\\n')[0], message });
  }
}
console.log(${JSON.stringify(MARKER)} + JSON.stringify(broken));
process.exit(0);
`;

/** Link failures among `files` (paths relative to `cwd`), as `<importer>: <message>` lines. */
export function brokenScriptLinks(files, cwd) {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', LINK_CHILD, ...files],
    { cwd, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  const report = run.stdout?.split('\n').findLast(line => line.startsWith(MARKER));
  if (!report) throw new Error(`Script link check did not report (exit ${run.status}): ${run.stderr?.slice(-400)}`);
  return JSON.parse(report.slice(MARKER.length)).map(({ file, at, message }) => {
    // Node names the importing module on the first stack line of a link error.
    const importer = at.startsWith('file://') ? at.replace(/^file:\/\/\/?/, '/').replaceAll('\\', '/') : file;
    const root = `${cwd.replaceAll('\\', '/').replace(/^([a-z]):/i, '/$1:')}/`;
    return `${importer.split(root).pop()}: ${message.replaceAll(root, '')}`;
  });
}

describe('entry scripts link under real Node', () => {
  it('reports a named import the target does not export, and a module file that does not exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-script-links-'));
    try {
      writeFileSync(join(dir, 'target.mjs'), 'export const present = 1;\n');
      writeFileSync(join(dir, 'good.mjs'), "import { present } from './target.mjs';\nexport default present;\n");
      writeFileSync(join(dir, 'bad-export.mjs'), "import { absent } from './target.mjs';\nexport default absent;\n");
      writeFileSync(join(dir, 'bad-file.mjs'), "import './gone.mjs';\n");
      writeFileSync(join(dir, 'bad-package.mjs'), "import 'portos-package-that-is-not-installed';\n");
      writeFileSync(join(dir, 'throws.mjs'), "throw new Error('load failure');\n");
      const broken = brokenScriptLinks(['good.mjs', 'bad-export.mjs', 'bad-file.mjs', 'bad-package.mjs', 'throws.mjs'], dir);
      expect(broken).toHaveLength(2);
      expect(broken[0]).toMatch(/bad-export\.mjs.*does not provide an export named 'absent'/);
      expect(broken[1]).toMatch(/^bad-file\.mjs: Cannot find module/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every import-safe script in scripts/ links', () => {
    const listed = spawnSync('git', ['grep', '-l', '-F', 'isDirectlyInvoked(', '--', 'scripts/*.js', 'scripts/*.mjs'],
      { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(listed.status).toBe(0);
    const scripts = listed.stdout.split('\n').filter(file => file && !/\.test\.m?js$/.test(file) && !file.startsWith('scripts/lib/'));
    expect(scripts.length).toBeGreaterThan(20);
    expect(brokenScriptLinks(scripts, REPO_ROOT)).toEqual([]);
  });
});
