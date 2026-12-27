import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  TRUSTED_REBUILD_PACKAGES,
  classifyVersionBump,
  evaluateSafeDependabotUpdate,
  hasIgnoreScripts,
  parseAdmissionArgs,
  parseDependabotNpmDirs,
  parseRawDiffEntries,
  requireDependabotAdmission,
} from './ci-dependabot-admission.js';
import { workflowJobs } from './lib/workflowJobs.js';
import { summarizeGateResults } from './ci-gate-report.js';
import { TRUSTED_REBUILDS } from './trusted-rebuilds.js';

const heldEvent = {
  pull_request: {
    user: { login: 'dependabot[bot]', type: 'Bot' },
    head: { ref: 'dependabot/npm_and_yarn/client/vite-8.4.4', repo: { full_name: 'atomantic/PortOS' } },
    base: { repo: { full_name: 'atomantic/PortOS' } },
  },
};

const held = {
  eventName: 'pull_request',
  event: { pull_request: { user: { login: 'dependabot[bot]' } } },
  attempt: '1',
  triggeringActor: 'dependabot[bot]',
};

const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
const DEPENDABOT_YML = readFileSync(new URL('../.github/dependabot.yml', import.meta.url), 'utf8');
const INTEGRITY = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

function makeFixture({
  dir = 'client',
  baseManifest = { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.2' } },
  headManifest = { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.4' } },
  baseLock = {
    name: 'portos-client',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.2' } },
      'node_modules/vite': { version: '8.4.2', resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.2.tgz', integrity: INTEGRITY },
    },
  },
  headLock = {
    name: 'portos-client',
    version: '1.0.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.4' } },
      'node_modules/vite': { version: '8.4.4', resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.4.tgz', integrity: INTEGRITY },
    },
  },
  npmrc = 'ignore-scripts=true\n',
  dependabotYaml = DEPENDABOT_YML,
  diffEntries = [
    { oldMode: '100644', newMode: '100644', status: 'M', path: `${dir}/package.json` },
    { oldMode: '100644', newMode: '100644', status: 'M', path: `${dir}/package-lock.json` },
  ],
  hasMergeParents = true,
  extraShows = {},
} = {}) {
  const rawDiff = diffEntries
    .map((entry) => (entry.extraPath
      ? `:${entry.oldMode} ${entry.newMode} 1111111 2222222 ${entry.status}\0${entry.path}\0${entry.extraPath}\0`
      : `:${entry.oldMode} ${entry.newMode} 1111111 2222222 ${entry.status}\0${entry.path}\0`))
    .join('');
  const shows = {
    'HEAD^1:.github/dependabot.yml': dependabotYaml,
    [`HEAD^1:${dir}/.npmrc`]: npmrc,
    [`HEAD^1:${dir}/package.json`]: JSON.stringify(baseManifest),
    [`HEAD:${dir}/package.json`]: JSON.stringify(headManifest),
    [`HEAD^1:${dir}/package-lock.json`]: JSON.stringify(baseLock),
    [`HEAD:${dir}/package-lock.json`]: JSON.stringify(headLock),
    ...extraShows,
  };
  return {
    hasMergeParents: () => hasMergeParents,
    diffRaw: () => rawDiff,
    show: (refSpec) => (Object.hasOwn(shows, refSpec) ? shows[refSpec] : null),
  };
}

