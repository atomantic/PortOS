import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PINNED_DB_IMAGE } from './lib/dbImage.js';
import { workflowJobs } from './lib/workflowJobs.js';
import {
  SCAN_MATRIX,
  UMBREL_RECIPE_INPUTS,
  UNAVAILABLE_TARGETS,
  deriveTargets,
  extractExternalDockerfileBases,
  loadTargets,
  markActionable,
  planMatrix,
  runCli,
  validateSbom,
  validateScan,
  verifyRun,
} from './runtime-image-security.js';
import { moduleSpecifiers } from './lib/moduleGraph.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal(),
  execFileSync: vi.fn(),
}));

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const workflow = read('.github/workflows/runtime-image-security.yml');
const targets = loadTargets();

const sbomFor = (types, extra = {}) => ({
  descriptor: { name: 'syft', version: '1.55.0' },
  source: { type: 'image', metadata: { imageID: 'sha256:example' } },
  distro: { id: 'debian', versionID: '13' },
  artifacts: types.map((type, i) => ({ name: `pkg${i}`, version: '1.0', type })),
  ...extra,
});
const matchFor = (id, severity, name = 'libexample', version = '1.0', fix = { state: 'fixed', versions: ['1.1'] }, type = 'deb') => ({
  vulnerability: { id, severity, fix },
  artifact: { name, version, type },
});
const scanFor = (matches) => ({
  descriptor: { name: 'grype', version: '0.121.0', db: { status: { valid: true, schemaVersion: 'v6.1.10', built: '2026-11-11T00:00:00Z' }, providers: {} } },
  source: { type: 'image', target: { imageID: 'sha256:example' } },
  matches,
});

