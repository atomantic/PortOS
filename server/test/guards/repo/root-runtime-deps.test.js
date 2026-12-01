import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import { PM2_PRIVACY_KEYS } from '../../../../scripts/lib/pm2Resolve.js';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

const rootManifest = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url)));
const serverManifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url)));

it('runs root PM2 commands using the server production dependency (#3454, #19460)', () => {
  expect(rootManifest.dependencies).toBeUndefined();
  expect(rootManifest.devDependencies).toBeUndefined();
  expect(rootManifest.overrides).toBeUndefined();
  expect(Object.values(rootManifest.scripts).join('\n')).not.toMatch(/\.\/node_modules\//);
  expect(serverManifest.dependencies.pm2).toMatch(/^\d+\.\d+\.\d+$/);
  const names = Object.keys(rootManifest.scripts).filter(name => name.startsWith('pm2:'));
  expect(names).toContain('pm2:start');
  for (const name of [...names, 'dev:stop']) {
    expect(rootManifest.scripts[name]).toContain('node scripts/pm2-cli.js ');
    expect(rootManifest.scripts[name]).not.toContain('node_modules/pm2');
  }
});

it('gives every PM2 starter the privacy env that stops the version.pm2.io beacon', () => {
  const { apps } = createRequire(import.meta.url)('../../../../ecosystem.config.cjs');
  const { env } = apps.find((app) => app.name === 'portos-server');
  for (const key of PM2_PRIVACY_KEYS) expect(env[key], key).toBe(process.env[key]);

  // A script that spawns PM2_BIN or calls importPm2 must load the resolver, directly or through a module that does.
  const loadsResolver = (file, seen = new Set()) => {
    if (file === 'scripts/lib/pm2Resolve.js') return true;
    if (seen.has(file)) return false;
    seen.add(file);
    const imports = readText(join(REPO_ROOT, file)).matchAll(/^(?:import|export)\b[^;]*?from\s+['"](\.[^'"]+)['"]/gm);
    return [...imports].some(([, specifier]) => loadsResolver(posix.join(posix.dirname(file), specifier), seen));
  };
  const scripts = trackedFiles(REPO_ROOT, ['scripts/**', 'autofixer/**', 'server/**'])
    .filter((file) => /\.(?:js|mjs|cjs)$/.test(file) && !/\.test\.|\/fixtures\//.test(file))
    // The server builds its own CLI path; its env comes from ecosystem.config.cjs above.
    .filter((file) => file !== 'server/services/pm2.js')
    .filter((file) => /\b(?:PM2_BIN(?:_PATH)?|importPm2)\b/.test(readText(join(REPO_ROOT, file))));
  expect(scripts).toContain('scripts/pm2-start.js');
  expect(scripts.filter((file) => !loadsResolver(file))).toEqual([]);
});
