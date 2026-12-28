import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parse } from '@babel/parser';

vi.mock('../lib/childProcess.js', async (importOriginal) => ({ ...await importOriginal(), spawn: vi.fn() }));

import { scaffoldVite } from './scaffoldVite.js';
import { EXPRESS_RANGE, REACT_PLUGIN_RANGE } from '../lib/scaffoldSnippets.js';
import { spawn } from '../lib/childProcess.js';

// The route test mocks scaffoldVite, so this is the only coverage of what a new app actually receives.
const REACT_FILES = [
  '.gitignore',
  'index.html',
  'package.json',
  'src/App.jsx',
  'src/index.css',
  'src/main.jsx',
  'vite.config.js'
];

const listFiles = async (root) => (await readdir(root, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .sort();

describe('scaffoldVite generated app', () => {
  let appDir;
  let pins;

  beforeEach(async () => {
    vi.clearAllMocks();
    appDir = await mkdtemp(join(tmpdir(), 'portos-scaffold-vite-'));
    const client = JSON.parse(await readFile(new URL('../../client/package.json', import.meta.url), 'utf8'));
    pins = {
      dependencies: { react: `^${client.dependencies.react}`, 'react-dom': `^${client.dependencies['react-dom']}` },
      devDependencies: {
        '@vitejs/plugin-react': REACT_PLUGIN_RANGE,
        vite: `^${client.devDependencies.vite}`
      }
    };
  });

  it('pairs the generated React plugin range with the Vite major it supports', () => {
    // @vitejs/plugin-react 6.x peers on vite ^8. A Vite major bump in
    // client/package.json needs the matching plugin range in scaffoldVite.js.
    expect(pins.devDependencies.vite).toMatch(/^\^8\./);
  });

  afterEach(async () => {
    await rm(appDir, { recursive: true, force: true });
  });

  const scaffold = (template, extra = {}) => scaffoldVite({
    repoPath: appDir, dirName: 'example-app', template, addStep: () => {}, ...extra
  });
  const read = (file) => readFile(join(appDir, file), 'utf8');
  const parseModule = async (file) => parse(await read(file), { sourceType: 'module', plugins: ['jsx'] });

  it('writes the owned vite-react template without spawning anything', async () => {
    const addStep = vi.fn();
    await scaffold('vite-react', { addStep });

    expect(spawn).not.toHaveBeenCalled();
    expect(await listFiles(appDir)).toEqual(REACT_FILES);
    const pkg = JSON.parse(await read('package.json'));
    expect(pkg).toMatchObject({ name: 'example-app', type: 'module' });
    expect(pkg.scripts).toEqual({ dev: 'vite', build: 'vite build', preview: 'vite preview' });
    expect(pkg.dependencies).toEqual(pins.dependencies);
    expect(pkg.devDependencies).toEqual(pins.devDependencies);
    expect(await read('index.html')).toContain('<title>example-app</title>');
    const config = await read('vite.config.js');
    expect(config).toContain('port: Number(process.env.VITE_PORT) || ecosystem.PORTS.UI');
    expect(config).toContain("allowedHosts: ['.ts.net']");
    expect(config).not.toContain('proxy:');
    for (const file of ['vite.config.js', 'src/main.jsx', 'src/App.jsx']) {
      await expect(parseModule(file)).resolves.toBeDefined();
    }
    expect(addStep.mock.calls).toEqual([['Create Vite project', 'done']]);
  });

  it('adds the Express server and dev runner for vite-express', async () => {
    const addStep = vi.fn();
    await scaffold('vite-express', { addStep });

    expect(spawn).not.toHaveBeenCalled();
    expect(await listFiles(appDir)).toEqual([...REACT_FILES, 'scripts/dev.js', 'server/index.js'].sort());
    const pkg = JSON.parse(await read('package.json'));
    expect(pkg.name).toBe('example-app');
    expect(pkg.scripts).toEqual({
      dev: 'vite',
      build: 'vite build',
      preview: 'vite preview',
      server: 'node server/index.js',
      'dev:all': 'node scripts/dev.js'
    });
    expect(pkg.dependencies).toEqual({ ...pins.dependencies, express: EXPRESS_RANGE });
    expect(pkg.devDependencies).toEqual(pins.devDependencies);
    const config = await read('vite.config.js');
    expect(config).toContain('port: Number(process.env.VITE_PORT) || ecosystem.PORTS.UI');
    expect(config).toContain("allowedHosts: ['.ts.net']");
    expect(config).toContain("'/api': {");
    expect(config).toContain('http://127.0.0.1:${process.env.PORT || ecosystem.PORTS.API}');
    const server = await read('server/index.js');
    expect(server).toContain('process.env.PORT || ecosystem.PORTS.API;');
    expect(server).toMatch(/app.get\('\/api\/health'[\s\S]*const distDir = join\(import.meta.dirname, '\.\.', "dist"\);/);
    expect(server).toContain('express.static(distDir)');
    expect(server).toContain('res.sendFile(indexFile,');
    expect(await read('scripts/dev.js')).toContain('["dev","server"]');
    for (const file of ['vite.config.js', 'src/main.jsx', 'src/App.jsx', 'server/index.js', 'scripts/dev.js']) {
      await expect(parseModule(file)).resolves.toBeDefined();
    }
    expect(addStep.mock.calls).toEqual([['Create Vite project', 'done'], ['Add Express server', 'done']]);
  });
});
