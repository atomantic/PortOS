// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const CLIENT_ROOT = resolve(import.meta.dirname, '../..');
const LEGACY_THREE = ['three', 'examples', 'jsm'].join('/');
const LEGACY_FLEX_SHRINK = ['flex', 'shrink-0'].join('-');
const LEGACY_BG_GRADIENT = ['bg', 'gradient-to'].join('-');
const LEGACY_OUTLINE_NONE = ['outline', 'none'].join('-');
const LEGACY_VAR_PREFIX = ['[var(', '--'].join('');
const LEGACY_BANG = '!';
const BIOME_CONFIG_FILES = [
  'biome.jsonc',
  'lint-no-global-shadow.grit',
  'lint-no-legacy-three-jsm.grit',
  'lint-no-obsolete-web-global-guards.grit',
  'lint-no-random-uuid.grit',
  'lint-no-raw-react-lazy.grit',
  'lint-no-raw-tabpanel.grit',
  'lint-no-raw-web-storage.grit',
  'lint-no-tailwind-v3-utilities.grit',
  'lint-no-textarea-max-length.grit',
  'lint-no-view-interval.grit',
  'lint-no-webkit-audio-context.grit',
  'lint-react-legacy-apis.grit',
  'lint-use-shared-number-formatters.grit',
  'lint-use-shared-progress-bar.grit',
];