describe('target derivation from the recipes', () => {
  it('reads the pinned digests the product recipes already guard, not a second copy', () => {
    expect(targets.pgvector.imageRef).toBe(PINNED_DB_IMAGE);
    expect(targets.supercollider.baseImage).toMatch(/^debian:trixie-slim@sha256:[0-9a-f]{64}$/);
    expect(targets.supercollider.recipeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(targets.supercollider.architectures).toEqual(['amd64', 'arm64']);
    expect(targets.umbrel.baseImage).toMatch(/^node:26-trixie-slim@sha256:[0-9a-f]{64}$/);
    expect(targets.umbrel.debianSnapshot).toMatch(/^\d{8}T\d{6}Z$/);
    expect(targets.umbrel.recipeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(UMBREL_RECIPE_INPUTS).toEqual(expect.arrayContaining([
      'docker/umbrel/debian-inrelease.sha256',
      'docker/umbrel/verify-snapshot.sh',
    ]));
    expect(targets.umbrel).toMatchObject({
      id: 'umbrel',
      kind: 'image',
      architectures: ['amd64'],
      recipe: 'docker/umbrel/Dockerfile',
      imageRef: 'portos-umbrel-pilot:local',
      expectedPackageTypes: ['deb', 'npm'],
    });
    expect(targets['eidoverse-rapier'].recipeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(targets['eidoverse-rapier']).toMatchObject({ package: '@dimforge/rapier3d-compat', packageVersion: '0.14.0', declaredParent: 'eidoverse:render' });
  });

  const baseSources = () => ({
    compose: read('docker-compose.yml'),
    supercolliderDockerfile: read('docker/supercollider/Dockerfile'),
    eidoverseDockerfile: read('docker/eidoverse-video/Dockerfile'),
    umbrelDockerfile: read('docker/umbrel/Dockerfile'),
    supercolliderRecipeFiles: [],
    umbrelRecipeFiles: UMBREL_RECIPE_INPUTS.map((name) => ({ name, content: read(name) })),
  });

  it('refuses a recipe that loses its digest pin or diverges across stages instead of scanning a moving tag', () => {
    const sources = baseSources();
    expect(() => deriveTargets({ ...sources, compose: sources.compose.replace(/@sha256:[0-9a-f]{64}/, '') })).toThrow('not pinned by sha256 digest');
    expect(() => deriveTargets({ ...sources, supercolliderDockerfile: sources.supercolliderDockerfile.replace(/@sha256:[0-9a-f]{64}/, '') })).toThrow('not pinned by sha256 digest');
    const argInterpolatedSuperCollider = sources.supercolliderDockerfile.replace(
      /^FROM\s+(\S+)\s+AS\s+base$/m,
      'ARG DEBIAN_IMAGE=$1\nFROM ${DEBIAN_IMAGE} AS base',
    );
    expect(() => deriveTargets({ ...sources, supercolliderDockerfile: argInterpolatedSuperCollider })).toThrow('not pinned by sha256 digest');
    expect(() => deriveTargets({ ...sources, umbrelDockerfile: sources.umbrelDockerfile.replace(/@sha256:[0-9a-f]{64}/, '') })).toThrow('not pinned by sha256 digest');
    const secondStageUnpinned = sources.umbrelDockerfile.replace(/\nFROM ([^\s@]+)@sha256:[0-9a-f]{64}\n/, '\nFROM $1\n');
    expect(() => deriveTargets({ ...sources, umbrelDockerfile: secondStageUnpinned })).toThrow('not pinned by sha256 digest');
    const divergedDigest = `sha256:${'0'.repeat(64)}`;
    const divergedUmbrel = sources.umbrelDockerfile.replace(/\nFROM ([^\s@]+)@sha256:[0-9a-f]{64}\n/, `\nFROM $1@${divergedDigest}\n`);
    expect(() => deriveTargets({ ...sources, umbrelDockerfile: divergedUmbrel })).toThrow('different base image digests');
    const unpinnedSnapshotUmbrel = sources.umbrelDockerfile.replace(/^ARG DEBIAN_SNAPSHOT=\S+\s*$/m, '');
    expect(() => deriveTargets({ ...sources, umbrelDockerfile: unpinnedSnapshotUmbrel })).toThrow('could not find ARG DEBIAN_SNAPSHOT');
  });

  it('changes the Umbrel recipeHash when any lockfile, manifest, npmrc, trusted-rebuild, or entrypoint input changes and fails closed if any input is missing', () => {
    const sources = baseSources();
    const baselineHash = deriveTargets(sources).umbrel.recipeHash;

    for (const inputPath of UMBREL_RECIPE_INPUTS) {
      if (inputPath === 'docker/umbrel/Dockerfile') continue;
      const mutatedFiles = sources.umbrelRecipeFiles.map((file) => (
        file.name === inputPath ? { ...file, content: `${file.content}\n` } : file
      ));
      const mutatedHash = deriveTargets({ ...sources, umbrelRecipeFiles: mutatedFiles }).umbrel.recipeHash;
      expect(mutatedHash, `editing ${inputPath} must change umbrel.recipeHash`).not.toBe(baselineHash);
    }

    // Explicit lockfile-only edit check with Dockerfile untouched.
    const lockfileOnly = sources.umbrelRecipeFiles.map((file) => (
      file.name === 'server/package-lock.json' ? { ...file, content: file.content.replace('"lockfileVersion": 3', '"lockfileVersion": 3 /* bump */') } : file
    ));
    expect(deriveTargets({ ...sources, umbrelRecipeFiles: lockfileOnly }).umbrel.recipeHash).not.toBe(baselineHash);

    // Missing required input must fail closed instead of silently producing a partial hash.
    const missingLockfile = sources.umbrelRecipeFiles.filter((file) => file.name !== 'server/package-lock.json');
    expect(() => deriveTargets({ ...sources, umbrelRecipeFiles: missingLockfile })).toThrow('missing recipe input(s): server/package-lock.json');
  });
});

describe('fail-closed evidence validation', () => {
  it('rejects an empty, foreign or ecosystem-incomplete SBOM', () => {
    expect(() => validateSbom({}, targets.pgvector)).toThrow('not a syft JSON document');
    expect(() => validateSbom(sbomFor([]), targets.pgvector)).toThrow('zero packages');
    expect(() => validateSbom(sbomFor(['npm']), targets.pgvector)).toThrow('no deb packages');
    expect(() => validateSbom(sbomFor(['deb'], { distro: undefined }), targets.pgvector)).toThrow('no OS distro');
    expect(validateSbom(sbomFor(['deb', 'npm']), targets.pgvector)).toMatchObject({ packageCount: 2, packageTypes: ['deb', 'npm'] });
    expect(() => validateSbom(sbomFor(['deb']), targets.umbrel)).toThrow('no npm packages');
    expect(() => validateSbom(sbomFor(['npm']), targets.umbrel)).toThrow('no deb packages');
    expect(() => validateSbom(sbomFor(['deb', 'npm'], { distro: undefined }), targets.umbrel)).toThrow('no OS distro');
    expect(validateSbom(sbomFor(['deb', 'npm']), targets.umbrel)).toMatchObject({ packageCount: 2, packageTypes: ['deb', 'npm'] });
    expect(validateSbom({ ...sbomFor(['npm']), distro: undefined }, targets['eidoverse-rapier']).packageCount).toBe(1);
  });

  it('never reads a missing or truncated scan as zero findings, but accepts a real zero-match result', () => {
    expect(() => validateScan(null)).toThrow('not a grype JSON document');
    expect(() => validateScan({ descriptor: { name: 'grype' } })).toThrow('not a grype JSON document');
    expect(() => validateScan(scanFor([{ vulnerability: {}, artifact: {} }]))).toThrow('without a vulnerability id');
    expect(validateScan(scanFor([])).findings).toEqual([]);
  });

  it('de-duplicates, buckets unknown severities and orders findings by severity', () => {
    const { counts, findings } = validateScan(scanFor([
      matchFor('CVE-2026-0002', 'Low'), matchFor('CVE-2026-0001', 'Critical'), matchFor('CVE-2026-0001', 'Critical'), matchFor('CVE-2026-0003', 'Weird'),
    ]));
    expect(counts).toMatchObject({ Critical: 1, Low: 1, Unknown: 1 });
    expect(findings.map((f) => f.id)).toEqual(['CVE-2026-0001', 'CVE-2026-0002', 'CVE-2026-0003']);
  });

  it('names a newest-digest reference for pgvector, supercollider, and umbrel, and omits it on npm-pin targets', () => {
    expect(targets.pgvector.latestImageRef).toBe('pgvector/pgvector:pg17');
    expect(targets.supercollider.latestImageRef).toBe('debian:trixie-slim');
    expect(targets.umbrel.latestImageRef).toBe('node:26-trixie-slim');
    expect(targets['eidoverse-rapier'].latestImageRef).toBeUndefined();
  });
});

describe('markActionable', () => {
  const findings = (...matches) => validateScan(scanFor(matches)).findings;
  const unfixed = { state: 'wont-fix', versions: [] };

  it('flags only High/Critical findings with a fix that the newest digest no longer carries', () => {
    const scanned = findings(
      matchFor('CVE-1', 'Critical', 'libfoo'),
      matchFor('CVE-2', 'High', 'libfoo'),
      matchFor('CVE-3', 'Medium', 'libfoo'),
      matchFor('CVE-4', 'High', 'libfoo', '1.0', unfixed),
      matchFor('CVE-5', 'High', 'libfoo'),
    );
    const latest = findings(matchFor('CVE-5', 'High', 'libfoo'), matchFor('CVE-4', 'High', 'libfoo', '1.0', unfixed));
    const marked = markActionable(scanned, latest);
    expect(marked.filter((f) => f.actionable).map((f) => f.id)).toEqual(['CVE-1', 'CVE-2']);
  });

  it('never flags anything without a newest-digest scan, because a fix alone does not prove the newest image has it', () => {
    expect(markActionable(findings(matchFor('CVE-1', 'Critical')), null).some((f) => f.actionable)).toBe(false);
  });

  it('matches the newest digest by advisory and package, so another package carrying the advisory stays actionable', () => {
    const marked = markActionable(findings(matchFor('CVE-1', 'High', 'libfoo')), findings(matchFor('CVE-1', 'High', 'libbar')));
    expect(marked[0].actionable).toBe(true);
  });

  it('only flags built-image findings proven fixed in a newer base digest, keeping layered DEBIAN_SNAPSHOT and npm packages report-only', () => {
    const scanned = findings(
      matchFor('CVE-BASE-FIXED', 'Critical', 'libssl3t64', '3.5.7', { state: 'fixed', versions: ['3.5.8'] }, 'deb'),
      matchFor('CVE-BASE-STILL', 'High', 'libc6', '2.41', { state: 'fixed', versions: ['2.42'] }, 'deb'),
      matchFor('CVE-SNAP-FIXED', 'High', 'ffmpeg', '7.1', { state: 'fixed', versions: ['7.1.1'] }, 'deb'),
      matchFor('CVE-NPM-FIXED', 'Critical', 'lodash', '4.17.20', { state: 'fixed', versions: ['4.17.21'] }, 'npm'),
      matchFor('CVE-NPM-COLLIDE', 'Critical', 'tar', '6.1.0', { state: 'fixed', versions: ['6.2.1'] }, 'npm'),
      matchFor('CVE-UNFIXED', 'Critical', 'ffmpeg', '7.1', unfixed, 'deb'),
    );
    const latest = findings(matchFor('CVE-BASE-STILL', 'High', 'libc6', '2.41', { state: 'fixed', versions: ['2.42'] }, 'deb'));
    const basePackages = new Set(['deb|libssl3t64', 'deb|libc6', 'npm|tar']);

    // Newer base digest: only the non-npm package present in basePackages and absent from latest is actionable.
    const withNewerBase = markActionable(scanned, latest, { isBuiltImage: true, latestNewer: true, basePackages });
    expect(withNewerBase.filter((f) => f.actionable).map((f) => [f.id, f.remediation])).toEqual([
      ['CVE-BASE-FIXED', 'bump-base-digest'],
    ]);

    // Same base digest (latestNewer: false): nothing is actionable, even with fixed-upstream ffmpeg and clean base.
    const withCurrentBase = markActionable(scanned, latest, { isBuiltImage: true, latestNewer: false, basePackages });
    expect(withCurrentBase.filter((f) => f.actionable)).toEqual([]);

    // Missing basePackages on a built image fails closed (nothing actionable).
    const withoutBasePackages = markActionable(scanned, latest, { isBuiltImage: true, latestNewer: true, basePackages: null });
    expect(withoutBasePackages.filter((f) => f.actionable)).toEqual([]);
  });
});

describe('verifyRun', () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'rts-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => { const path = join(dir, name); writeFileSync(path, JSON.stringify(value)); return path; };
  const run = (matches, extra = {}) => {
    const out = [];
    const code = verifyRun({
      target: 'pgvector', arch: 'arm64', sbomPath: write('sbom.json', sbomFor(['deb'])), scanPath: write('scan.json', scanFor(matches)),
      outDir: join(dir, 'out'), env: { GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '7' }, imageId: 'sha256:abc', repoDigests: 'x@sha256:def', latest: { repoDigests: `pgvector/pgvector@${PINNED_DB_IMAGE.split('@')[1]}` }, summarize: (t) => out.push(t), annotate: () => {}, ...extra,
    });
    return { code, text: out.join('\n'), provenance: JSON.parse(readFileSync(join(dir, 'out/provenance.json'), 'utf8')) };
  };

  // pgvector must be given newest-digest evidence; the same-digest case needs no scan.
  const SAME = { repoDigests: `pgvector/pgvector@${PINNED_DB_IMAGE.split('@')[1]}` };
  const NEWER = { repoDigests: `pgvector/pgvector@sha256:${'9'.repeat(64)}` };
  const newerScan = (matches) => ({ ...NEWER, sbomPath: write('latest-sbom.json', sbomFor(['deb'])), scanPath: write('latest-scan.json', scanFor(matches)) });

  it('records provenance (image, digest, recipe, commit, architecture) and lists every finding without failing on it', () => {
    const { code, text, provenance } = run([matchFor('CVE-2026-1', 'High', 'libexample', '1.0', { state: 'wont-fix', versions: [] }), matchFor('CVE-2026-2', 'Negligible')], { strict: true, latest: SAME });
    expect(code).toBe(0);
    expect(provenance).toMatchObject({ target: 'pgvector', arch: 'arm64', gitSha: 'a'.repeat(40), recipe: { path: 'docker-compose.yml' }, ref: { image: PINNED_DB_IMAGE, imageId: 'sha256:abc', repoDigests: ['x@sha256:def'] }, scan: { counts: { High: 1, Negligible: 1 } }, latest: { newer: false } });
    expect(text).toContain('CVE-2026-1');
    expect(text).toContain('CVE-2026-2');
    expect(text).toContain('a pin bump cannot remove any finding');
    expect(JSON.parse(readFileSync(join(dir, 'out/findings.json'), 'utf8')).findings.every((f) => !f.actionable)).toBe(true);
  });

  it('passes when a fixed High finding is still present in the newest digest', () => {
    const matches = [matchFor('CVE-2026-1', 'High')];
    expect(run(matches, { strict: true, latest: newerScan(matches) }).code).toBe(0);
  });

  it('fails a strict run on a High/Critical finding the newest digest fixes, naming the image and the digest', () => {
    const errors = [];
    const { code, text } = run([matchFor('CVE-2026-1', 'Critical')], { strict: true, latest: newerScan([]), annotate: (t) => errors.push(t) });
    expect(code).toBe(3);
    expect(errors.join('\n')).toContain(PINNED_DB_IMAGE);
    expect(text).toContain(`sha256:${'9'.repeat(64)}`);
    expect(text).toContain('bump the pin');
  });

  it('only reports the same actionable finding outside strict mode (pull requests)', () => {
    expect(run([matchFor('CVE-2026-1', 'High')], { latest: newerScan([]), annotate: () => {} }).code).toBe(0);
  });

  it('fails closed when the newest digest differs but was not scanned, or when a target gets missing/unexpected newest-digest evidence', () => {
    expect(() => run([], { latest: NEWER })).toThrow('was not scanned');
    expect(() => run([], { latest: null })).toThrow('needs the newest-digest evidence');
    expect(() => run([], { target: 'supercollider', arch: 'amd64', latest: null })).toThrow('needs the newest-digest evidence');
    expect(() => run([], { target: 'umbrel', arch: 'amd64', sbomPath: write('u-sbom.json', sbomFor(['deb', 'npm'])), latest: null })).toThrow('needs the newest-digest evidence');
    const scNewerDigest = `sha256:${'8'.repeat(64)}`;
    expect(() => run([], { target: 'supercollider', arch: 'amd64', latest: { repoDigests: `debian@${scNewerDigest}` } })).toThrow('was not scanned');
    const source = '/scanner/rapier';
    const npmSbom = sbomFor(['npm'], { source: { type: 'directory', metadata: { path: source } } });
    const npmScan = { ...scanFor([]), source: { type: 'directory', target: source } };
    expect(() => verifyRun({
      target: 'eidoverse-rapier', arch: 'any', sbomPath: write('r-sbom.json', npmSbom), scanPath: write('r-scan.json', npmScan),
      outDir: join(dir, 'r-out'), latest: newerScan([]), summarize: () => {},
    })).toThrow('no newest-digest reference');
  });

  it('rejects an empty SBOM for the newest digest', () => {
    const latest = { ...NEWER, sbomPath: write('empty.json', sbomFor([])), scanPath: write('empty-scan.json', scanFor([])) };
    expect(() => run([], { latest })).toThrow('zero packages');
  });

  it('rejects an unsupported architecture and invalid scanner output', () => {
    expect(() => run([], { arch: 'riscv64' })).toThrow('not scanned for architecture');
    expect(() => run([], { scanPath: write('bad.json', { matches: [] }) })).toThrow('not a grype JSON document');
  });

  it('refuses zero-match results without a usable database or the supplied SBOM source', () => {
    const bare = { descriptor: { name: 'grype', version: '0.121.0' }, matches: [] };
    expect(() => run([], { scanPath: write('bare.json', bare) })).toThrow('no usable vulnerability database');
    const badDb = scanFor([]);
    badDb.descriptor.db.status.valid = false;
    expect(() => run([], { scanPath: write('db.json', badDb) })).toThrow('no usable vulnerability database');
    const olderScan = scanFor([]);
    olderScan.descriptor.db = olderScan.descriptor.db.status;
    expect(run([], { scanPath: write('older-db.json', olderScan) }).code).toBe(0);
    const unrelated = scanFor([]);
    unrelated.source.target.imageID = 'sha256:another-image';
    expect(() => run([], { scanPath: write('unrelated.json', unrelated) })).toThrow('does not match the supplied SBOM');
    expect(run([]).code).toBe(0);
  });

  it('binds an npm-pin scan to the SBOM directory source too', () => {
    const source = '/scanner/rapier';
    const sbom = sbomFor(['npm'], { source: { type: 'directory', metadata: { path: source } } });
    const scan = { ...scanFor([]), source: { type: 'directory', target: source } };
    expect(verifyRun({ target: 'eidoverse-rapier', arch: 'any', sbomPath: write('npm-sbom.json', sbom),
      scanPath: write('npm-scan.json', scan), outDir: join(dir, 'out'), summarize: () => {} })).toBe(0);
    scan.source.target = '/scanner/other';
    expect(() => verifyRun({ target: 'eidoverse-rapier', arch: 'any', sbomPath: write('npm-sbom.json', sbom),
      scanPath: write('npm-scan.json', scan), outDir: join(dir, 'out'), summarize: () => {} })).toThrow('does not match the supplied SBOM');
  });

  it('records a non-null recipe.debianSnapshot in provenance.json for umbrel', () => {
    const outDir = join(dir, 'umbrel-out');
    const umbrelPinnedDigest = targets.umbrel.baseImage.split('@')[1];
    const code = verifyRun({
      target: 'umbrel',
      arch: 'amd64',
      sbomPath: write('umbrel-sbom.json', sbomFor(['deb', 'npm'])),
      scanPath: write('umbrel-scan.json', scanFor([])),
      outDir,
      env: { GITHUB_SHA: 'c'.repeat(40), GITHUB_RUN_ID: '9' },
      imageId: 'sha256:umbrel',
      latest: {
        repoDigests: `node@${umbrelPinnedDigest}`,
      },
      summarize: () => {},
    });
    expect(code).toBe(0);
    const provenance = JSON.parse(readFileSync(join(outDir, 'provenance.json'), 'utf8'));
    expect(provenance.recipe.debianSnapshot).toBe(targets.umbrel.debianSnapshot);
    expect(provenance.recipe.debianSnapshot).toMatch(/^\d{8}T\d{6}Z$/);
    expect(provenance.latest).toEqual({ ref: 'node:26-trixie-slim', digest: umbrelPinnedDigest, newer: false });
  });

  it('enforces --strict on supercollider only for base-image fixes proven in a newer base digest, keeping layered packages and unfixed/still-in-base CVEs report-only', () => {
    const scPinnedDigest = targets.supercollider.baseImage.split('@')[1];
    const scNewerDigest = `sha256:${'8'.repeat(64)}`;
    const baseSbom = sbomFor(['deb'], { artifacts: [{ name: 'libssl3t64', version: '3.5.8', type: 'deb' }] });

    // Base package fixed in newer debian:trixie-slim digest -> exit 3 + bump base digest
    const baseErrors = [];
    const baseOut = [];
    const baseCode = verifyRun({
      target: 'supercollider',
      arch: 'amd64',
      sbomPath: write('sc-sbom-1.json', sbomFor(['deb'])),
      scanPath: write('sc-scan-1.json', scanFor([matchFor('CVE-2026-100', 'Critical', 'libssl3t64')])),
      outDir: join(dir, 'sc-out-1'),
      strict: true,
      latest: {
        repoDigests: `debian@${scNewerDigest}`,
        sbomPath: write('sc-latest-sbom-1.json', baseSbom),
        scanPath: write('sc-latest-scan-1.json', scanFor([])),
      },
      summarize: (t) => baseOut.push(t),
      annotate: (t) => baseErrors.push(t),
    });
    expect(baseCode).toBe(3);
    expect(baseErrors.join('\n')).toContain('bump base digest');
    expect(baseOut.join('\n')).toContain(`Bump the base digest to \`${scNewerDigest}\``);

    // Layered DEBIAN_SNAPSHOT package absent from bare base image -> report-only (exit 0) even when newer base exists or pin is current
    for (const [label, latest] of [
      ['current-base', { repoDigests: `debian@${scPinnedDigest}` }],
      ['newer-base', { repoDigests: `debian@${scNewerDigest}`, sbomPath: write('sc-latest-sbom-2.json', baseSbom), scanPath: write('sc-latest-scan-2.json', scanFor([])) }],
    ]) {
      const snapCode = verifyRun({
        target: 'supercollider',
        arch: 'arm64',
        sbomPath: write(`sc-sbom-${label}.json`, sbomFor(['deb'])),
        scanPath: write(`sc-scan-${label}.json`, scanFor([matchFor('CVE-2026-101', 'High', 'libsndfile1')])),
        outDir: join(dir, `sc-out-${label}`),
        strict: true,
        latest,
        summarize: () => {},
        annotate: () => { throw new Error(`should not annotate layered package (${label})`); },
      });
      expect(snapCode).toBe(0);
    }

    // Unfixed CVE or CVE still present in newest base digest -> exit 0
    const passCode = verifyRun({
      target: 'supercollider',
      arch: 'amd64',
      sbomPath: write('sc-sbom-3.json', sbomFor(['deb'])),
      scanPath: write('sc-scan-3.json', scanFor([
        matchFor('CVE-2026-102', 'Critical', 'libssl3t64'),
        matchFor('CVE-2026-103', 'High', 'libsndfile1', '1.0', { state: 'wont-fix', versions: [] }),
      ])),
      outDir: join(dir, 'sc-out-3'),
      strict: true,
      latest: {
        repoDigests: `debian@${scNewerDigest}`,
        sbomPath: write('sc-latest-sbom-3.json', baseSbom),
        scanPath: write('sc-latest-scan-3.json', scanFor([matchFor('CVE-2026-102', 'Critical', 'libssl3t64')])),
      },
      summarize: () => {},
      annotate: () => { throw new Error('should not annotate non-actionable findings'); },
    });
    expect(passCode).toBe(0);
  });

  it('enforces --strict on umbrel only for base-image fixes proven in a newer base digest, keeping layered ffmpeg/npm report-only, and stays non-blocking on PRs', () => {
    const umbrelPinnedDigest = targets.umbrel.baseImage.split('@')[1];
    const umbrelNewerDigest = `sha256:${'7'.repeat(64)}`;
    const baseSbom = sbomFor(['deb'], {
      artifacts: [
        { name: 'libc6', version: '2.41', type: 'deb' },
        { name: 'libssl3t64', version: '3.5.8', type: 'deb' },
      ],
    });

    // Current base digest with layered fixed-upstream ffmpeg & express -> exit 0 (report-only)
    const currentOut = [];
    const currentCode = verifyRun({
      target: 'umbrel',
      arch: 'amd64',
      sbomPath: write('u-sbom-current.json', sbomFor(['deb', 'npm'])),
      scanPath: write('u-scan-current.json', scanFor([
        matchFor('CVE-2026-200', 'High', 'ffmpeg', '7.1', { state: 'fixed', versions: ['7.1.1'] }, 'deb'),
        matchFor('CVE-2026-201', 'Critical', 'express', '4.18.0', { state: 'fixed', versions: ['4.21.0'] }, 'npm'),
      ])),
      outDir: join(dir, 'u-out-current'),
      strict: true,
      latest: { repoDigests: `node@${umbrelPinnedDigest}` },
      summarize: (t) => currentOut.push(t),
      annotate: () => { throw new Error('should not annotate when base digest is current'); },
    });
    expect(currentCode).toBe(0);
    expect(currentOut.join('\n')).toContain('a base digest bump cannot remove any finding');

    // Newer base digest: only libssl3t64 (present in baseSbom, absent in latest scan) is actionable; ffmpeg & express stay report-only
    const matches = [
      matchFor('CVE-2026-200', 'High', 'ffmpeg', '7.1', { state: 'fixed', versions: ['7.1.1'] }, 'deb'),
      matchFor('CVE-2026-201', 'Critical', 'express', '4.18.0', { state: 'fixed', versions: ['4.21.0'] }, 'npm'),
      matchFor('CVE-2026-202', 'High', 'libc6', '2.41', { state: 'fixed', versions: ['2.42'] }, 'deb'),
      matchFor('CVE-2026-203', 'Critical', 'libssl3t64', '3.5.7', { state: 'fixed', versions: ['3.5.8'] }, 'deb'),
    ];
    const latest = {
      repoDigests: `node@${umbrelNewerDigest}`,
      sbomPath: write('u-latest-sbom.json', baseSbom),
      scanPath: write('u-latest-scan.json', scanFor([matchFor('CVE-2026-202', 'High', 'libc6', '2.41', { state: 'fixed', versions: ['2.42'] }, 'deb')])),
    };

    const strictErrors = [];
    const strictOut = [];
    const strictCode = verifyRun({
      target: 'umbrel',
      arch: 'amd64',
      sbomPath: write('u-sbom.json', sbomFor(['deb', 'npm'])),
      scanPath: write('u-scan.json', scanFor(matches)),
      outDir: join(dir, 'u-out-strict'),
      strict: true,
      latest,
      summarize: (t) => strictOut.push(t),
      annotate: (t) => strictErrors.push(t),
    });
    expect(strictCode).toBe(3);
    expect(strictErrors.join('\n')).toContain('1 actionable High/Critical base-image finding(s)');
    expect(strictErrors.join('\n')).toContain('bump base digest');
    expect(strictOut.join('\n')).toContain(`Bump the base digest to \`${umbrelNewerDigest}\``);
    const recordedFindings = JSON.parse(readFileSync(join(dir, 'u-out-strict/findings.json'), 'utf8')).findings;
    expect(recordedFindings.filter((f) => f.actionable).map((f) => f.id)).toEqual(['CVE-2026-203']);

    // Non-strict (PR) exits 0 while preserving remediation guidance
    const prOut = [];
    const prCode = verifyRun({
      target: 'umbrel',
      arch: 'amd64',
      sbomPath: write('u-sbom-pr.json', sbomFor(['deb', 'npm'])),
      scanPath: write('u-scan-pr.json', scanFor(matches)),
      outDir: join(dir, 'u-out-pr'),
      strict: false,
      latest,
      summarize: (t) => prOut.push(t),
      annotate: () => {},
    });
    expect(prCode).toBe(0);
    expect(prOut.join('\n')).toContain('bump base digest');
  });
});

describe('uncovered inputs are reported, never faked', () => {
  it('names the external renderer parent with its owning project and writes a machine-readable gap', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'rts-')), 'gap');
    const summary = join(out, '..', 'summary.md');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(runCli(['unavailable', '--out', out], { GITHUB_SHA: 'b'.repeat(40), GITHUB_STEP_SUMMARY: summary })).toBe(0);
    stdout.mockRestore();
    const gap = JSON.parse(readFileSync(join(out, 'eidoverse-render-parent.unavailable.json'), 'utf8'));
    expect(gap).toMatchObject({ status: 'unavailable', owner: 'anima-research/eidoverse-video', gitSha: 'b'.repeat(40) });
    expect(readFileSync(summary, 'utf8')).toContain('not zero findings');
    expect(UNAVAILABLE_TARGETS.map((t) => t.recipe)).toEqual(['docker/eidoverse-video/Dockerfile']);
    rmSync(join(out, '..'), { recursive: true, force: true });
  });
});

