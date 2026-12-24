import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaffoldPortOS } from './scaffoldPortOS.js';

// The route test mocks scaffoldPortOS, so this is the only coverage of what a new app actually receives.
describe('scaffoldPortOS generated app', () => {
  let appDir;

  beforeEach(async () => {
    appDir = await mkdtemp(join(tmpdir(), 'portos-scaffold-'));
    await scaffoldPortOS({ repoPath: appDir, name: 'Example App', dirName: 'example-app', uiPort: 3100, apiPort: 3101, addStep: () => {} });
  });

  afterEach(async () => {
    await rm(appDir, { recursive: true, force: true });
  });

  it('points the generated server at the data directory the seeded providers were written to', async () => {
    const serverSource = await readFile(join(appDir, 'server', 'index.js'), 'utf8');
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

    const rootPkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'));
    const serverPkg = JSON.parse(await readFile(join(appDir, 'server', 'package.json'), 'utf8'));
    expect(rootPkg.engines?.node).toBe('>=20.11.0');
    expect(serverPkg.engines?.node).toBe('>=20.11.0');
    const readme = await readFile(join(appDir, 'README.md'), 'utf8');
    expect(readme).toContain('Node.js 20.11+');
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