describe('Dependabot admission helpers', () => {
  it('mirrors TRUSTED_REBUILDS from scripts/trusted-rebuilds.js', () => {
    const expected = Object.fromEntries(
      Object.entries(TRUSTED_REBUILDS).map(([dir, groups]) => [dir, groups.flatMap((g) => g.pkgs).sort()]),
    );
    const actual = Object.fromEntries(
      Object.entries(TRUSTED_REBUILD_PACKAGES).map(([dir, pkgs]) => [dir, [...pkgs].sort()]),
    );
    expect(actual).toEqual(expected);
  });

  it('parses npm directories from the committed .github/dependabot.yml and verifies each enforces ignore-scripts', () => {
    const dirs = [...parseDependabotNpmDirs(DEPENDABOT_YML)].sort();
    expect(dirs).toEqual([
      'client',
      'server',
      'server/runtimes/remote-desktop',
      'server/runtimes/signal-snapshot',
      'server/runtimes/stitch',
      'server/runtimes/telegram',
      'server/runtimes/vivix-live',
      'server/runtimes/whatsapp',
    ]);
    for (const dir of dirs) {
      const npmrc = readFileSync(new URL(`../${dir}/.npmrc`, import.meta.url), 'utf8');
      expect(hasIgnoreScripts(npmrc), `${dir}/.npmrc must set ignore-scripts=true`).toBe(true);
    }
    expect([...parseDependabotNpmDirs('version: 2\nupdates:\n  - package-ecosystem: "npm"\n    directory: "/api/"\n  - package-ecosystem: docker\n    directories:\n      - /docker/*\n')]).toEqual(['api']);
  });

  it('checks ignore-scripts=true in .npmrc with last-write-wins semantics', () => {
    expect(hasIgnoreScripts('# comment\nignore-scripts=true\n')).toBe(true);
    expect(hasIgnoreScripts('ignore-scripts = TRUE\n')).toBe(true);
    expect(hasIgnoreScripts('ignore-scripts=true\nignore-scripts=false\n')).toBe(false);
    expect(hasIgnoreScripts('# ignore-scripts=true\naudit=false\n')).toBe(false);
    expect(hasIgnoreScripts(null)).toBe(false);
  });

  it('classifies semver transitions conservatively', () => {
    expect(classifyVersionBump('8.4.2', '8.4.4')).toEqual({ safe: true, kind: 'patch' });
    expect(classifyVersionBump('8.4.2', '8.5.0')).toEqual({ safe: true, kind: 'minor' });
    expect(classifyVersionBump('^1.2.3', '^1.3.0')).toEqual({ safe: true, kind: 'minor' });
    expect(classifyVersionBump('0.5.1', '0.5.2')).toEqual({ safe: true, kind: 'patch' });

    expect(classifyVersionBump('8.4.2', '9.0.0')).toEqual({ safe: false, kind: 'major' });
    expect(classifyVersionBump('0.5.1', '0.6.0')).toEqual({ safe: false, kind: '0.x-minor' });
    expect(classifyVersionBump('8.4.4', '8.4.2')).toEqual({ safe: false, kind: 'downgrade' });
    expect(classifyVersionBump('8.4.2', '8.4.2')).toEqual({ safe: false, kind: 'unchanged' });
    expect(classifyVersionBump('8.4.2', '^8.4.3')).toEqual({ safe: false, kind: 'range-change' });
    expect(classifyVersionBump('1.2.0-beta.19', '1.2.0-beta.20')).toEqual({ safe: false, kind: 'non-semver' });
  });

  it('parses NUL-delimited git diff --raw -z output including renames', () => {
    const parsed = parseRawDiffEntries(':100644 100644 aaa bbb M\0client/package.json\0:100644 100644 ccc ddd R100\0a.js\0b.js\0');
    expect(parsed).toEqual([
      { oldMode: '100644', newMode: '100644', status: 'M', path: 'client/package.json' },
      { oldMode: '100644', newMode: '100644', status: 'R100', path: 'a.js', extraPath: 'b.js' },
    ]);
    expect(parseRawDiffEntries('malformed\0path\0')).toBeNull();
  });
});