it.each([
  [{ PORTOS_SUPERCOLLIDER_BUILDX_CACHE_FROM: '/restored-cache' }, ['buildx', 'build', '--load', '--cache-from', 'type=local,src=/restored-cache']],
  [{ PORTOS_SUPERCOLLIDER_BUILDX_CACHE_TO: '/new-cache' }, ['buildx', 'build', '--load', '--cache-to', 'type=local,dest=/new-cache,mode=max']],
  [{}, ['build']],
])('uses the SuperCollider build cache paths from the CLI environment (%j)', (env, expectedArgv) => {
  expect(runCli(['build', 'supercollider'], env)).toBe(0);
  const [docker, argv] = vi.mocked(execFileSync).mock.lastCall;
  expect(docker).toBe('docker');
  expect(argv.slice(0, argv.indexOf('--tag'))).toEqual(expectedArgv);
});

it.each([
  [{ PORTOS_UMBREL_BUILDX_CACHE_FROM: '/restored-cache' }, ['buildx', 'build', '--load', '--cache-from', 'type=local,src=/restored-cache']],
  [{ PORTOS_UMBREL_BUILDX_CACHE_TO: '/new-cache' }, ['buildx', 'build', '--load', '--cache-to', 'type=local,dest=/new-cache,mode=max']],
  [{}, ['build']],
])('uses the Umbrel build cache paths from the CLI environment (%j)', (env, expectedArgv) => {
  expect(runCli(['build', 'umbrel'], env)).toBe(0);
  const [docker, argv] = vi.mocked(execFileSync).mock.lastCall;
  expect(docker).toBe('docker');
  expect(argv.slice(0, argv.indexOf('--platform'))).toEqual(expectedArgv);
  expect(argv).toContain('linux/amd64');
  expect(argv).toContain('portos-umbrel-pilot:local');
});

