import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { BIOME_BIN, SERVER_LINT_ARGS } from '../../run-ci-lint.js';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const copyServerLintConfig = (root) => {
  const rootPlugins = readdirSync(repoRoot).filter((file) => file.endsWith('.grit'));
  const serverPlugins = readdirSync(join(repoRoot, 'server')).filter((file) => file.endsWith('.grit'));
  for (const file of ['biome.jsonc', 'biome.rules.jsonc', ...rootPlugins, 'server/biome.jsonc',
    ...serverPlugins.map((file) => `server/${file}`)]) {
    cpSync(join(repoRoot, file), join(root, file));
  }
  return join(root, 'server');
};

test('fails server lint for unused bindings and inherited warning diagnostics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biome-findings-'));
  try {
    const serverDir = copyServerLintConfig(dir);
    writeFileSync(join(serverDir, 'app.js'), 'const unused = 1;\n');
    const lint = () => spawnSync(process.execPath, [BIOME_BIN, ...SERVER_LINT_ARGS], { cwd: serverDir, encoding: 'utf8' });
    const unused = lint();
    assert.notEqual(unused.status, 0);
    assert.match(unused.stderr, /noUnusedVariables/);
    writeFileSync(join(serverDir, 'app.js'), 'export const used = 1;\n');
    assert.equal(lint().status, 0);
    writeFileSync(join(serverDir, 'biome.jsonc'), JSON.stringify({ linter: { rules: { preset: 'none', correctness: { noUnusedVariables: 'warn' } } } }));
    writeFileSync(join(serverDir, 'app.js'), 'const unused = 1;\n');
    assert.notEqual(lint().status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Vitest's HTML reporter writes JS assets under server/coverage/; lint must
// ignore them while still failing on an undeclared identifier in real source.
test('ignores generated coverage assets but still flags undeclared variables in source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biome-cov-'));
  try {
    const serverDir = copyServerLintConfig(dir);
    mkdirSync(join(serverDir, 'coverage'));
    writeFileSync(join(serverDir, 'coverage', 'prettify.js'), 'PR.prettyPrint();\n');
    const lint = () => spawnSync(process.execPath, [BIOME_BIN, 'lint', '.'], { cwd: serverDir, encoding: 'utf8' });
    assert.equal(lint().status, 0);
    writeFileSync(join(serverDir, 'app.js'), 'undeclaredThing();\n');
    assert.notEqual(lint().status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enforces node: protocol for Node.js built-in imports through Biome', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biome-node-protocol-'));
  try {
    const serverDir = copyServerLintConfig(dir);
    const lint = () => spawnSync(process.execPath, [BIOME_BIN, ...SERVER_LINT_ARGS], { cwd: serverDir, encoding: 'utf8' });
    writeFileSync(join(serverDir, 'app.js'), "import { join } from 'path';\nexport const p = join('a', 'b');\n");
    const bare = lint();
    assert.notEqual(bare.status, 0);
    assert.match(bare.stderr, /useNodejsImportProtocol/);
    writeFileSync(join(serverDir, 'app.js'), "import { join } from 'node:path';\nexport const p = join('a', 'b');\n");
    assert.equal(lint().status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('enforces runtime syntax rules and their exemptions through Biome', () => {
  const root = mkdtempSync(join(tmpdir(), 'biome-runtime-rules-'));
  try {
    const serverDir = copyServerLintConfig(root);
    const fixture = (path, lines) => {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, lines.join('\n') + '\n');
    };
    fixture('server/services/cli.cjs', [
      "void execPm2(['jlist']);",
      "void execPm2(['describe', 'jlist']);",
      "void args(['issue', 'list', '-F', 'json']);",
      "void args(['mr', 'list', '--repo', project, '--state', 'closed']);",
      "void args(['mr', 'list', '--closed', '--output', 'json']);",
      "const issuePrompt = `* glab issue list --per-page 100 -F json`;",
      "const mrPrompt = `// then run glab mr list --state opened`;",
      "/** glab mr list --state is unsupported. */",
      "const note = 'glab issue list --output json';",
    ]);
    fixture('server/services/cli.test.cjs', ["void execPm2(['jlist']);"]);
    fixture('autofixer/runner.mjs', ['void execPm2(["jlist"]);']);
    fixture('autofixer/shared.js', ["void execPm2(['jlist']);"]);
    fixture('autofixer/runner.test.js', ["void execPm2(['jlist']);"]);
    fixture('server/services/db.js', [
      "await query('UPDATE t SET d = $1::json', [JSON.stringify(record)]);",
      "await db.query(`INSERT INTO t SELECT r::jsonb FROM unnest($1::text[]) AS r`, [rows.map(r => JSON.stringify(r))]);",
      "await query('UPDATE t SET d = $1::jsonb', [toPgJson(record)]);",
      "async function write(record) {",
      "  const sql = 'UPDATE t SET d = $1::jsonb';",
      "  const params = [JSON.stringify(record)];",
      "  params.push(JSON.stringify(record));",
      "  const cacheKey = hash(JSON.stringify(record));",
      "  await query('SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify(record)]);",
      "  function unrelated() { const keys = [JSON.stringify(record)]; return keys; }",
      "  await db.query(sql, params);",
      "}",
      "// params.push(JSON.stringify(record))",
      "const note = 'JSON.stringify(record)';",
      "const sql = 'UPDATE t SET d = $1::jsonb';",
      "const params = [JSON.stringify(record)];",
    ]);
    for (const path of ['020-cos-agents-from-state', '032-strip-release-candidate-transfer-state']) {
      fixture(`server/scripts/db-migrations/${path}.js`, [
        "await query('UPDATE t SET d = $1::json', [JSON.stringify(record)]);",
        "await query('UPDATE t SET d = $1::jsonb', [JSON.stringify(record)]);",
      ]);
    }
    fixture('server/services/promise-tails.js', [
      'let queue = Promise.resolve()',
      'let count = 0, other = Promise.resolve();',
      'export let exported = Promise.resolve();',
      'function createScope() { let local = Promise.resolve(); }',
      'const ready = Promise.resolve();',
      'for (let local = Promise.resolve(); false;) {}',
      '// biome-ignore lint/plugin/lint-promise-tail: This drain carries a result.',
      'let drain = Promise.resolve();',
    ]);
    for (const helper of ['fileWriteQueue', 'asyncMutex', 'createKeyCachedQueue', 'aiToolkit/tool']) {
      fixture(`server/lib/${helper}.js`, ['let tail = Promise.resolve();']);
    }
    const importMetaCases = [
      'const dir = dirname(fileURLToPath(import.meta.url));',
      'const file = fileURLToPath(import.meta.url);',
      'const ns = url.fileURLToPath(import.meta.url);',
      "const asset = fileURLToPath(new URL('./asset.txt', import.meta.url));",
      "const assetHref = fileURLToPath(new URL('./asset.txt', import.meta.url).href);",
      "const urlRef = new URL('./ref.js', import.meta.url); const fromRef = fileURLToPath(urlRef);",
      "function local() { const hrefRef = new URL('./local.js', import.meta.url).href; return fileURLToPath(hrefRef); }",
      'const dynamic = fileURLToPath(new URL(file, dir));',
      "const urls = { local: new URL('./a.js', import.meta.url), remote: suppliedFileUrl }; function resolve(key) { return fileURLToPath(urls[key]); }",
      "const targetFile = new URL('./b.js', import.meta.url); function fromArgument(targetFile) { return fileURLToPath(targetFile); }",
      "export const fromArrow = targetFile => fileURLToPath(targetFile);",
      "for (const targetFile of suppliedURLs) fileURLToPath(targetFile);",
      "for (const targetFile in suppliedURLMap) fileURLToPath(targetFile);",
      "for (let targetFile = firstUrl; targetFile; targetFile = nextUrl(targetFile)) fileURLToPath(targetFile);",
      "function fromDefaultParam(targetFile, resolved = fileURLToPath(targetFile)) { return resolved; }",
      "function innerShadow() { const scopedTarget = new URL('./c.js', import.meta.url); const arrow = scopedTarget => fileURLToPath(scopedTarget); for (const scopedTarget of suppliedURLs) fileURLToPath(scopedTarget); return arrow; }",
      'const nativeDir = import.meta.dirname;',
      'const nativeFile = import.meta.filename;',
      "const note = 'fileURLToPath(import.meta.url)';",
    ];
    fixture('scripts/paths.js', importMetaCases);
    fixture('server/services/paths.js', importMetaCases);
    fixture('server/services/paths.test.js', ['const dir = dirname(fileURLToPath(import.meta.url));']);
    const playwrightWaitCases = [
      'await page.waitForTimeout(100);',
      'await frame.waitForTimeout(250);',
      "await page.goto(url, { waitUntil: 'networkidle' });",
      'await page.goto(url, { waitUntil: "networkidle" });',
      "await page.goto(url, { waitUntil: 'load' });",
      'await page.clock.runFor(500);',
    ];
    fixture('server/services/browserWaits.browser.test.js', playwrightWaitCases);
    fixture('server/services/browserWaits.js', playwrightWaitCases);
    fixture('server/services/browserUploads.js', [
      "await page.setInputFiles('#bundle', zip);",
      "await page?.setInputFiles('#bundle', zip);",
      "await page['setInputFiles']('#bundle', zip);",
      'await page["setInputFiles"]("#bundle", zip);',
      "await page.locator('#bundle').setInputFiles(zip);",
      'await locator.setInputFiles(path, { timeout: 5000 });',
      'await input.first().setInputFiles(path, { timeout: 5000 });',
    ]);
    const manualPromiseTimerCases = [
      'await new Promise((resolve) => setTimeout(resolve, 100));',
      'await new Promise(resolve => setTimeout(resolve, 100));',
      'await new Promise((resolve) => setImmediate(resolve));',
      'await new Promise(resolve => { const timer = setTimeout(resolve, 500); timer.unref?.(); });',
      'await new Promise((resolve) => { setTimeout(resolve, 500).unref?.(); });',
      'await new Promise((resolve) => { setTimeout(resolve, 100); });',
      'await delay(100);',
      'await delay(500, undefined, { ref: false });',
      'await delay(100, undefined, { signal });',
      'await setImmediate();',
      'await new Promise((resolve) => { timer = setTimeout(() => resolve(null), 100); });',
      "await page.evaluate('new Promise((resolve) => setTimeout(resolve, 20))');",
      'await page.evaluate(`await new Promise((resolve) => setTimeout(resolve, 20));`);',
    ];
    fixture('scripts/timers.js', manualPromiseTimerCases);
    fixture('scripts/timers.test.js', ['await new Promise((resolve) => setTimeout(resolve, 100));']);
    fixture('browser/timers.js', ['await new Promise((resolve) => setTimeout(resolve, 100));']);
    fixture('server/services/timers.js', manualPromiseTimerCases);
    fixture('server/services/timers.test.js', ['await new Promise((resolve) => setTimeout(resolve, 100));']);
    const manualDeferredPromiseCases = [
      'let finish; const p1 = new Promise((resolve) => { finish = resolve; });',
      'let done; const p2 = new Promise(resolve => { done = resolve; });',
      'let ok, fail; const p3 = new Promise((resolve, reject) => { ok = resolve; fail = reject; });',
      'let err, ok2; const p4 = new Promise((resolve, reject) => { err = reject; ok2 = resolve; });',
      'let onlyReject; const p5 = new Promise((_, reject) => { onlyReject = reject; });',
      'let expr; const p6 = new Promise((resolve) => (expr = resolve));',
      'let fn; const p7 = new Promise(function (resolve) { fn = resolve; });',
      'const { promise, resolve, reject } = Promise.withResolvers();',
      'let onAbort; const aborted = new Promise((resolve) => { onAbort = resolve; signal.addEventListener("abort", onAbort); });',
      'const listener = new Promise((resolve) => { emitter.once("ready", resolve); });',
      'const immediate = new Promise((resolve) => { resolve(42); });',
      'const propTarget = new Promise(resolve => { registration.onReady = resolve; });',
      'const computedTarget = new Promise(resolve => { registration[findReadyKey()] = resolve; });',
      'let orAssign; const pOr = new Promise(resolve => { orAssign ||= resolve; });',
      'let nullishAssign; const pNullish = new Promise(resolve => { nullishAssign ??= resolve; });',
      'let andAssign; const pAnd = new Promise(resolve => { andAssign &&= resolve; });',
      'let addAssign; const pAdd = new Promise(resolve => { addAssign += resolve; });',
      'const selfAssign = new Promise(resolve => { resolve = resolve; });',
      'const paramAssign1 = new Promise((resolve, reject) => { resolve = reject; });',
      'const paramAssign2 = new Promise((resolve, reject) => { reject = resolve; });',
      'let dupTarget; const pDup = new Promise((resolve, reject) => { dupTarget = resolve; dupTarget = reject; });',
      'let arrDestr; const pArrDestr = new Promise(resolve => { [arrDestr] = resolve; });',
      'let objDestr; const pObjDestr = new Promise(resolve => { ({ objDestr } = resolve); });',
      'const fixedTarget = null; const pConst = new Promise(resolve => { fixedTarget = resolve; });',
      'const pUndeclared = new Promise(resolve => { undeclaredTarget = resolve; });',
    ];
    fixture('scripts/deferred.js', manualDeferredPromiseCases);
    fixture('scripts/deferred.test.js', ['let finish; const p = new Promise((resolve) => { finish = resolve; });']);
    fixture('server/services/deferred.js', manualDeferredPromiseCases);
    fixture('server/services/deferred.test.js', ['let finish; const p = new Promise((resolve) => { finish = resolve; });']);
    fixture('server/services/musicVideo/composition/previewPlaybackRuntime.js', [
      'let finish; const p = new Promise((resolve) => { finish = resolve; });',
    ]);
    const diagnostics = (cwd, paths) => {
      const result = spawnSync(process.execPath, [BIOME_BIN, 'lint', '--only=plugin', '--reporter=json', ...paths],
        { cwd, encoding: 'utf8' });
      assert.equal(result.status, 1, result.stderr);
      return JSON.parse(result.stdout).diagnostics.map(({ category, severity, location }) => {
        assert.equal(category, 'plugin');
        assert.equal(severity, 'error');
        return `${location.path.replaceAll('\\', '/')}:${location.start.line}`;
      }).sort();
    };
    assert.deepEqual(diagnostics(root, ['autofixer', 'scripts', 'browser']), [
      'autofixer/runner.mjs:1',
      'scripts/deferred.js:1',
      'scripts/deferred.js:2',
      'scripts/deferred.js:3',
      'scripts/deferred.js:4',
      'scripts/deferred.js:5',
      'scripts/deferred.js:6',
      'scripts/deferred.js:7',
      'scripts/paths.js:1',
      'scripts/paths.js:2',
      'scripts/paths.js:3',
      'scripts/paths.js:4',
      'scripts/paths.js:5',
      'scripts/paths.js:6',
      'scripts/paths.js:7',
      'scripts/timers.js:1',
      'scripts/timers.js:2',
      'scripts/timers.js:3',
      'scripts/timers.js:4',
      'scripts/timers.js:5',
      'scripts/timers.js:6',
    ]);
    assert.deepEqual(diagnostics(serverDir, ['services', 'scripts', 'lib']), [
      'scripts/db-migrations/020-cos-agents-from-state.js:2',
      'scripts/db-migrations/032-strip-release-candidate-transfer-state.js:2',
      'services/browserUploads.js:1',
      'services/browserUploads.js:2',
      'services/browserUploads.js:3',
      'services/browserUploads.js:4',
      'services/browserWaits.browser.test.js:1',
      'services/browserWaits.browser.test.js:2',
      'services/browserWaits.browser.test.js:3',
      'services/browserWaits.browser.test.js:4',
      'services/cli.cjs:1',
      'services/cli.cjs:3',
      'services/cli.cjs:4',
      'services/cli.cjs:6',
      'services/cli.cjs:7',
      'services/db.js:1',
      'services/db.js:16',
      'services/db.js:2',
      'services/db.js:6',
      'services/db.js:7',
      'services/deferred.js:1',
      'services/deferred.js:2',
      'services/deferred.js:3',
      'services/deferred.js:4',
      'services/deferred.js:5',
      'services/deferred.js:6',
      'services/deferred.js:7',
      'services/paths.js:1',
      'services/paths.js:2',
      'services/paths.js:3',
      'services/paths.js:4',
      'services/paths.js:5',
      'services/paths.js:6',
      'services/paths.js:7',
      'services/paths.test.js:1',
      'services/promise-tails.js:1',
      'services/promise-tails.js:2',
      'services/promise-tails.js:3',
      'services/timers.js:1',
      'services/timers.js:2',
      'services/timers.js:3',
      'services/timers.js:4',
      'services/timers.js:5',
      'services/timers.js:6',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