describe('Dependabot safe auto-admission policy', () => {
  it('auto-admits verified same-repo npm patch and minor updates', () => {
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: makeFixture() })).toEqual({
      safe: true,
      summary: 'client: vite 8.4.2->8.4.4',
    });

    const minor = makeFixture({
      dir: 'server',
      baseManifest: { name: 'portos-server', dependencies: { '@babel/parser': '8.1.6' } },
      headManifest: { name: 'portos-server', dependencies: { '@babel/parser': '8.2.0' } },
      baseLock: {
        name: 'portos-server',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-server', dependencies: { '@babel/parser': '8.1.6' } },
          'node_modules/@babel/parser': { version: '8.1.6', resolved: 'https://registry.npmjs.org/@babel/parser/-/parser-8.1.6.tgz', integrity: INTEGRITY },
        },
      },
      headLock: {
        name: 'portos-server',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-server', dependencies: { '@babel/parser': '8.2.0' } },
          'node_modules/@babel/parser': { version: '8.2.0', resolved: 'https://registry.npmjs.org/@babel/parser/-/parser-8.2.0.tgz', integrity: INTEGRITY },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: minor })).toEqual({
      safe: true,
      summary: 'server: @babel/parser 8.1.6->8.2.0',
    });
  });

  it('auto-admits safe lockfile-only same-major transitive security updates', () => {
    const lockOnly = makeFixture({
      dir: 'server/runtimes/whatsapp',
      diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'server/runtimes/whatsapp/package-lock.json' }],
      baseLock: {
        name: 'whatsapp-runtime',
        lockfileVersion: 3,
        packages: {
          '': { name: 'whatsapp-runtime', dependencies: { '@whiskeysockets/baileys': '7.2.0' } },
          'node_modules/lodash': { version: '4.18.0', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.18.0.tgz', integrity: INTEGRITY },
        },
      },
      headLock: {
        name: 'whatsapp-runtime',
        lockfileVersion: 3,
        packages: {
          '': { name: 'whatsapp-runtime', dependencies: { '@whiskeysockets/baileys': '7.2.0' } },
          'node_modules/lodash': { version: '4.18.1', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.18.1.tgz', integrity: INTEGRITY },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: lockOnly })).toEqual({
      safe: true,
      summary: 'server/runtimes/whatsapp: lockfile-only',
    });
  });

  it('holds on fork PRs, non-bot users, non-dependabot refs, and missing merge parents', () => {
    const forkEvent = {
      pull_request: {
        ...heldEvent.pull_request,
        head: { ...heldEvent.pull_request.head, repo: { full_name: 'mallory/PortOS' } },
      },
    };
    expect(evaluateSafeDependabotUpdate({ event: forkEvent, readGit: makeFixture() })).toMatchObject({ safe: false, reason: expect.stringContaining('same repository') });
    expect(evaluateSafeDependabotUpdate({
      event: { pull_request: { ...heldEvent.pull_request, user: { login: 'dependabot[bot]', type: 'User' } } },
      readGit: makeFixture(),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('provenance') });
    expect(evaluateSafeDependabotUpdate({
      event: { pull_request: { ...heldEvent.pull_request, head: { ...heldEvent.pull_request.head, ref: 'feat/not-bot' } } },
      readGit: makeFixture(),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('dependabot/') });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: makeFixture({ hasMergeParents: false }) }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('merge-commit') });
  });

  it('holds on non-npm paths, workflow/docker edits, mode changes, and missing ignore-scripts', () => {
    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({ diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: '.github/workflows/ci.yml' }] }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('non-npm path') });

    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({ diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'docker-compose.yml' }] }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('non-npm path') });

    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({ diffEntries: [{ oldMode: '100644', newMode: '100755', status: 'M', path: 'client/package.json' }] }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('disallowed file operation') });

    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({ npmrc: 'audit=false\n' }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('ignore-scripts=true') });
  });

  it('holds on major bumps, 0.x minors, prereleases, script/override edits, and trusted-rebuild packages', () => {
    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({
        headManifest: { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '9.0.0' } },
      }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('major version change') });

    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({
        baseManifest: { name: 'portos-client', version: '1.0.0', devDependencies: { foo: '0.2.0' } },
        headManifest: { name: 'portos-client', version: '1.0.0', devDependencies: { foo: '0.3.0' } },
      }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('0.x-minor') });

    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({
        headManifest: { name: 'portos-client', version: '1.0.0', scripts: { postinstall: 'evil' }, devDependencies: { vite: '8.4.4' } },
      }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('disallowed field "scripts"') });

    expect(evaluateSafeDependabotUpdate({
      event: heldEvent,
      readGit: makeFixture({
        dir: 'server',
        baseManifest: { name: 'portos-server', dependencies: { sharp: '0.34.1' } },
        headManifest: { name: 'portos-server', dependencies: { sharp: '0.34.2' } },
      }),
    })).toMatchObject({ safe: false, reason: expect.stringContaining('trusted-rebuild package sharp') });
  });

  it('holds on supply-chain red flags in package-lock.json', () => {
    const withNewInstallScript = makeFixture({
      headLock: {
        name: 'portos-client',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.4' } },
          'node_modules/vite': {
            version: '8.4.4',
            resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.4.tgz',
            integrity: INTEGRITY,
            hasInstallScript: true,
          },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: withNewInstallScript }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('introduces install script') });

    const withExternalUrl = makeFixture({
      headLock: {
        name: 'portos-client',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.4' } },
          'node_modules/vite': {
            version: '8.4.4',
            resolved: 'https://evil.example/vite-8.4.4.tgz',
            integrity: INTEGRITY,
          },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: withExternalUrl }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('outside https://registry.npmjs.org/') });

    const withMissingIntegrity = makeFixture({
      headLock: {
        name: 'portos-client',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.4' } },
          'node_modules/vite': { version: '8.4.4', resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.4.tgz' },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: withMissingIntegrity }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('integrity hash') });

    const withRootMismatch = makeFixture({
      headLock: {
        name: 'portos-client',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-client', version: '1.0.0', devDependencies: { vite: '8.4.2' } },
          'node_modules/vite': { version: '8.4.4', resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.4.tgz', integrity: INTEGRITY },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: withRootMismatch }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('disagrees with package.json') });
  });

  it('holds lockfile-only bumps to all 6 verified transitive dependencies of node-pty and sharp in server/package-lock.json', () => {
    const serverLock = JSON.parse(readFileSync(new URL('../server/package-lock.json', import.meta.url), 'utf8'));
    const bumpPatch = (version) => {
      const [major, minor, patch] = version.split('.').map(Number);
      return `${major}.${minor}.${patch + 1}`;
    };
    const cases = [
      { pkg: 'node-addon-api', root: 'node-pty' },
      { pkg: 'detect-libc', root: 'sharp' },
      { pkg: 'semver', root: 'sharp' },
      { pkg: '@img/colour', root: 'sharp' },
      { pkg: '@img/sharp-libvips-linux-x64', root: 'sharp' },
      { pkg: 'tslib', root: 'sharp' },
    ];
    for (const { pkg, root } of cases) {
      const pkgPath = `node_modules/${pkg}`;
      expect(serverLock.packages[pkgPath], `${pkgPath} must exist in server/package-lock.json`).toBeDefined();
      const headLock = structuredClone(serverLock);
      const nextVersion = bumpPatch(headLock.packages[pkgPath].version);
      headLock.packages[pkgPath].version = nextVersion;
      const readGit = makeFixture({
        dir: 'server',
        diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'server/package-lock.json' }],
        baseLock: serverLock,
        headLock,
      });
      const verdict = evaluateSafeDependabotUpdate({ event: heldEvent, readGit });
      expect(verdict.safe, `${pkg} under ${root} must be held`).toBe(false);
      expect(verdict.reason).toContain(pkg);
      expect(verdict.reason).toContain(root);
    }

    // Unrelated server lockfile-only patch update outside node-pty and sharp closures stays auto-admitted.
    const unrelatedPath = 'node_modules/normalize-path';
    expect(serverLock.packages[unrelatedPath]).toBeDefined();
    const unrelatedHeadLock = structuredClone(serverLock);
    unrelatedHeadLock.packages[unrelatedPath].version = bumpPatch(unrelatedHeadLock.packages[unrelatedPath].version);
    const unrelatedReadGit = makeFixture({
      dir: 'server',
      diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'server/package-lock.json' }],
      baseLock: serverLock,
      headLock: unrelatedHeadLock,
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: unrelatedReadGit })).toEqual({
      safe: true,
      summary: 'server: lockfile-only',
    });
  });

  it('holds direct, nested, optional, peer, bundled, multi-hop, added, and removed transitive dependencies of trusted-rebuild packages', () => {
    const pkgEntry = (name, version, extra = {}) => ({
      version,
      resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
      integrity: INTEGRITY,
      ...extra,
    });
    const baseServerLock = {
      name: 'portos-server',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'portos-server',
          dependencies: { 'node-pty': '1.2.0', sharp: '0.35.6', lodash: '4.17.21' },
        },
        'node_modules/node-pty': pkgEntry('node-pty', '1.2.0', {
          dependencies: { 'node-addon-api': '^7.1.0' },
          bundledDependencies: ['pty-helper'],
        }),
        'node_modules/node-addon-api': pkgEntry('node-addon-api', '7.1.1'),
        'node_modules/node-pty/node_modules/pty-helper': pkgEntry('pty-helper', '1.0.0'),
        'node_modules/sharp': pkgEntry('sharp', '0.35.6', {
          dependencies: { semver: '^7.8.0' },
          optionalDependencies: { '@img/sharp-wasm32': '0.35.6' },
          peerDependencies: { 'sharp-peer': '^1.0.0' },
        }),
        'node_modules/sharp/node_modules/semver': pkgEntry('semver', '7.8.1'),
        'node_modules/semver': pkgEntry('semver', '7.6.0'),
        'node_modules/@img/sharp-wasm32': pkgEntry('@img/sharp-wasm32', '0.35.6', {
          dependencies: { '@emnapi/runtime': '^1.4.0' },
        }),
        'node_modules/@emnapi/runtime': pkgEntry('@emnapi/runtime', '1.4.0', {
          dependencies: { tslib: '^2.4.0' },
        }),
        'node_modules/tslib': pkgEntry('tslib', '2.8.1'),
        'node_modules/sharp-peer': pkgEntry('sharp-peer', '1.0.0'),
        'node_modules/lodash': pkgEntry('lodash', '4.17.21'),
      },
    };
    const serverLockOnly = (headLock, baseLock = baseServerLock) => makeFixture({
      dir: 'server',
      diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'server/package-lock.json' }],
      baseLock,
      headLock,
    });

    // Nested dependency bump under sharp
    const nestedBump = structuredClone(baseServerLock);
    nestedBump.packages['node_modules/sharp/node_modules/semver'] = pkgEntry('semver', '7.8.2');
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: serverLockOnly(nestedBump) }))
      .toMatchObject({ safe: false, reason: 'touches transitive dependency semver of trusted-rebuild package sharp' });

    // Hoisted semver is shadowed by sharp's nested semver, so updating hoisted semver is outside sharp's closure
    const shadowedHoistedBump = structuredClone(baseServerLock);
    shadowedHoistedBump.packages['node_modules/semver'] = pkgEntry('semver', '7.6.1');
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: serverLockOnly(shadowedHoistedBump) })).toEqual({
      safe: true,
      summary: 'server: lockfile-only',
    });

    // Multi-hop optional -> dependency -> dependency bump (sharp -> @img/sharp-wasm32 -> @emnapi/runtime -> tslib)
    const multiHopBump = structuredClone(baseServerLock);
    multiHopBump.packages['node_modules/tslib'] = pkgEntry('tslib', '2.8.2');
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: serverLockOnly(multiHopBump) }))
      .toMatchObject({ safe: false, reason: 'touches transitive dependency tslib of trusted-rebuild package sharp' });

    // Peer dependency bump
    const peerBump = structuredClone(baseServerLock);
    peerBump.packages['node_modules/sharp-peer'] = pkgEntry('sharp-peer', '1.0.1');
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: serverLockOnly(peerBump) }))
      .toMatchObject({ safe: false, reason: 'touches transitive dependency sharp-peer of trusted-rebuild package sharp' });

    // Bundled dependency bump under node-pty
    const bundledBump = structuredClone(baseServerLock);
    bundledBump.packages['node_modules/node-pty/node_modules/pty-helper'] = pkgEntry('pty-helper', '1.0.1');
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: serverLockOnly(bundledBump) }))
      .toMatchObject({ safe: false, reason: 'touches transitive dependency pty-helper of trusted-rebuild package node-pty' });

    // Added nested transitive dependency in head closure
    const addedNested = structuredClone(baseServerLock);
    addedNested.packages['node_modules/node-addon-api'] = pkgEntry('node-addon-api', '7.1.2', {
      dependencies: { 'new-helper': '^1.0.0' },
    });
    addedNested.packages['node_modules/node-addon-api/node_modules/new-helper'] = pkgEntry('new-helper', '1.0.0');
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: serverLockOnly(addedNested) }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('node-pty') });

    // Removed nested transitive dependency from base closure
    const removedNested = structuredClone(baseServerLock);
    delete removedNested.packages['node_modules/sharp/node_modules/semver'];
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: serverLockOnly(removedNested) }))
      .toMatchObject({ safe: false, reason: 'removes transitive dependency semver of trusted-rebuild package sharp' });

    // Unrelated server manifest + lockfile patch update stays auto-admitted
    const unrelatedManifestUpdate = makeFixture({
      dir: 'server',
      baseManifest: { name: 'portos-server', dependencies: { 'node-pty': '1.2.0', sharp: '0.35.6', lodash: '4.17.21' } },
      headManifest: { name: 'portos-server', dependencies: { 'node-pty': '1.2.0', sharp: '0.35.6', lodash: '4.17.22' } },
      baseLock: baseServerLock,
      headLock: {
        ...structuredClone(baseServerLock),
        packages: {
          ...structuredClone(baseServerLock.packages),
          '': { name: 'portos-server', dependencies: { 'node-pty': '1.2.0', sharp: '0.35.6', lodash: '4.17.22' } },
          'node_modules/lodash': pkgEntry('lodash', '4.17.22'),
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: unrelatedManifestUpdate })).toEqual({
      safe: true,
      summary: 'server: lodash 4.17.21->4.17.22',
    });
  });

  it('fails closed on incomplete lockfileVersion 2 packages graphs and malformed trusted-rebuild dependency metadata', () => {
    const pkgEntry = (name, version, extra = {}) => ({
      version,
      resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      integrity: INTEGRITY,
      ...extra,
    });

    // lockfileVersion 2 missing package from packages graph
    const incompleteV2MissingPkg = makeFixture({
      dir: 'server',
      diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'server/package-lock.json' }],
      baseLock: {
        name: 'portos-server',
        lockfileVersion: 2,
        packages: {
          '': { name: 'portos-server', dependencies: { sharp: '0.35.6', lodash: '4.17.21' } },
          'node_modules/lodash': pkgEntry('lodash', '4.17.21'),
        },
        dependencies: {
          sharp: { version: '0.35.6', requires: { 'detect-libc': '^2.1.2' } },
          'detect-libc': { version: '2.1.2' },
          lodash: { version: '4.17.21' },
        },
      },
      headLock: {
        name: 'portos-server',
        lockfileVersion: 2,
        packages: {
          '': { name: 'portos-server', dependencies: { sharp: '0.35.6', lodash: '4.17.21' } },
          'node_modules/lodash': pkgEntry('lodash', '4.17.22'),
        },
        dependencies: {
          sharp: { version: '0.35.6', requires: { 'detect-libc': '^2.1.2' } },
          'detect-libc': { version: '2.1.2' },
          lodash: { version: '4.17.22' },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: incompleteV2MissingPkg }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('incomplete packages graph for lockfileVersion 2') });

    // lockfileVersion 2 where packages entry omits dependency edges declared in dependencies[].requires
    const incompleteV2StubEntry = makeFixture({
      dir: 'server',
      diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'server/package-lock.json' }],
      baseLock: {
        name: 'portos-server',
        lockfileVersion: 2,
        packages: {
          '': { name: 'portos-server', dependencies: { sharp: '0.35.6', lodash: '4.17.21' } },
          'node_modules/sharp': pkgEntry('sharp', '0.35.6'),
          'node_modules/detect-libc': pkgEntry('detect-libc', '2.1.2'),
          'node_modules/lodash': pkgEntry('lodash', '4.17.21'),
        },
        dependencies: {
          sharp: { version: '0.35.6', requires: { 'detect-libc': '^2.1.2' } },
          'detect-libc': { version: '2.1.2' },
          lodash: { version: '4.17.21' },
        },
      },
      headLock: {
        name: 'portos-server',
        lockfileVersion: 2,
        packages: {
          '': { name: 'portos-server', dependencies: { sharp: '0.35.6', lodash: '4.17.21' } },
          'node_modules/sharp': pkgEntry('sharp', '0.35.6'),
          'node_modules/detect-libc': pkgEntry('detect-libc', '2.1.2'),
          'node_modules/lodash': pkgEntry('lodash', '4.17.22'),
        },
        dependencies: {
          sharp: { version: '0.35.6', requires: { 'detect-libc': '^2.1.2' } },
          'detect-libc': { version: '2.1.2' },
          lodash: { version: '4.17.22' },
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: incompleteV2StubEntry }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('incomplete packages graph for lockfileVersion 2') });

    // Malformed dependencies metadata on a trusted-rebuild package
    const malformedMetadata = makeFixture({
      dir: 'server',
      diffEntries: [{ oldMode: '100644', newMode: '100644', status: 'M', path: 'server/package-lock.json' }],
      baseLock: {
        name: 'portos-server',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-server', dependencies: { sharp: '0.35.6', lodash: '4.17.21' } },
          'node_modules/sharp': pkgEntry('sharp', '0.35.6', { dependencies: ['detect-libc'] }),
          'node_modules/lodash': pkgEntry('lodash', '4.17.21'),
        },
      },
      headLock: {
        name: 'portos-server',
        lockfileVersion: 3,
        packages: {
          '': { name: 'portos-server', dependencies: { sharp: '0.35.6', lodash: '4.17.21' } },
          'node_modules/sharp': pkgEntry('sharp', '0.35.6', { dependencies: ['detect-libc'] }),
          'node_modules/lodash': pkgEntry('lodash', '4.17.22'),
        },
      },
    });
    expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: malformedMetadata }))
      .toMatchObject({ safe: false, reason: expect.stringContaining('malformed dependencies metadata') });
  });
});