describe('planMatrix and plan CLI', () => {
  it('scans all 6 targets on schedule and workflow_dispatch', () => {
    for (const eventName of ['schedule', 'workflow_dispatch']) {
      expect(planMatrix({ eventName, changedFiles: ['docker-compose.yml'] })).toEqual(SCAN_MATRIX);
    }
  });

  it('omits supercollider and umbrel on pull requests that only touch unrelated or normal source files', () => {
    for (const changedFiles of [
      ['docker-compose.yml'],
      ['docker/eidoverse-video/Dockerfile'],
      ['server/routes/health.js'],
      ['client/src/App.jsx'],
      ['docs/README.md'],
    ]) {
      const planned = planMatrix({ eventName: 'pull_request', changedFiles });
      expect(planned.map((r) => `${r.target}:${r.arch}`)).toEqual(['pgvector:amd64', 'pgvector:arm64', 'eidoverse-rapier:any']);
    }
  });

  it.each([
    'docker/supercollider/Dockerfile',
    'docker/supercollider/sclang_conf.yaml',
    'server/lib/superColliderRuntime.js',
  ])('includes supercollider without umbrel on pull requests touching %s', (path) => {
    const planned = planMatrix({ eventName: 'pull_request', changedFiles: [path] });
    expect(planned.map((r) => `${r.target}:${r.arch}`)).toEqual([
      'pgvector:amd64',
      'pgvector:arm64',
      'supercollider:amd64',
      'supercollider:arm64',
      'eidoverse-rapier:any',
    ]);
  });

  it.each([
    ...UMBREL_RECIPE_INPUTS,
    'docker/umbrel/smoke-pilot.sh',
  ])('includes umbrel without supercollider on pull requests touching %s', (path) => {
    const planned = planMatrix({ eventName: 'pull_request', changedFiles: [path] });
    expect(planned.map((r) => `${r.target}:${r.arch}`)).toEqual([
      'pgvector:amd64',
      'pgvector:arm64',
      'umbrel:amd64',
      'eidoverse-rapier:any',
    ]);
  });

  it.each([
    'scripts/runtime-image-security.js',
    '.github/workflows/runtime-image-security.yml',
  ])('includes all 6 targets on pull requests touching %s', (path) => {
    expect(planMatrix({ eventName: 'pull_request', changedFiles: [path] })).toEqual(SCAN_MATRIX);
  });

  it('fails safe to all 6 targets when pull-request diff files cannot be determined', () => {
    expect(planMatrix({ eventName: 'pull_request', changedFiles: null })).toEqual(SCAN_MATRIX);
  });

  it('writes matrix and UTC grype_db_day outputs from the plan subcommand', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rts-plan-'));
    const outputFile = join(dir, 'github_output');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.mocked(execFileSync)
      .mockReturnValueOnce('deadbeef\n')
      .mockReturnValueOnce('docker-compose.yml\n');
    expect(runCli(['plan'], { GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: outputFile })).toBe(0);
    stdout.mockRestore();
    const lines = Object.fromEntries(readFileSync(outputFile, 'utf8').trim().split('\n').map((l) => {
      const idx = l.indexOf('=');
      return [l.slice(0, idx), l.slice(idx + 1)];
    }));
    expect(JSON.parse(lines.matrix).map((r) => r.target)).toEqual(['pgvector', 'pgvector', 'eidoverse-rapier']);
    expect(lines.grype_db_day).toMatch(/^\d{8}$/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('workflow contract', () => {
  const jobs = workflowJobs(workflow);
  const scanSteps = jobs.scan.split(/^ {6}- /m);

  it('is independent of the required CI Gate and never runs privileged PR code', () => {
    expect(workflow).not.toContain('pull_request_target');
    expect(workflow).not.toMatch(/(?:contents|actions|packages): write/);
    expect(read('.github/workflows/ci.yml')).not.toContain('runtime-image-security');
    for (const trigger of ['schedule:', 'workflow_dispatch:', 'pull_request:', '- docker/**', '- docker-compose.yml']) expect(workflow).toContain(trigger);
    for (const inputPath of UMBREL_RECIPE_INPUTS) {
      if (inputPath.startsWith('docker/')) continue;
      expect(workflow, `pull_request.paths must include ${inputPath}`).toContain(`- ${inputPath}`);
    }
    const umbrelRestore = scanSteps.find((step) => step.startsWith('name: Restore Umbrel build layers\n'));
    for (const inputPath of UMBREL_RECIPE_INPUTS) {
      expect(umbrelRestore, `Umbrel layer cache key must hash ${inputPath}`).toContain(`'${inputPath}'`);
    }
  });

  it('pins every action by full commit SHA and every scanner binary by version and archive checksum', () => {
    for (const [, ref] of workflow.matchAll(/uses:\s*(\S+)/g)) expect(ref).toMatch(/@[0-9a-f]{40}$/);
    expect(workflow).toMatch(/SYFT_VERSION: \d+\.\d+\.\d+/);
    expect(workflow).toMatch(/GRYPE_VERSION: \d+\.\d+\.\d+/);
    const sums = [...workflow.matchAll(/(?:SYFT|GRYPE)_SHA256_(?:AMD64|ARM64): (\S+)/g)].map((m) => m[1]);
    expect(sums).toHaveLength(4);
    for (const sum of sums) expect(sum).toMatch(/^[0-9a-f]{64}$/);
    expect(jobs.scan).toContain('sha256sum -c -');
  });

  it('scans every derived target on each supported architecture, on a runner of that architecture', () => {
    expect(jobs.scan).toContain('needs: plan');
    expect(jobs.scan).toContain('include: ${{ fromJSON(needs.plan.outputs.matrix) }}');
    for (const target of Object.values(targets)) {
      expect(SCAN_MATRIX.filter((row) => row.target === target.id).map((row) => row.arch).sort()).toEqual([...target.architectures].sort());
    }
    for (const row of SCAN_MATRIX.filter((r) => r.arch === 'arm64')) expect(row.runner).toBe('ubuntu-24.04-arm');
  });

  it('caches pinned scanner archives by arch + version and Grype DB daily, with one writer per key', () => {
    const scannerRestore = scanSteps.find((step) => step.startsWith('name: Restore pinned syft and grype\n'));
    const scannerInstall = scanSteps.find((step) => step.startsWith('name: Install pinned syft and grype\n'));
    const scannerSave = scanSteps.find((step) => step.startsWith('name: Save pinned syft and grype\n'));
    const dbSave = scanSteps.find((step) => step.startsWith('name: Save Grype vulnerability DB\n'));

    expect(scannerRestore).toContain('path: ${{ runner.temp }}/scanner-cache');
    expect(scannerRestore).not.toContain('${{ runner.temp }}/scanner-bin');
    expect(scannerRestore).toContain('key: scanners-archive-${{ env.TOOL_ARCH }}-${{ env.SYFT_VERSION }}-${{ env.GRYPE_VERSION }}');

    // Every run verifies the archive SHA-256 before extraction, including cache hits.
    expect(scannerInstall).not.toContain("if: steps.scanner-cache.outputs.cache-hit != 'true'");
    expect(scannerInstall).toContain('if [ -f "$cached" ]; then');
    expect(scannerInstall).toContain('echo "${!sha_var}  $cached" | sha256sum -c -');
    expect(scannerInstall).toContain('echo "${!sha_var}  $tmp" | sha256sum -c -');
    expect(scannerInstall).toContain('mv "$tmp" "$cached"');
    expect(scannerInstall.indexOf('sha256sum -c -')).toBeLessThan(scannerInstall.indexOf('tar -xzf "$cached"'));

    expect(scannerSave).toContain('path: ${{ runner.temp }}/scanner-cache');
    expect(scannerSave).not.toContain('${{ runner.temp }}/scanner-bin');
    expect(jobs.scan).toContain('path: ~/.cache/grype/db');
    expect(jobs.scan).toContain('key: grype-db-${{ needs.plan.outputs.grype_db_day }}');
    expect(jobs.scan).toContain('grype-db-');
    const defaultBranchOnly = "github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
    expect(scannerSave).toContain(`if: matrix.target == 'pgvector' && ${defaultBranchOnly} && steps.scanner-cache.outputs.cache-hit != 'true'\n`);
    expect(dbSave).toContain(`if: matrix.target == 'pgvector' && matrix.arch == 'amd64' && ${defaultBranchOnly} && steps.grype-db-cache.outputs.cache-hit != 'true'\n`);
    expect(SCAN_MATRIX.filter((row) => row.target === 'pgvector').map((row) => row.arch).sort()).toEqual(['amd64', 'arm64']);
  });

  it('uses sparse-checkout: scripts without setup-node in plan and unavailable, with no static imports outside scripts/', () => {
    for (const job of [jobs.plan, jobs.unavailable]) {
      expect(job).toContain('sparse-checkout: scripts');
      expect(job).not.toContain('actions/setup-node');
    }
    expect(jobs.plan).toContain('fetch-depth: 2');
    expect(jobs.plan).toMatch(/^\s+run:\s+node scripts\/ci-dependabot-admission\.js$/m);
    expect(workflow).not.toContain('--allow-auto-admit');
    expect(jobs.plan.indexOf('node scripts/ci-dependabot-admission.js'))
      .toBeLessThan(jobs.plan.indexOf('node scripts/runtime-image-security.js plan'));
    expect(jobs.unavailable).toContain('needs: plan');
    const source = read('scripts/runtime-image-security.js');
    expect(source).not.toContain('DIGEST_SUFFIX_RE');
    const externalStatic = moduleSpecifiers(source).statics.filter((s) => s.startsWith('..'));
    expect(externalStatic).toEqual([]);
  });

  // The runner's default `docker` driver cannot export the local layer cache,
  // and pull-request runs never export, so a missing builder can pass a PR.
  it('creates a docker-container builder before every cached SuperCollider and Umbrel build', () => {
    const create = 'run: docker buildx create --name portos-buildx --driver docker-container --use --bootstrap';
    for (const job of [jobs.scan, workflowJobs(read('.github/workflows/ci.yml'))['supercollider-live']]) {
      expect(job).toContain(create);
      expect(job.indexOf(create)).toBeLessThan(job.indexOf('PORTOS_SUPERCOLLIDER_BUILDX_CACHE_TO'));
    }
    expect(jobs.scan.indexOf(create)).toBeLessThan(jobs.scan.indexOf('PORTOS_UMBREL_BUILDX_CACHE_TO'));
    expect(jobs.scan).toContain(`if: matrix.target == 'supercollider' || matrix.target == 'umbrel'\n        ${create}`);
  });

  it('fails on scanner errors, validates before upload, and keeps the actionable-finding gate strict only off pull requests', () => {
    expect(workflow).toContain('node scripts/ci-dependabot-admission.js');
    expect(scanSteps.filter((step) => step.includes('continue-on-error:')).map((step) => step.split('\n')[0])).toEqual([
      'name: Save pinned syft and grype',
      'name: Save Grype vulnerability DB',
      'name: Save SuperCollider build layers',
      'name: Save Umbrel build layers',
    ]);
    const defaultBranchOnly = "github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
    const umbrelSave = scanSteps.find((step) => step.startsWith('name: Save Umbrel build layers\n'));
    expect(umbrelSave).toContain(`if: matrix.target == 'umbrel' && ${defaultBranchOnly} && steps.umbrel-layers.outputs.cache-hit != 'true'\n`);
    expect(jobs.scan.match(/^ {8}continue-on-error: true$/gm)).toHaveLength(4);
    expect(jobs.scan).not.toContain('|| true');
    expect(jobs.scan).toContain('[ "$GITHUB_EVENT_NAME" != pull_request ] && args+=(--strict)');
    expect(jobs.scan).toContain('--latest-digests');
    const newestDigestStep = scanSteps.find((step) => step.startsWith('name: Scan the newest digest of the pinned tag\n'));
    expect(newestDigestStep).toContain("if: env.TARGET_LATEST_IMAGE_REF != ''\n");
    expect(newestDigestStep).not.toContain("matrix.target == 'pgvector'");
    expect(workflow).not.toContain('reviews.json');
    expect(jobs.scan.indexOf('Validate evidence and record provenance')).toBeLessThan(jobs.scan.indexOf('Save SBOM, scan and provenance'));
    expect(jobs.scan).toContain('if: always()');
    expect(jobs.unavailable).toContain('runtime-image-security.js unavailable');
  });
});

describe('docker/*/Dockerfile coverage and digest-pin guard', () => {
  const dockerDir = new URL('../docker', import.meta.url);
  const dockerfiles = readdirSync(dockerDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(new URL(`../docker/${entry.name}/Dockerfile`, import.meta.url)))
    .map((entry) => `docker/${entry.name}/Dockerfile`)
    .sort();

  const registeredRecipes = new Set([
    ...Object.values(targets).map((target) => (target.recipe.startsWith('docker/') && !target.recipe.endsWith('/Dockerfile')
      ? `${target.recipe}/Dockerfile`
      : target.recipe)),
    ...UNAVAILABLE_TARGETS.map((entry) => entry.recipe),
  ]);
  const unavailableRecipes = new Set(UNAVAILABLE_TARGETS.map((entry) => entry.recipe));

  it('registers every docker/*/Dockerfile as either a scanned target or an unavailable target', () => {
    expect(dockerfiles.length).toBeGreaterThan(0);
    for (const dockerfile of dockerfiles) {
      expect(registeredRecipes.has(dockerfile), `${dockerfile} is missing from both scanned targets and UNAVAILABLE_TARGETS`).toBe(true);
    }
  });

  it('requires every repository-owned Dockerfile base image to carry a @sha256 digest pin', () => {
    for (const dockerfile of dockerfiles) {
      if (unavailableRecipes.has(dockerfile)) continue;
      const externalBases = extractExternalDockerfileBases(read(dockerfile));
      expect(externalBases.length, `${dockerfile}: expected at least one external FROM base image`).toBeGreaterThan(0);
      for (const resolvedRef of externalBases) {
        expect(resolvedRef, `${dockerfile}: base image ${resolvedRef} is missing a @sha256 digest pin`).toMatch(/@sha256:[0-9a-f]{64}$/);
      }
    }
  });

  it('catches alias-self-bypass FROM directives while still allowing legitimate multi-stage references', () => {
    // Regression fixture: FROM busybox AS busybox must NOT skip the external base via its own alias.
    const selfAliasBases = extractExternalDockerfileBases('FROM busybox AS busybox\nRUN true\n');
    expect(selfAliasBases).toEqual(['busybox']);
    expect(selfAliasBases[0]).not.toMatch(/@sha256:[0-9a-f]{64}$/);

    // Legitimate multi-stage build: stage 2 references earlier alias `build` and is skipped.
    const digest = `sha256:${'a'.repeat(64)}`;
    const multiStageBases = extractExternalDockerfileBases([
      `FROM node:26-trixie-slim@${digest} AS build`,
      'FROM build AS test',
      'FROM scratch AS empty',
    ].join('\n'));
    expect(multiStageBases).toEqual([`node:26-trixie-slim@${digest}`]);
  });
});

describe('Dependabot digest updates', () => {
  const dependabot = read('.github/dependabot.yml');
  const entry = (ecosystem) => dependabot.split(/^ {2}- package-ecosystem: /m).find((block) => block.startsWith(`${ecosystem}\n`));

  it('updates the compose pin at the repository root and every docker/ recipe weekly', () => {
    expect(entry('docker-compose')).toMatch(/directory: \/\n/);
    expect(entry('docker-compose')).toMatch(/interval: weekly/);
    expect(entry('docker')).toMatch(/directories:\n\s+- \/docker\/\*\n/);
    expect(entry('docker')).toMatch(/interval: weekly/);
  });

  it('points at directories that exist and hold the pinned recipes', () => {
    expect(read('docker-compose.yml')).toContain('pgvector/pgvector:');
    for (const dir of ['supercollider', 'umbrel', 'eidoverse-video']) expect(read(`docker/${dir}/Dockerfile`)).toContain('FROM ');
  });

  it('covers root workflows and composite .github/actions/* in github-actions updates', () => {
    const githubActions = entry('github-actions');
    expect(githubActions).toMatch(/directories:\n\s+- \/\n\s+- \/\.github\/actions\/\*\n/);
    expect(githubActions).toMatch(/interval: weekly/);
  });

  it('keeps actions/setup-node pinned to one revision across workflows and composite actions', () => {
    const root = new URL('..', import.meta.url);
    const workflowFiles = readdirSync(new URL('.github/workflows', root))
      .filter((name) => name.endsWith('.yml'))
      .map((name) => `.github/workflows/${name}`);
    const actionFiles = readdirSync(new URL('.github/actions', root), { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => `.github/actions/${dirent.name}/action.yml`);
    const pins = new Set();
    for (const file of [...workflowFiles, ...actionFiles]) {
      for (const match of read(file).matchAll(/actions\/setup-node@([0-9a-f]{40})/g)) {
        pins.add(match[1]);
      }
    }
    expect(pins.size).toBe(1);
  });
});
