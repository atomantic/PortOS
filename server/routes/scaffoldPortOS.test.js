import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { EXPRESS_RANGE, REACT_PLUGIN_RANGE, ZOD_RANGE } from '../lib/scaffoldSnippets.js';
import { AI_TOOLKIT_RANGE, AI_TOOLKIT_REACT_RANGE, scaffoldPortOS } from './scaffoldPortOS.js';

const parseCaretSemver = (range) => {
  const match = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  if (!match) return null;
  return match.slice(1).map(Number);
};

// Checks whether a generated caret range's minimum version satisfies a caret peer range (^major.minor.patch).
const satisfiesCaretPeer = (generatedRange, peerRange) => {
  const gen = parseCaretSemver(generatedRange);
  const peer = parseCaretSemver(peerRange);
  if (!gen || !peer || gen[0] !== peer[0]) return false;
  if (gen[1] !== peer[1]) return gen[1] > peer[1];
  return gen[2] >= peer[2];
};

// The route test mocks scaffoldPortOS, so this is the only coverage of what a new app actually receives.
describe('scaffoldPortOS generated app', () => {
  let appDir;
  let rootManifest;
  let clientManifest;
  let serverManifest;

  beforeEach(async () => {
    appDir = await mkdtemp(join(tmpdir(), 'portos-scaffold-'));
    [rootManifest, clientManifest, serverManifest] = await Promise.all([
      readFile(new URL('../../package.json', import.meta.url), 'utf8').then(JSON.parse),
      readFile(new URL('../../client/package.json', import.meta.url), 'utf8').then(JSON.parse),
      readFile(new URL('../../server/package.json', import.meta.url), 'utf8').then(JSON.parse)
    ]);
    await scaffoldPortOS({ repoPath: appDir, name: 'Example App', dirName: 'example-app', uiPort: 3100, apiPort: 3101, addStep: () => {} });
  });

  afterEach(async () => {
    await rm(appDir, { recursive: true, force: true });
  });

  const read = (...segments) => readFile(join(appDir, ...segments), 'utf8');
  const parseModule = async (...segments) => parse(await read(...segments), { sourceType: 'module', plugins: ['jsx'] });

  it('pairs generated plugin and template majors with the live PortOS manifests', () => {
    // @vitejs/plugin-react 6.x peers on vite ^8; Tailwind v4 template (@import "tailwindcss" +
    // @theme) pairs with tailwindcss/@tailwindcss/postcss ^4; Vitest config pairs with ^5.
    // A major bump in PortOS manifests must fail here immediately.
    expect(`^${clientManifest.devDependencies.vite}`).toMatch(/^\^8\./);
    expect(`^${clientManifest.devDependencies.tailwindcss}`).toMatch(/^\^4\./);
    expect(`^${clientManifest.devDependencies['@tailwindcss/postcss']}`).toMatch(/^\^4\./);
    expect(`^${serverManifest.devDependencies.vitest}`).toMatch(/^\^5\./);
  });

  it('derives root, client, and server manifest versions from PortOS manifests', async () => {
    const rootPkg = JSON.parse(await read('package.json'));
    const clientPkg = JSON.parse(await read('client', 'package.json'));
    const serverPkg = JSON.parse(await read('server', 'package.json'));
    const expectedNodeMajor = Number(rootManifest.engines.node.match(/(\d+)\./)[1]);

    expect(rootPkg.engines?.node).toBe(rootManifest.engines.node);
    expect(serverPkg.engines?.node).toBe(rootManifest.engines.node);
    expect(expectedNodeMajor).toBeGreaterThanOrEqual(24);

    expect(clientPkg.dependencies['portos-ai-toolkit']).toBe(AI_TOOLKIT_RANGE);
    expect(clientPkg.dependencies.react).toBe(AI_TOOLKIT_REACT_RANGE);
    expect(clientPkg.dependencies['react-dom']).toBe(AI_TOOLKIT_REACT_RANGE);
    expect(clientPkg.devDependencies).toEqual({
      '@tailwindcss/postcss': `^${clientManifest.devDependencies['@tailwindcss/postcss']}`,
      '@vitejs/plugin-react': REACT_PLUGIN_RANGE,
      postcss: `^${clientManifest.devDependencies.postcss ?? clientManifest.overrides.postcss}`,
      tailwindcss: `^${clientManifest.devDependencies.tailwindcss}`,
      vite: `^${clientManifest.devDependencies.vite}`
    });
    expect(clientPkg.devDependencies.autoprefixer).toBeUndefined();

    expect(serverPkg.dependencies['portos-ai-toolkit']).toBe(AI_TOOLKIT_RANGE);
    expect(serverPkg.dependencies.express).toBe(EXPRESS_RANGE);
    expect(serverPkg.dependencies.zod).toBe(ZOD_RANGE);
    expect(serverPkg.devDependencies.vitest).toBe(`^${serverManifest.devDependencies.vitest}`);

    const readme = await read('README.md');
    expect(readme).toContain(`Node.js ${expectedNodeMajor}+`);
    expect(readme).toContain(rootManifest.engines.node);
    expect(readme).not.toContain('20.11');

    const ci = await read('.github', 'workflows', 'ci.yml');
    const release = await read('.github', 'workflows', 'release.yml');
    expect(ci).toContain(`node-version: [${expectedNodeMajor}.x]`);
    expect(ci).not.toContain('20.x');
    expect(release).toContain(`Use Node.js ${expectedNodeMajor}.x`);
    expect(release).toContain(`node-version: ${expectedNodeMajor}.x`);
    expect(release).not.toContain('20.x');
  });

  it('keeps generated dependencies peer-compatible with portos-ai-toolkit without peer-bypass flags', async () => {
    const rootPkg = JSON.parse(await read('package.json'));
    const clientPkg = JSON.parse(await read('client', 'package.json'));
    const serverPkg = JSON.parse(await read('server', 'package.json'));
    const ci = await read('.github', 'workflows', 'ci.yml');

    // Published portos-ai-toolkit@0.8.4 peerDependencies:
    // react ^18.3.1, react-dom ^18.3.1, express ^4.21.2 || ^5.2.1, socket.io ^4.8.3, socket.io-client ^4.8.3.
    expect(satisfiesCaretPeer(clientPkg.dependencies.react, '^18.3.1')).toBe(true);
    expect(satisfiesCaretPeer(clientPkg.dependencies['react-dom'], '^18.3.1')).toBe(true);
    expect(satisfiesCaretPeer(clientPkg.dependencies['socket.io-client'], '^4.8.3')).toBe(true);
    expect(satisfiesCaretPeer(clientPkg.devDependencies.vite, '^8.0.0')).toBe(true);

    expect(
      satisfiesCaretPeer(serverPkg.dependencies.express, '^4.21.2') ||
      satisfiesCaretPeer(serverPkg.dependencies.express, '^5.2.1')
    ).toBe(true);
    expect(satisfiesCaretPeer(serverPkg.dependencies['socket.io'], '^4.8.3')).toBe(true);
    expect(satisfiesCaretPeer(serverPkg.dependencies.zod, '^4.3.6')).toBe(true);

    // Generated installs must resolve cleanly with plain `npm install` (no --legacy-peer-deps / --force).
    expect(rootPkg.scripts['install:all']).toBe('cd client && npm install && cd ../server && npm install');
    expect(rootPkg.scripts['install:all']).not.toMatch(/--legacy-peer-deps|--force/);
    expect(ci).not.toMatch(/--legacy-peer-deps|--force/);
  });

  it('emits Tailwind CSS v4 configuration and custom app-* @theme color tokens', async () => {
    await expect(access(join(appDir, 'client', 'tailwind.config.js'))).rejects.toThrow();

    const postcssConfig = await read('client', 'postcss.config.js');
    expect(postcssConfig).toContain("'@tailwindcss/postcss'");
    expect(postcssConfig).not.toContain('autoprefixer');

    const css = await read('client', 'src', 'index.css');
    expect(css).toContain('@import "tailwindcss";');
    expect(css).not.toContain('@tailwind base');
    expect(css).toContain('@theme {');
    for (const token of [
      '--color-app-bg: #0f0f0f;',
      '--color-app-card: #1a1a1a;',
      '--color-app-border: #2a2a2a;',
      '--color-app-accent: #3b82f6;',
      '--color-app-success: #22c55e;',
      '--color-app-warning: #f59e0b;',
      '--color-app-error: #ef4444;'
    ]) {
      expect(css).toContain(token);
    }
  });

  it('emits named React entry imports, node: built-in specifiers, and valid JS/JSX modules', async () => {
    const mainJsx = await read('client', 'src', 'main.jsx');
    expect(mainJsx).toContain("import { StrictMode } from 'react';");
    expect(mainJsx).toContain("import { createRoot } from 'react-dom/client';");
    expect(mainJsx).not.toContain('ReactDOM');

    const serverIndex = await read('server', 'index.js');
    expect(serverIndex).toContain("import { createServer } from 'node:http';");
    expect(serverIndex).toContain("import { extname, join } from 'node:path';");
    expect(serverIndex).not.toMatch(/from ['"](http|path)['"]/);

    const generatedModules = [
      ['scripts', 'dev.js'],
      ['client', 'vite.config.js'],
      ['client', 'postcss.config.js'],
      ['client', 'src', 'main.jsx'],
      ['client', 'src', 'App.jsx'],
      ['client', 'src', 'pages', 'AIProviders.jsx'],
      ['server', 'index.js'],
      ['server', 'vitest.config.js']
    ];
    for (const segments of generatedModules) {
      await expect(parseModule(...segments)).resolves.toBeDefined();
    }
  });

  it('uses the ecosystem ports for dev and serves production UI from the API', async () => {
    const clientPkg = JSON.parse(await read('client', 'package.json'));
    expect(clientPkg.scripts.dev).toBe('vite');
    const config = await read('client', 'vite.config.js');
    expect(config).toContain('port: Number(process.env.VITE_PORT) || ecosystem.PORTS.UI');
    expect(config).toContain("allowedHosts: ['.ts.net']");
    expect(config).toContain('http://127.0.0.1:${process.env.PORT || ecosystem.PORTS.API}');
    expect(config).toContain("'/api': {");
    expect(config).toContain("'/socket.io': {");

    const server = await read('server', 'index.js');
    expect(server).toContain('process.env.PORT || ecosystem.PORTS.API;');
    expect(server).toMatch(/app.get\('\/api\/health'[\s\S]*const distDir = join\(import.meta.dirname, '\.\.', "client\/dist"\);/);
    expect(server).toContain('express.static(distDir)');
    expect(server).toContain('res.sendFile(indexFile,');
  });

  it('points the generated server at the data directory the seeded providers were written to', async () => {
    const serverSource = await read('server', 'index.js');
    const declaration = serverSource.match(/^const DATA_DIR = (.+);$/m);
    expect(declaration).not.toBeNull();
    expect(serverSource).toMatch(/dataDir: DATA_DIR,/);

    // Resolve the generated expression as if evaluated in <app>/server/index.js. A cwd-relative
    // path would resolve somewhere else for `npm run dev` (cwd server/) than for PM2 (cwd app root).
    const moduleDir = join(appDir, 'server');
    const resolveDataDir = new Function('join', 'moduleDir',
      `return ${declaration[1].replaceAll('import.meta.dirname', 'moduleDir')};`);
    const dataDir = resolveDataDir(join, moduleDir);
    expect(dataDir).toBe(join(appDir, 'data'));

    const seeded = JSON.parse(await readFile(join(dataDir, 'providers.json'), 'utf8'));
    expect(seeded.activeProvider).toBe('claude-code');
    expect(seeded.providers['claude-code'].enabled).toBe(true);
  });

  it('lets the generated CI pass before the app has any tests', async () => {
    const vitestConfig = await readFile(join(appDir, 'server', 'vitest.config.js'), 'utf8');
    expect(vitestConfig).toMatch(/passWithNoTests: true/);
    const ci = await readFile(join(appDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ci).toMatch(/working-directory: \.\/server\n\s+run: npm test/);
  });

  it('publishes the generated release with the preinstalled gh CLI, pinned to the verified SHA', async () => {
    const release = await readFile(join(appDir, '.github', 'workflows', 'release.yml'), 'utf8');
    expect(release).not.toMatch(/softprops\/action-gh-release/);
    expect(release).toMatch(/TARGET_SHA: \$\{\{ github\.sha \}\}/);
    expect(release).toMatch(/gh release create "\$RELEASE_TAG"[\s\S]*?--target "\$TARGET_SHA"[\s\S]*?--notes-file "\$RUNNER_TEMP\/release-body\.md"/);
    expect(release).toContain('printf \'%s\\n\' "$CHANGELOG" > "$RUNNER_TEMP/release-body.md"');
    // The version step used to be a shell parse error (escaped quotes inside $()), failing the release job.
    expect(release).toContain('echo "version=$(node -p "require(\'./package.json\').version")" >> "$GITHUB_OUTPUT"');
  });

  it('keeps generated workflow version staging and dev branch preparation valid', async () => {
    const ci = await read('.github', 'workflows', 'ci.yml');
    const release = await read('.github', 'workflows', 'release.yml');

    expect(ci).toMatch(/push:\n\s+branches: \[main, dev\]/);
    for (const workflow of [ci, release]) {
      expect(workflow).not.toMatch(/git add[^\n]*package-lock\.json/);
      expect(workflow).toContain('for lockfile in client/package-lock.json server/package-lock.json; do');
      expect(workflow).toContain('if [ -f "$lockfile" ]; then git add "$lockfile"; fi');
    }

    expect(release).toContain('git ls-remote --exit-code --heads origin dev');
    expect(release).toContain('elif [ "$status" -eq 2 ]; then');
    expect(release).toContain('git ls-remote failed with status $status');
    expect(release).toContain("steps.dev-branch.outputs.exists == 'true'");
  });

  it('runs dev servers through a zero-dependency runner instead of concurrently', async () => {
    const pkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'));
    expect(JSON.stringify(pkg)).not.toMatch(/concurrently/);
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.scripts.dev).toBe('node scripts/dev.js');
    expect(pkg.scripts['install:all']).not.toMatch(/^npm install/);
    const runner = await readFile(join(appDir, 'scripts', 'dev.js'), 'utf8');
    expect(runner).toContain('["dev:server","dev:client"]');
    const ci = await readFile(join(appDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ci).not.toMatch(/Install root dependencies/);
  });
});