const ADMISSION_SCRIPT = join(import.meta.dirname, 'ci-dependabot-admission.js');

describe('Dependabot maintainer release and auto-admission integration', () => {
  const rejectAuto = () => ({ safe: false, reason: 'major version change for vite (8.4.2 -> 9.0.0)' });

  it('holds qualifying safe Dependabot diffs by default (hold-all) and admits on maintainer rerun', () => {
    const spyEvaluator = vi.fn(() => ({ safe: true, summary: 'client: vite 8.4.2->8.4.4' }));
    expect(() => requireDependabotAdmission({
      ...held,
      event: heldEvent,
      evaluateAutoAdmission: spyEvaluator,
    })).toThrow('Dependabot CI is held for maintainer review (auto-admission disabled for this workflow)');
    expect(() => requireDependabotAdmission({
      ...held,
      event: heldEvent,
      allowAutoAdmit: false,
      evaluateAutoAdmission: spyEvaluator,
    })).toThrow('Dependabot CI is held for maintainer review (auto-admission disabled for this workflow)');
    expect(spyEvaluator).not.toHaveBeenCalled();

    expect(requireDependabotAdmission({
      ...held,
      event: heldEvent,
      attempt: '2',
      triggeringActor: 'maintainer',
      evaluateAutoAdmission: spyEvaluator,
    })).toEqual({ admitted: true, mode: 'maintainer-rerun' });
    expect(spyEvaluator).not.toHaveBeenCalled();
  });

  it('holds non-qualifying opened, synchronized and rebased updates even when a writer pushed the change', () => {
    for (const action of ['opened', 'synchronize', 'reopened']) {
      expect(() => requireDependabotAdmission({
        ...held,
        triggeringActor: 'maintainer',
        event: { ...held.event, action },
        allowAutoAdmit: true,
        evaluateAutoAdmission: rejectAuto,
      })).toThrow('Dependabot CI is held for maintainer review');
    }
  });

  it('auto-admits attempt 1 when allowAutoAdmit is true and the safety evaluator approves the PR', () => {
    expect(requireDependabotAdmission({
      ...held,
      event: heldEvent,
      allowAutoAdmit: true,
      evaluateAutoAdmission: () => ({ safe: true, summary: 'client: vite 8.4.2->8.4.4' }),
    })).toEqual({ admitted: true, mode: 'auto', summary: 'client: vite 8.4.2->8.4.4' });
  });

  it('parses CLI flags strictly and fails closed on unknown flags or positional arguments', () => {
    expect(parseAdmissionArgs([])).toEqual({ allowAutoAdmit: false });
    expect(parseAdmissionArgs(['--allow-auto-admit'])).toEqual({ allowAutoAdmit: true });
    for (const badArgs of [['--unknown'], ['--allow-auto-admit=true'], ['positional'], ['--allow-auto-admit', '--typo']]) {
      expect(() => parseAdmissionArgs(badArgs)).toThrow('Unknown argument for ci-dependabot-admission');
    }
    for (const badArgs of [['--unknown'], ['positional']]) {
      const res = spawnSync(process.execPath, [ADMISSION_SCRIPT, ...badArgs], { encoding: 'utf8' });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain('Unknown argument for ci-dependabot-admission');
    }
  });

  it('admits writer-triggered reruns of a held run, but never automatic bot recovery', () => {
    expect(requireDependabotAdmission({
      ...held,
      attempt: '2',
      triggeringActor: 'maintainer',
      evaluateAutoAdmission: rejectAuto,
    })).toEqual({ admitted: true, mode: 'maintainer-rerun' });
    for (const triggeringActor of ['github-actions[bot]', 'dependabot[bot]', 'some-app[bot]', '', undefined]) {
      expect(() => requireDependabotAdmission({
        ...held,
        attempt: '2',
        triggeringActor,
        evaluateAutoAdmission: rejectAuto,
      })).toThrow('held');
    }
    // A new head creates a new run (attempt 1), not another attempt of an approved run.
    expect(() => requireDependabotAdmission({
      ...held,
      attempt: '1',
      triggeringActor: 'maintainer',
      evaluateAutoAdmission: rejectAuto,
    })).toThrow('held');
  });

  it('preserves ordinary PRs and explicit dispatch, schedule and release behavior', () => {
    expect(() => requireDependabotAdmission({ ...held, event: { pull_request: { user: { login: 'contributor' } } } })).not.toThrow();
    for (const eventName of ['workflow_dispatch', 'schedule', 'push']) {
      expect(() => requireDependabotAdmission({ eventName })).not.toThrow();
    }
    expect(() => requireDependabotAdmission({ ...held, event: {} })).toThrow('Missing pull request author');
  });

  it('evaluates a real git merge-commit diff end to end', () => {
    const repo = mkdtempSync(join(tmpdir(), 'portos-dependabot-admission-'));
    const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    try {
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test User']);
      mkdirSync(join(repo, '.github'), { recursive: true });
      mkdirSync(join(repo, 'client'), { recursive: true });
      writeFileSync(join(repo, '.github/dependabot.yml'), 'version: 2\nupdates:\n  - package-ecosystem: npm\n    directories:\n      - /client\n');
      writeFileSync(join(repo, 'client/.npmrc'), 'ignore-scripts=true\n');
      writeFileSync(join(repo, 'client/package.json'), JSON.stringify({ name: 'c', devDependencies: { vite: '8.4.2' } }, null, 2));
      writeFileSync(join(repo, 'client/package-lock.json'), JSON.stringify({
        name: 'c',
        lockfileVersion: 3,
        packages: {
          '': { name: 'c', devDependencies: { vite: '8.4.2' } },
          'node_modules/vite': { version: '8.4.2', resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.2.tgz', integrity: INTEGRITY },
        },
      }, null, 2));
      git(['add', '.']);
      git(['commit', '-m', 'base']);

      git(['checkout', '-q', '-b', 'dependabot/npm_and_yarn/client/vite-8.4.4']);
      writeFileSync(join(repo, 'client/package.json'), JSON.stringify({ name: 'c', devDependencies: { vite: '8.4.4' } }, null, 2));
      writeFileSync(join(repo, 'client/package-lock.json'), JSON.stringify({
        name: 'c',
        lockfileVersion: 3,
        packages: {
          '': { name: 'c', devDependencies: { vite: '8.4.4' } },
          'node_modules/vite': { version: '8.4.4', resolved: 'https://registry.npmjs.org/vite/-/vite-8.4.4.tgz', integrity: INTEGRITY },
        },
      }, null, 2));
      git(['add', '.']);
      git(['commit', '-m', 'bump vite']);

      // Simulate GitHub Actions refs/pull/<n>/merge commit (HEAD^1 = main, HEAD^2 = PR head).
      git(['checkout', '-q', 'main']);
      git(['merge', '-q', '--no-ff', 'dependabot/npm_and_yarn/client/vite-8.4.4', '-m', 'merge pr']);

      const readGitFromRepo = {
        hasMergeParents: () => true,
        diffRaw: () => git(['diff', '--raw', '-z', 'HEAD^1', 'HEAD']),
        show: (refSpec) => git(['show', refSpec]),
      };
      expect(evaluateSafeDependabotUpdate({ event: heldEvent, readGit: readGitFromRepo })).toEqual({
        safe: true,
        summary: 'client: vite 8.4.2->8.4.4',
      });

      const eventPath = join(repo, 'event.json');
      writeFileSync(eventPath, JSON.stringify(heldEvent));
      const baseEnv = {
        ...process.env,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_TRIGGERING_ACTOR: 'dependabot[bot]',
      };
      // Default CLI invocation holds even a qualifying safe npm Dependabot PR on attempt 1.
      const heldCli = spawnSync(process.execPath, [ADMISSION_SCRIPT], { cwd: repo, env: baseEnv, encoding: 'utf8' });
      expect(heldCli.status).toBe(1);
      expect(heldCli.stderr).toContain('auto-admission disabled for this workflow');

      // Explicit --allow-auto-admit opt-in auto-admits the qualifying safe npm Dependabot PR on attempt 1.
      const autoCli = spawnSync(process.execPath, [ADMISSION_SCRIPT, '--allow-auto-admit'], { cwd: repo, env: baseEnv, encoding: 'utf8' });
      expect(autoCli.status).toBe(0);
      expect(autoCli.stdout).toContain('Dependabot CI auto-admitted (client: vite 8.4.2->8.4.4).');

      // Maintainer rerun (attempt 2, human actor) releases a hold-all workflow without --allow-auto-admit.
      const rerunCli = spawnSync(process.execPath, [ADMISSION_SCRIPT], {
        cwd: repo,
        env: { ...baseEnv, GITHUB_RUN_ATTEMPT: '2', GITHUB_TRIGGERING_ACTOR: 'maintainer' },
        encoding: 'utf8',
      });
      expect(rerunCli.status).toBe(0);
      expect(rerunCli.stdout).toContain('Dependabot CI admitted by maintainer rerun.');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('runs admission before planning/installing and keeps the required gate red on refusal', () => {
    const ci = workflowJobs(workflow('ci'));
    expect(ci.impact).toContain('run: node scripts/ci-dependabot-admission.js --allow-auto-admit');
    expect(ci.impact.indexOf('node scripts/ci-dependabot-admission.js --allow-auto-admit'))
      .toBeLessThan(ci.impact.indexOf('node scripts/ci-base-sha.js'));

    const runtimeSecurityWorkflow = workflow('runtime-image-security');
    const runtimeSecurity = workflowJobs(runtimeSecurityWorkflow);
    expect(runtimeSecurity.plan).toMatch(/^\s+run:\s+node scripts\/ci-dependabot-admission\.js$/m);
    expect(runtimeSecurityWorkflow).not.toContain('--allow-auto-admit');
    // Admission, base resolution, the scans and planning, and the entry-point check stay failure-intolerant. Only two
    // optional steps may continue on error: the cached-repository seed before the checkout (#25504; its fallback is an
    // ordinary checkout) and the browser shard pre-filter (#24522; its fallback is the planner's output).
    const seedStart = ci.impact.indexOf('- name: Seed the checkout from the cached repository');
    const checkoutStart = ci.impact.indexOf('- uses: actions/checkout@');
    const prefilterStart = ci.impact.indexOf('- name: Decide the browser shard pre-filter');
    const prefilterEnd = ci.impact.indexOf('- name: Check server entry-point syntax');
    expect(seedStart).toBeGreaterThan(-1);
    expect(seedStart).toBeLessThan(checkoutStart);
    // The seed is one step, directly before the checkout, so the exemption covers nothing else.
    expect(ci.impact.slice(seedStart, checkoutStart)).not.toMatch(/^ {6}- /m);
    expect(checkoutStart).toBeLessThan(ci.impact.indexOf('node scripts/ci-dependabot-admission.js'));
    expect(ci.impact.indexOf('- name: Select affected test surfaces')).toBeLessThan(prefilterStart);
    expect(prefilterStart).toBeLessThan(prefilterEnd);
    expect(ci.impact.slice(0, seedStart)).not.toContain('continue-on-error: true');
    expect(ci.impact.slice(checkoutStart, prefilterStart)).not.toContain('continue-on-error: true');
    expect(ci.impact.slice(prefilterEnd)).not.toContain('continue-on-error: true');
    for (const name of ['server', 'client', 'lint', 'database', 'browser', 'windows-server', 'node-minimum', 'linux-containment', 'docker-containment-live', 'macos-native', 'supercollider-live']) {
      expect(ci[name]).toContain('needs: impact');
    }
    // Still runs after a failed or skipped input, but not once the run is cancelled.
    expect(ci.gate).toContain('if: ${{ !cancelled() }}');
    expect(ci.gate).toContain('CI_GATE_RESULT_IMPACT: ${{ needs.impact.result }}');
    expect(summarizeGateResults([{ job: 'impact', result: 'failure' }, { job: 'client', result: 'skipped' }]).verdict).toBe('failure');
    // The live jobs install and execute dependencies only after their
    // admission-bearing prerequisite succeeds (the default Actions status check).
    for (const job of ['supercollider-live', 'docker-containment-live']) {
      expect(ci[job]).toContain('\n    if: fromJSON(needs.impact.outputs.plan).native\n');
      expect(ci[job]).not.toContain('node scripts/ci-dependabot-admission.js');
    }
    expect(workflow('ci')).not.toContain('pull_request_target:');
    expect(workflow('ci')).not.toMatch(/(?:contents|actions): write/);
    expect(ci.gate).toContain('supercollider-live]');
    expect(ci.gate).toContain('CI_GATE_RESULT_SUPERCOLLIDER_LIVE: ${{ needs.supercollider-live.result }}');
  });
});