it('lints browser bindings, timers, formats, hand-drawn meters, and bare click targets', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'portos-biome-plugins-'));
  const root = join(fixture, 'client');
  try {
    mkdirSync(root);
    copyFileSync(resolve(CLIENT_ROOT, '../biome.rules.jsonc'), join(fixture, 'biome.rules.jsonc'));
    copyFileSync(
      resolve(CLIENT_ROOT, '../lint-no-file-url-to-path-import-meta.grit'),
      join(fixture, 'lint-no-file-url-to-path-import-meta.grit'),
    );
    copyFileSync(
      resolve(CLIENT_ROOT, '../lint-no-playwright-discouraged-waits.grit'),
      join(fixture, 'lint-no-playwright-discouraged-waits.grit'),
    );
    copyFileSync(
      resolve(CLIENT_ROOT, '../lint-no-playwright-page-set-input-files.grit'),
      join(fixture, 'lint-no-playwright-page-set-input-files.grit'),
    );
    for (const name of BIOME_CONFIG_FILES) {
      copyFileSync(join(CLIENT_ROOT, name), join(root, name));
    }

    const violations = [
      "import { lazy, Suspense } from 'react';",
      "import { lazy as loadLazy } from 'react';",
      "import * as R from 'react'; const LazyR = R.lazy(() => import('./X'));",
      "import RDefault from 'react'; const LazyDef = RDefault.lazy(() => import('./X'));",
      "const LazyG = React.lazy(() => import('./X'));",
      '<textarea maxLength={100} />;',
      '<AutoSizeTextarea maxLength={limit} />;',
      '<BlurCommitTextarea maxLength={10} />;',
      'const { nested: { fetch } } = window;',
      'const [timer, clearTimeout] = [];',
      'setInterval(update, 100);',
      'window.setInterval?.(update, 100);',
      "window['setInterval'](update, 100);",
      'findDOMNode(element);',
      'forwardRef(Fn);',
      'React.forwardRef(Fn);',
      '<MyContext.Provider value={value}>{children}</MyContext.Provider>;',
      '<MyContext.Provider value={value} />;',
      '<Contexts.MyContext.Provider value={value}>{children}</Contexts.MyContext.Provider>;',
      'createElement(MyContext.Provider, { value }, children);',
      'React.createElement(MyContext.Provider, { value }, children);',
      'createElement(Contexts.MyContext.Provider, { value });',
      'crypto.randomUUID();',
      'localStorage.getItem("key");',
      'amount.toLocaleString();',
      'amount?.toLocaleString?.();',
      '`${amount.toFixed(1)}% CPU`;',
      '`Cost: $${amount.toFixed(2)}`;',
      '`Cost: $${fee}, $${Number(amount.toFixed(2))}`;',
      "amount.toFixed(1) + '%';",
      '<span>{amount?.toFixed(0)}% CPU</span>;',
      '<b>Cost: ${amount.toFixed(2)}</b>;',
      '<b>Cost: ${fee}<i />Fee: ${Number(amount.toFixed(2))}</b>;',
      '<>Rate: {amount.toFixed(1)}%</>;',
      '<div className="rounded overflow-hidden">{ready && <span style={{ width: `${percent}%` }} />}</div>;',
      '<div className="h-2 rounded-full overflow-hidden"><span style={{ width: `${percent}%` }} /></div>;',
      '<div className={`overflow-hidden rounded-full ${tone}`}><i /><span style={{ background: color, width: `${percent}%` }}></span></div>;',
      'fileURLToPath(import.meta.url);',
      'fileURLToPath(new URL("./fixture.js", import.meta.url));',
      'fileURLToPath(new URL("./fixture.js", import.meta.url).href);',
      'const urlRef = new URL("./fixture.js", import.meta.url); fileURLToPath(urlRef);',
      'function scopedHref() { const hrefRef = new URL("./fixture.js", import.meta.url).href; return fileURLToPath(hrefRef); }',
      'const __dirname = import.meta.dirname;',
      'const __filename = import.meta.filename;',
      '<div role="tabpanel">Panel</div>;',
      "<section role={'tabpanel'}>Panel</section>;",
      '<div role={active ? "tabpanel" : undefined}>Panel</div>;',
      'const Ctx1 = window.webkitAudioContext;',
      'const Ctx2 = globalThis.webkitOfflineAudioContext;',
      'const Ctx3 = window?.webkitAudioContext;',
      "const Ctx4 = globalThis['webkitOfflineAudioContext'];",
      'const ctx5 = new webkitAudioContext();',
      'const hasOffline = typeof webkitOfflineAudioContext !== "undefined";',
      'const hasPerf = typeof performance !== "undefined";',
      'const hasBlob = typeof Blob === "function";',
      'const hasUrl = typeof URL !== "undefined";',
      'const hasFormData = typeof FormData !== "undefined";',
      'const hasCustomEvent = typeof CustomEvent === "function";',
      'const hasCss = typeof CSS !== "undefined";',
      'const hasParenBlob = typeof (Blob) !== "function";',
      `import { GLTFLoader } from '${LEGACY_THREE}/loaders/GLTFLoader.js';`,
      `import "${LEGACY_THREE}/libs/meshopt_decoder.module.js";`,
      `export { OrbitControls } from '${LEGACY_THREE}/controls/OrbitControls.js';`,
      `export * from '${LEGACY_THREE}/utils/SkeletonUtils.js';`,
      `const legacyUsdz = import('${LEGACY_THREE}/exporters/USDZExporter.js');`,
      `const legacyHdr = import("${LEGACY_THREE}/loaders/HDRLoader.js", { with: {} });`,
      `const legacyEnv = import(\`${LEGACY_THREE}/environments/RoomEnvironment.js\`);`,
      `<div className="w-4 h-4 ${LEGACY_FLEX_SHRINK}" />;`,
      `<div className={\`${LEGACY_FLEX_SHRINK} \${sizeClass}\`} />;`,
      `const iconClass = 'mt-0.5 sm:${LEGACY_FLEX_SHRINK}';`,
      `<div className="${LEGACY_BG_GRADIENT}-r from-port-accent to-cyan-400" />;`,
      `<div className={\`rounded-lg hover:${LEGACY_BG_GRADIENT}-br \${tone}\`} />;`,
      `const gradClass = '${LEGACY_BG_GRADIENT}-t from-black to-transparent';`,
      `const gradTl = \`${LEGACY_BG_GRADIENT}-tl from-black to-transparent\`;`,
      `<input className="w-full ${LEGACY_OUTLINE_NONE}" />;`,
      `<input className="w-full focus:${LEGACY_OUTLINE_NONE} focus:border-port-accent" />;`,
      `<button className={\`px-2 focus-visible:${LEGACY_OUTLINE_NONE} \${tone}\`} />;`,
      `const pickerClass = 'peer-focus-visible:${LEGACY_OUTLINE_NONE} peer-focus-visible:ring-2';`,
      `<div className="bg-${LEGACY_VAR_PREFIX}wr-reading-paper)]" />;`,
      `<div className={\`lg:w-${LEGACY_VAR_PREFIX}sidebar-w)] \${tone}\`} />;`,
      `const termTextClass = 'text-${LEGACY_VAR_PREFIX}port-terminal-text)]/75';`,
      `<button className="vs-field ${LEGACY_BANG}py-1" />;`,
      `<button className={\`${LEGACY_BANG}min-h-9 pointer-coarse:${LEGACY_BANG}min-h-11 \${tone}\`} />;`,
      `const activeHeading = '${LEGACY_BANG}border-port-accent/40';`,
      `const hiddenLegacy = 'sm:${LEGACY_BANG}hidden';`,
    ];

    const source = [
      ...violations,
      '<div onClick={update}>Click</div>;',
      '<tr onClick={update}><td>Click</td></tr>;',
      '<input maxLength={limit} />;',
      '<textarea placeholder="write maxLength={100} here" />;',
      "import { lazyWithReload } from '../lib/lazyWithReload'; const SafeLazy = lazyWithReload(() => import('./X'));",
      'const { fetch: load } = window;',
      'const timerId = setTimeout(update, 100);',
      'formatPercent(amount);',
      '`${amount.toFixed(1)}s`;',
      '`Cost: $${fee}${amount.toFixed(2)}`;',
      '<>{amount.toFixed(1)}<b />%</>;',
      '<>Cost: ${fee}{amount.toFixed(2)}</>;',
      '"const fetch = x; setInterval(update, 100); amount.toLocaleString();";',
      "'<span>{amount.toFixed(1)}%</span>';",
      '`const fetch = x; setInterval(update, 100); amount.toLocaleString();`;',
      '// const fetch = x; setInterval(update, 100); amount.toLocaleString();',
      '/* <span>{amount.toFixed(1)}%</span> */',
      '// biome-ignore lint/plugin/lint-no-view-interval: This fixture ticks a local display.',
      'setInterval(update, 100);',
      '<div className="rounded-full"><span style={{ width: `${percent}%` }} /></div>;',
      '<div className="rounded-full overflow-hidden"><div><span style={{ width: `${percent}%` }} /></div></div>;',
      '<div className="rounded-full overflow-hidden">{ready && <div><span style={{ width: `${percent}%` }} /></div>}</div>;',
      '<div className="sm:rounded-full overflow-hidden"><span style={{ width: `${percent}%` }} /></div>;',
      '<div className="rounded-full overflow-hidden"><span style={{ width: `${pixels}px` }} /></div>;',
      '<>{/* biome-ignore lint/plugin/lint-use-shared-progress-bar: Stacked category breakdown. */}',
      '<div className="rounded-full overflow-hidden"><span style={{ width: `${first}%` }} /><span style={{ width: `${second}%` }} /></div></>;',
      'function PlainRef({ ref, ...rest }) { return <div ref={ref} {...rest} />; }',
      '"forwardRef(Fn); React.forwardRef(Fn);";',
      '// forwardRef(Fn); React.forwardRef(Fn);',
      '<MyContext value={value}>{children}</MyContext>;',
      'createElement(MyContext, { value }, children);',
      'React.createElement(MyContext, { value }, children);',
      '"<MyContext.Provider value={value}>{children}</MyContext.Provider>";',
      '`createElement(MyContext.Provider, { value }, children)`;',
      '// <MyContext.Provider value={value} /> createElement(MyContext.Provider, { value })',
      'fileURLToPath(new URL(file, dir));',
      "const urls = { local: new URL('./a.js', import.meta.url), remote: suppliedFileUrl }; function resolve(key) { return fileURLToPath(urls[key]); }",
      "const file = new URL('./b.js', import.meta.url); function fromArgument(file) { return fileURLToPath(file); }",
      'export const fromArrow = file => fileURLToPath(file);',
      'for (const file of suppliedURLs) fileURLToPath(file);',
      'for (const file in suppliedURLMap) fileURLToPath(file);',
      'for (let file = firstUrl; file; file = nextUrl(file)) fileURLToPath(file);',
      'function fromDefaultParam(file, resolved = fileURLToPath(file)) { return resolved; }',
      "function innerShadow() { const scopedTarget = new URL('./c.js', import.meta.url); const arrow = scopedTarget => fileURLToPath(scopedTarget); for (const scopedTarget of suppliedURLs) fileURLToPath(scopedTarget); return arrow; }",
      "const directDir = join(import.meta.dirname, '..');",
      'const directFile = import.meta.filename;',
      '"const __dirname = import.meta.dirname; const __filename = import.meta.filename;";',
      '// const __dirname = import.meta.dirname; const __filename = import.meta.filename;',
      '<TabPanel prefix="demo" tabId="one">Panel</TabPanel>;',
      '<div role="tablist">Tabs</div>;',
      '"<div role=\\"tabpanel\\">Panel</div>";',
      '// <div role="tabpanel">Panel</div>',
      'const StdCtx = window.AudioContext;',
      'const StdOffline = globalThis.OfflineAudioContext;',
      'const SpeechRec = window.webkitSpeechRecognition;',
      '"window.webkitAudioContext globalThis.webkitOfflineAudioContext";',
      '// window.webkitAudioContext globalThis.webkitOfflineAudioContext',
      'const canCreateObjectUrl = typeof URL.createObjectURL !== "function";',
      'const canRevokeObjectUrl = typeof URL?.revokeObjectURL === "function";',
      'const canEscapeCss = typeof CSS.escape === "function";',
      'const hasWindow = typeof window !== "undefined";',
      'const hasSpeechRec = typeof SpeechRecognition !== "undefined";',
      'const hasAudioSession = typeof navigator.audioSession !== "undefined";',
      '"typeof performance !== \'undefined\' typeof Blob !== \'undefined\'";',
      '// typeof performance !== "undefined" typeof URL !== "undefined"',
      "import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';",
      "export { OrbitControls } from 'three/addons/controls/OrbitControls.js';",
      "const canonicalUsdz = import('three/addons/exporters/USDZExporter.js');",
      `'/app/node_modules/${LEGACY_THREE}/loaders/GLTFLoader.js';`,
      `// import { GLTFLoader } from '${LEGACY_THREE}/loaders/GLTFLoader.js';`,
      '<div className="w-4 h-4 shrink-0" />;',
      '<div className="bg-linear-to-r from-port-accent to-cyan-400" />;',
      '<div className={`shrink-0 bg-linear-to-br ${tone}`} />;',
      '<input className="w-full outline-hidden focus:outline-hidden focus-visible:outline-hidden peer-focus-visible:outline-hidden" />;',
      `const nonBoundaryShrink = 'my-${LEGACY_FLEX_SHRINK} ${LEGACY_FLEX_SHRINK}0 ${LEGACY_FLEX_SHRINK}-custom';`,
      `const nonBoundaryGrad = 'custom-${LEGACY_BG_GRADIENT}-r ${LEGACY_BG_GRADIENT}-right ${LEGACY_BG_GRADIENT}-top';`,
      `const nonBoundaryOutline = 'my-${LEGACY_OUTLINE_NONE} ${LEGACY_OUTLINE_NONE}0 ${LEGACY_OUTLINE_NONE}-custom';`,
      '<div className="bg-(--wr-reading-paper) text-(--port-terminal-text)/75 lg:w-(--sidebar-w)" />;',
      '<div className={`bg-(--wr-reading-paper)/85 ${tone}`} />;',
      '<button className="min-h-9! px-2! py-1! pointer-coarse:min-h-11! border-port-accent/40! bg-[#3a3a40]!" />;',
      '<button className={`py-1! sm:hidden! ${tone}`} />;',
      'const plainCssAndEnglish = "color: var(--port-terminal-text) !important; Hello! Wait! text-sm foo!py-1";',
      `// ${LEGACY_FLEX_SHRINK} ${LEGACY_BG_GRADIENT}-r ${LEGACY_OUTLINE_NONE} ${LEGACY_BANG}py-1 bg-${LEGACY_VAR_PREFIX}wr-reading-paper)]`,
    ];

    const fixtureDir = join(root, 'src', 'components');
    mkdirSync(fixtureDir, { recursive: true });
    writeFileSync(join(fixtureDir, 'probe.jsx'), source.join('\n'));
    for (const extension of ['js', 'jsx']) {
      writeFileSync(join(fixtureDir, `probe.test.${extension}`), 'crypto.randomUUID(); localStorage.getItem("key"); <div role="tabpanel" />; window.webkitAudioContext; globalThis.webkitOfflineAudioContext; webkitAudioContext; typeof performance !== "undefined"; typeof Blob !== "undefined"; typeof URL !== "undefined"; typeof FormData !== "undefined"; typeof CustomEvent === "function"; typeof CSS !== "undefined";\n');
    }

    const biome = join(CLIENT_ROOT, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
    const result = spawnSync(process.execPath, [
      biome, 'lint', '--only=plugin', '--only=lint/a11y/useKeyWithClickEvents',
      '--reporter=json', 'src/components',
    ], { cwd: root, encoding: 'utf8' });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    const { diagnostics } = JSON.parse(result.stdout);
    expect(diagnostics.map(({ category, severity, location }) => [
      category, severity, location?.start?.line,
    ])).toEqual([
      ...violations.map((_, index) => ['plugin', 'error', index + 1]),
      ['lint/a11y/useKeyWithClickEvents', 'error', violations.length + 1],
    ]);

    writeFileSync(
      join(fixtureDir, 'importMeta.test.js'),
      [
        'fileURLToPath(import.meta.url);',
        'fileURLToPath(new URL("./fixture.js", import.meta.url));',
        'fileURLToPath(new URL("./fixture.js", import.meta.url).href);',
        'const urlRef = new URL("./fixture.js", import.meta.url); fileURLToPath(urlRef);',
        'function scopedHref() { const hrefRef = new URL("./fixture.js", import.meta.url).href; return fileURLToPath(hrefRef); }',
        'const __dirname = import.meta.dirname;',
        'let __filename = import.meta.filename;',
        'function scoped() { var __dirname = import.meta.dirname; }',
        'fileURLToPath(new URL(file, dir));',
        "const urls = { local: new URL('./a.js', import.meta.url), remote: suppliedFileUrl }; function resolve(key) { return fileURLToPath(urls[key]); }",
        "const file = new URL('./b.js', import.meta.url); function fromArgument(file) { return fileURLToPath(file); }",
        'export const fromArrow = file => fileURLToPath(file);',
        'for (const file of suppliedURLs) fileURLToPath(file);',
        'for (const file in suppliedURLMap) fileURLToPath(file);',
        'for (let file = firstUrl; file; file = nextUrl(file)) fileURLToPath(file);',
        'function fromDefaultParam(file, resolved = fileURLToPath(file)) { return resolved; }',
        "function innerShadow() { const scopedTarget = new URL('./c.js', import.meta.url); const arrow = scopedTarget => fileURLToPath(scopedTarget); for (const scopedTarget of suppliedURLs) fileURLToPath(scopedTarget); return arrow; }",
        "const root = resolve(import.meta.dirname, '..');",
        'const selfPath = import.meta.filename;',
        '"const __dirname = import.meta.dirname;";',
      ].join('\n'),
    );
    const testFileResult = spawnSync(process.execPath, [
      biome, 'lint', '--only=plugin', '--reporter=json', 'src/components/importMeta.test.js',
    ], { cwd: root, encoding: 'utf8' });
    expect(testFileResult.error).toBeUndefined();
    expect(testFileResult.status, testFileResult.stderr).toBe(1);
    const { diagnostics: testFileDiagnostics } = JSON.parse(testFileResult.stdout);
    expect(testFileDiagnostics.map(({ category, severity, location }) => [
      category, severity, location?.start?.line,
    ])).toEqual([
      ['plugin', 'error', 1],
      ['plugin', 'error', 2],
      ['plugin', 'error', 3],
      ['plugin', 'error', 4],
      ['plugin', 'error', 5],
      ['plugin', 'error', 6],
      ['plugin', 'error', 7],
      ['plugin', 'error', 8],
    ]);

    for (const extension of ['js', 'jsx']) {
      const reactLegacyTestFile = `reactLegacyApis.test.${extension}`;
      writeFileSync(
        join(fixtureDir, reactLegacyTestFile),
        [
          'findDOMNode(element);',
          'forwardRef(Fn);',
          'React.forwardRef(Fn);',
          '<MyContext.Provider value={v}>{children}</MyContext.Provider>;',
          '<MyContext.Provider value={v} />;',
          'createElement(MyContext.Provider, { value: v }, children);',
          'React.createElement(MyContext.Provider, { value: v }, children);',
          'this.state.count = 1;',
          'memo(() => <div />);',
          '<MyContext value={v}>{children}</MyContext>;',
          'createElement(MyContext, { value: v }, children);',
          'memo(function Named() { return <div />; });',
          '"<MyContext.Provider value={v} />";',
          'memo(async () => <div />);',
          'memo(function () {}, areEqual);',
          'React.memo(function () {});',
          'createElement(A.B.Provider, null);',
          'this.state.a.b ??= 1;',
          'useMemo(() => 1);',
          'memo(function Named() {});',
          'createElement(Context, null);',
        ].join('\n'),
      );
      const reactLegacyResult = spawnSync(process.execPath, [
        biome, 'lint', '--only=plugin', '--reporter=json', `src/components/${reactLegacyTestFile}`,
      ], { cwd: root, encoding: 'utf8' });
      expect(reactLegacyResult.error).toBeUndefined();
      expect(reactLegacyResult.status, reactLegacyResult.stderr).toBe(1);
      const { diagnostics: reactLegacyDiagnostics } = JSON.parse(reactLegacyResult.stdout);
      expect(reactLegacyDiagnostics.map(({ category, severity, location }) => [
        category, severity, location?.start?.line,
      ])).toEqual([
        ['plugin', 'error', 1],
        ['plugin', 'error', 2],
        ['plugin', 'error', 3],
        ['plugin', 'error', 4],
        ['plugin', 'error', 5],
        ['plugin', 'error', 6],
        ['plugin', 'error', 7],
        ['plugin', 'error', 8],
        ['plugin', 'error', 9],
        ['plugin', 'error', 14],
        ['plugin', 'error', 15],
        ['plugin', 'error', 16],
        ['plugin', 'error', 17],
        ['plugin', 'error', 18],
      ]);

      const testFile = `legacyThree.test.${extension}`;
      writeFileSync(
        join(fixtureDir, testFile),
        [
          `import { GLTFLoader } from '${LEGACY_THREE}/loaders/GLTFLoader.js';`,
          `export { OrbitControls } from '${LEGACY_THREE}/controls/OrbitControls.js';`,
          `const lazy = import('${LEGACY_THREE}/exporters/USDZExporter.js');`,
          "import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';",
          `'/app/node_modules/${LEGACY_THREE}/loaders/GLTFLoader.js';`,
        ].join('\n'),
      );
      const legacyThreeResult = spawnSync(process.execPath, [
        biome, 'lint', '--only=plugin', '--reporter=json', `src/components/${testFile}`,
      ], { cwd: root, encoding: 'utf8' });
      expect(legacyThreeResult.error).toBeUndefined();
      expect(legacyThreeResult.status, legacyThreeResult.stderr).toBe(1);
      const legacyThreeDiagnostics = JSON.parse(legacyThreeResult.stdout).diagnostics;
      expect(legacyThreeDiagnostics.map(({ category, severity, location }) => [
        category, severity, location?.start?.line,
      ])).toEqual([['plugin', 'error', 1], ['plugin', 'error', 2], ['plugin', 'error', 3]]);

      const twTestFile = `tailwindV3.test.${extension}`;
      writeFileSync(
        join(fixtureDir, twTestFile),
        [
          `const a = '${LEGACY_FLEX_SHRINK}';`,
          `const b = '${LEGACY_BG_GRADIENT}-r from-port-accent to-cyan-400';`,
          `const c = \`${LEGACY_BG_GRADIENT}-bl from-black to-transparent\`;`,
          `const d = 'focus:${LEGACY_OUTLINE_NONE}';`,
          `const e = \`peer-focus-visible:${LEGACY_OUTLINE_NONE} \${tone}\`;`,
          `const f = 'bg-${LEGACY_VAR_PREFIX}wr-reading-paper)]';`,
          `const g = 'text-${LEGACY_VAR_PREFIX}port-terminal-text)]/75';`,
          `const h = '${LEGACY_BANG}py-1';`,
          `const i = \`pointer-coarse:${LEGACY_BANG}min-h-11 \${tone}\`;`,
          "const ok1 = 'shrink-0 bg-linear-to-r from-port-accent to-cyan-400 focus:outline-hidden bg-(--wr-reading-paper) text-(--port-terminal-text)/75 py-1! pointer-coarse:min-h-11!';",
          `const ok2 = 'my-${LEGACY_FLEX_SHRINK} ${LEGACY_BG_GRADIENT}-right my-${LEGACY_OUTLINE_NONE} !important Hello! text-sm';`,
        ].join('\n'),
      );
      const twResult = spawnSync(process.execPath, [
        biome, 'lint', '--only=plugin', '--reporter=json', `src/components/${twTestFile}`,
      ], { cwd: root, encoding: 'utf8' });
      expect(twResult.error).toBeUndefined();
      expect(twResult.status, twResult.stderr).toBe(1);
      const { diagnostics: twDiagnostics } = JSON.parse(twResult.stdout);
      expect(twDiagnostics.map(({ category, severity, location }) => [
        category, severity, location?.start?.line,
      ])).toEqual([
        ['plugin', 'error', 1],
        ['plugin', 'error', 2],
        ['plugin', 'error', 3],
        ['plugin', 'error', 4],
        ['plugin', 'error', 5],
        ['plugin', 'error', 6],
        ['plugin', 'error', 7],
        ['plugin', 'error', 8],
        ['plugin', 'error', 9],
      ]);
      const diagnosticText = (d) => (Array.isArray(d.message) ? d.message.map((part) => part.content ?? '').join('') : String(d.description ?? d.message ?? ''));
      expect(diagnosticText(twDiagnostics[0])).toContain('shrink-0');
      expect(diagnosticText(twDiagnostics[1])).toContain('bg-linear-to-*');
      expect(diagnosticText(twDiagnostics[2])).toContain('bg-linear-to-*');
      expect(diagnosticText(twDiagnostics[3])).toContain('outline-hidden');
      expect(diagnosticText(twDiagnostics[4])).toContain('outline-hidden');
      expect(diagnosticText(twDiagnostics[5])).toContain('(--...)');
      expect(diagnosticText(twDiagnostics[6])).toContain('(--...)');
      expect(diagnosticText(twDiagnostics[7])).toContain("trailing '!'");
      expect(diagnosticText(twDiagnostics[8])).toContain("trailing '!'");

      const pwTestFile = `playwrightWaits.browser.test.${extension}`;
      writeFileSync(
        join(fixtureDir, pwTestFile),
        [
          'await page.waitForTimeout(250);',
          "await page['waitForTimeout'](500);",
          "await page.goto(url, { waitUntil: 'networkidle' });",
          'await page.goto(url, { waitUntil: "networkidle" });',
          "await page.goto(url, { waitUntil: 'load' });",
          'await page.clock.runFor(500);',
        ].join('\n'),
      );
      const pwResult = spawnSync(process.execPath, [
        biome, 'lint', '--only=plugin', '--reporter=json', `src/components/${pwTestFile}`,
      ], { cwd: root, encoding: 'utf8' });
      expect(pwResult.error).toBeUndefined();
      expect(pwResult.status, pwResult.stderr).toBe(1);
      const { diagnostics: pwDiagnostics } = JSON.parse(pwResult.stdout);
      expect(pwDiagnostics.map(({ category, severity, location }) => [
        category, severity, location?.start?.line,
      ])).toEqual([
        ['plugin', 'error', 1],
        ['plugin', 'error', 2],
        ['plugin', 'error', 3],
        ['plugin', 'error', 4],
      ]);

      const uploadFile = `playwrightUploads.${extension}`;
      writeFileSync(
        join(fixtureDir, uploadFile),
        [
          "await page.setInputFiles('#bundle', zip);",
          "await page?.setInputFiles('#bundle', zip);",
          "await page['setInputFiles']('#bundle', zip);",
          'await page["setInputFiles"]("#bundle", zip);',
          "await page.locator('#bundle').setInputFiles(zip);",
          "await page.getByLabel('Upload').setInputFiles(file);",
          'await locator.setInputFiles(path, { timeout: 5000 });',
          'await input.first().setInputFiles(path, { timeout: 5000 });',
        ].join('\n'),
      );
      const uploadResult = spawnSync(process.execPath, [
        biome, 'lint', '--only=plugin', '--reporter=json', `src/components/${uploadFile}`,
      ], { cwd: root, encoding: 'utf8' });
      expect(uploadResult.error).toBeUndefined();
      expect(uploadResult.status, uploadResult.stderr).toBe(1);
      const { diagnostics: uploadDiagnostics } = JSON.parse(uploadResult.stdout);
      expect(uploadDiagnostics.map(({ category, severity, location }) => [
        category, severity, location?.start?.line,
      ])).toEqual([
        ['plugin', 'error', 1],
        ['plugin', 'error', 2],
        ['plugin', 'error', 3],
        ['plugin', 'error', 4],
      ]);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
