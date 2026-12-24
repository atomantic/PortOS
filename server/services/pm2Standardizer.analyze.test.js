import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('./provider/providers.js', () => ({
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'p1', name: 'Test Provider', type: 'cli', enabled: true }),
  getProviderById: vi.fn(),
}));
vi.mock('./promptRunner.js', () => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('./apps.js', () => ({
  getReservedPorts: vi.fn().mockResolvedValue([]),
  getAllApps: vi.fn().mockResolvedValue([]),
}));
vi.mock('../lib/platform.js', async (importOriginal) => ({
  ...await importOriginal(),
  getListeningPorts: vi.fn().mockResolvedValue([]),
}));

import { analyzeApp } from './pm2Standardizer.js';
import { runPromptThroughProvider } from './promptRunner.js';
import { parseEcosystemConfig } from './streamingDetect.js';

describe('analyzeApp port handling', () => {
  let repo;
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'portos-std-'));
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'site', scripts: { start: 'node serve.js' } }));
    return () => rmSync(repo, { recursive: true, force: true });
  });

  it('moves a browser-blocked port and writes a ui label so a static server gets an Open link', async () => {
    runPromptThroughProvider.mockResolvedValue({
      text: JSON.stringify({
        processes: [{
          name: 'site', cwd: '.', script: 'serve.js', watch: false,
          ports: { ui: 6000 },
          env: { NODE_ENV: 'development', PORT: 6000 },
        }],
        strayPorts: [],
        reasoning: 'static server',
      }),
    });

    const result = await analyzeApp(repo);

    expect(result.success).toBe(true);
    expect(result.proposedChanges.portReassignments).toEqual([{ from: 6000, to: 5570 }]);
    const [proc] = parseEcosystemConfig(result.proposedChanges.ecosystemContent).processes;
    expect(proc.ports).toEqual({ ui: 5570 });
  });

  it('drops a malformed ports map instead of writing it into the ecosystem file', async () => {
    runPromptThroughProvider.mockResolvedValue({
      text: JSON.stringify({
        processes: [{
          name: 'site', cwd: '.', script: 'serve.js', watch: false,
          ports: { ui: 'sixty' },
          env: { NODE_ENV: 'development', PORT: 5580 },
        }],
        strayPorts: [],
      }),
    });

    const result = await analyzeApp(repo);

    const [proc] = parseEcosystemConfig(result.proposedChanges.ecosystemContent).processes;
    expect(proc.ports).toEqual({ api: 5580 });
  });
});

describe('analyzeApp package-binary launchers', () => {
  let repo;
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'portos-std-'));
    return () => rmSync(repo, { recursive: true, force: true });
  });

  const analyzeLaunchers = async (...launchers) => {
    runPromptThroughProvider.mockResolvedValue({
      text: JSON.stringify({
        processes: launchers.map((launcher, i) => ({ name: `site-${i}`, cwd: '.', watch: false, ...launcher })),
        strayPorts: [],
      }),
    });
    const result = await analyzeApp(repo);
    const module = { exports: {} };
    new Function('module', result.proposedChanges.ecosystemContent)(module);
    return module.exports.apps.map(({ script, args }) => ({ script, args }));
  };

  it('asks for npm exec --no and never for npx', async () => {
    await analyzeLaunchers();

    const { prompt } = runPromptThroughProvider.mock.lastCall[0];
    expect(prompt).not.toMatch(/npx/i);
    expect(prompt).toContain('exec --no -- <bin>');
    expect(prompt).toContain('exec --no -- vite --host --port XXXX');
  });

  it('writes an npx reply as a launcher that cannot install packages', async () => {
    const written = await analyzeLaunchers(
      { script: 'npx', args: 'vite --host --port 5571' },
      { script: 'npx', args: ['-y', 'serve', 'dist'] },
      { script: '/usr/local/bin/npx --yes vite', args: '--host' },
      { script: 'npx.cmd', args: '-y vite' },
      { script: 'npx', args: '--package vite -p=serve --yes -- vite --title "a  b"' },
      { script: 'npx', args: '--yes=true vite' },
      { script: 'C:\\Program Files\\nodejs\\npx.cmd', args: 'vite' },
      { script: '"/opt/node tools/npx" vite', args: '--host' },
      { script: 'npx tool --title "a b"', args: ['--host'] },
    );

    expect(written).toEqual([
      { script: 'npm', args: 'exec --no -- vite --host --port 5571' },
      { script: 'npm', args: ['exec', '--no', '--', 'serve', 'dist'] },
      { script: 'npm', args: 'exec --no -- vite --host' },
      { script: 'npm', args: 'exec --no -- vite' },
      { script: 'npm', args: 'exec --no --package=vite --package=serve -- vite --title "a  b"' },
      // An option PortOS does not translate stays behind `--`, where npm rejects it.
      { script: 'npm', args: 'exec --no -- --yes=true vite' },
      { script: 'npm', args: 'exec --no -- vite' },
      { script: 'npm', args: 'exec --no -- vite --host' },
      { script: 'npm', args: ['exec', '--no', '--', 'tool', '--title', 'a b', '--host'] },
    ]);
  });

  it('writes npm and file entry point launchers unchanged', async () => {
    const launchers = [
      { script: 'npm', args: 'run dev' },
      { script: 'server/index.js', args: '--verbose' },
      { script: 'node_modules/.bin/vite', args: ['--host'] },
      { script: 'scripts/run-npx.js', args: 'npx' },
    ];

    expect(await analyzeLaunchers(...launchers)).toEqual(launchers);
  });
});
