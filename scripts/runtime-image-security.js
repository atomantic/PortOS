#!/usr/bin/env node
/**
 * Evidence helper for .github/workflows/runtime-image-security.yml: SBOM +
 * vulnerability inventories for the pinned runtime container images (#15656).
 *
 *   node scripts/runtime-image-security.js plan                       # matrix + grype_db_day lines for $GITHUB_OUTPUT
 *   node scripts/runtime-image-security.js describe <target>          # KEY=value lines for $GITHUB_ENV
 *   node scripts/runtime-image-security.js build supercollider        # docker build, product argv + labels
 *   node scripts/runtime-image-security.js build umbrel               # docker build for docker/umbrel/Dockerfile
 *   node scripts/runtime-image-security.js rapier-project <dir>       # package.json for the inline npm pin
 *   node scripts/runtime-image-security.js verify --target <id> --arch <arch> --sbom <f> --scan <f> --out <dir> [--strict]
 *                                [--latest-sbom <f> --latest-scan <f> --latest-ref <ref> --latest-digests <list>]
 *   node scripts/runtime-image-security.js unavailable --out <dir>    # report targets this checkout cannot scan
 *
 * Targets are derived from the recipes themselves (docker-compose.yml,
 * docker/*), never a second copy of a digest, so a recipe edit moves the scan
 * with it and a recipe that loses its digest pin fails here. `verify` treats a
 * malformed, empty or partial scanner output as a failure: a scanner that did
 * not run is never reported as zero findings.
 *
 * Findings are reported, not gated, except the actionable ones: a High or
 * Critical finding that has a fix and is absent from the newest digest of the
 * pinned tag (or base image for built targets), including fixed CVEs in
 * DEBIAN_SNAPSHOT or npm packages layered on top of a built image (#16425).
 * Everything else (no fix, a fix the newest digest does not carry yet, lower
 * severity) is listed in the summary; the remedy for base-image CVEs is the
 * Dependabot digest update, not a review.
 *
 * Builtins only (plus the pure supercollider runtime constants), so it runs on
 * a bare runner checkout with no `npm ci`.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isDirectlyInvoked } from './lib/directInvocation.js';

// Guarded dynamic import so `plan` and `unavailable` run under `sparse-checkout: scripts`
// where `server/lib/superColliderRuntime.js` is not checked out.
let superColliderRuntime = null;
try {
  superColliderRuntime = await import('../server/lib/superColliderRuntime.js');
} catch (err) {
  if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
}

const requireSuperColliderRuntime = () => {
  if (!superColliderRuntime) {
    throw new Error('server/lib/superColliderRuntime.js is unavailable in a sparse checkout');
  }
  return superColliderRuntime;
};

const REPO_ROOT = join(import.meta.dirname, '..');

export const COMPOSE_PATH = 'docker-compose.yml';
export const EIDOVERSE_RECIPE_PATH = 'docker/eidoverse-video/Dockerfile';
export const UMBREL_RECIPE_PATH = 'docker/umbrel/Dockerfile';
export const UMBREL_IMAGE = 'portos-umbrel-pilot:local';
/** Recipe and dependency inputs that determine the built Umbrel image inventory. */
export const UMBREL_RECIPE_INPUTS = Object.freeze([
  UMBREL_RECIPE_PATH,
  'docker/umbrel/Dockerfile.dockerignore',
  'docker/umbrel/debian-inrelease.sha256',
  'docker/umbrel/verify-snapshot.sh',
  'docker/umbrel/entrypoint.sh',
  'package.json',
  'client/package.json',
  'client/package-lock.json',
  'client/.npmrc',
  'server/package.json',
  'server/package-lock.json',
  'server/.npmrc',
  'scripts/trusted-rebuilds.js',
]);
export const EVIDENCE_SCHEMA = 1;

const DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const SEVERITIES = ['Critical', 'High', 'Medium', 'Low', 'Negligible', 'Unknown'];
const ACTIONABLE_SEVERITIES = new Set(['Critical', 'High']);

/** Full matrix scanned on scheduled/dispatched runs and scanner/recipe-touching PRs. */
export const SCAN_MATRIX = Object.freeze([
  Object.freeze({ target: 'pgvector', arch: 'amd64', runner: 'ubuntu-24.04' }),
  Object.freeze({ target: 'pgvector', arch: 'arm64', runner: 'ubuntu-24.04-arm' }),
  Object.freeze({ target: 'supercollider', arch: 'amd64', runner: 'ubuntu-24.04' }),
  Object.freeze({ target: 'supercollider', arch: 'arm64', runner: 'ubuntu-24.04-arm' }),
  Object.freeze({ target: 'umbrel', arch: 'amd64', runner: 'ubuntu-24.04' }),
  // Inline npm pin from docker/eidoverse-video/Dockerfile; no image to build here.
  Object.freeze({ target: 'eidoverse-rapier', arch: 'any', runner: 'ubuntu-24.04' }),
]);

const SCANNER_TRIGGER_PATHS = new Set([
  'scripts/runtime-image-security.js',
  '.github/workflows/runtime-image-security.yml',
]);

const SUPERCOLLIDER_TRIGGER_PATHS = new Set([
  'server/lib/superColliderRuntime.js',
  ...SCANNER_TRIGGER_PATHS,
]);

const UMBREL_TRIGGER_PATHS = new Set([
  ...UMBREL_RECIPE_INPUTS,
  ...SCANNER_TRIGGER_PATHS,
]);

export function touchesSuperCollider(changedFiles) {
  return changedFiles.some((file) => file.startsWith('docker/supercollider/') || SUPERCOLLIDER_TRIGGER_PATHS.has(file));
}

export function touchesUmbrel(changedFiles) {
  return changedFiles.some((file) => file.startsWith('docker/umbrel/') || UMBREL_TRIGGER_PATHS.has(file));
}

/**
 * Choose the scan matrix for a workflow run. Scheduled and dispatched runs
 * always scan all 6 targets. Pull requests omit the heavy SuperCollider and
 * Umbrel builds unless the diff touches their respective recipe/runtime inputs
 * or scanner script/workflow — or changedFiles is null (fail-safe fallback).
 */
export function planMatrix({ eventName, changedFiles = null } = {}) {
  if (eventName !== 'pull_request' || changedFiles === null) {
    return [...SCAN_MATRIX];
  }
  const includeSuperCollider = touchesSuperCollider(changedFiles);
  const includeUmbrel = touchesUmbrel(changedFiles);
  return SCAN_MATRIX.filter((row) => {
    if (row.target === 'supercollider') return includeSuperCollider;
    if (row.target === 'umbrel') return includeUmbrel;
    return true;
  });
}

/** Targets this checkout cannot scan, reported instead of faked (acceptance: "explicitly unavailable"). */
export const UNAVAILABLE_TARGETS = Object.freeze([{
  id: 'eidoverse-render-parent',
  recipe: EIDOVERSE_RECIPE_PATH,
  subject: '`eidoverse:render` parent image and the `deno.json`/`deno.lock` build context',
  reason: 'The parent image is built from the independent eidoverse-video checkout and its Deno/npm lock lives in that external build context; neither ships in this repository, so no image or lock digest can be inventoried here.',
  owner: 'anima-research/eidoverse-video',
  nextStep: 'Obtain the pinned parent image digest and deno.lock from the owning build and scan them there (or feed them in as a new target); the opt-in "Eidoverse real acceptance" workflow builds the pair but is functional evidence, not a security inventory.',
}]);

const lineValue = (text, re, label, recipe) => {
  const match = text.match(re);
  if (!match) throw new Error(`${recipe}: could not find ${label}`);
  return match;
};

/**
 * Deterministic SHA-256 over a multi-file recipe (sorted by relative path,
 * CRLF normalized to LF, null-byte delimited).
 * @param {{name: string, content: string}[]} files
 */
export function hashRecipeFiles(files) {
  const hash = createHash('sha256');
  for (const { name, content } of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(`${name}\0${String(content).replace(/\r\n?/g, '\n')}\0`);
  }
  return hash.digest('hex');
}

/**
 * Extract every external FROM base image reference from a Dockerfile, resolving
 * global ARG defaults and skipping `scratch` or previously defined stage aliases.
 * Stage aliases are recorded AFTER checking the current FROM source so a
 * self-aliased external image (`FROM busybox AS busybox`) is never skipped.
 */
export function extractExternalDockerfileBases(content) {
  const args = new Map();
  const stageAliases = new Set();
  const externalBases = [];
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const argMatch = line.match(/^ARG\s+([A-Za-z_][A-Za-z0-9_]*)=(\S+)/);
    if (argMatch) {
      args.set(argMatch[1], argMatch[2]);
      continue;
    }
    const fromMatch = line.match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    if (!fromMatch) continue;
    const [, rawRef, alias] = fromMatch;
    const refLower = rawRef.toLowerCase();
    const isInternalOrScratch = stageAliases.has(refLower) || refLower === 'scratch';
    if (alias) stageAliases.add(alias.toLowerCase());
    if (isInternalOrScratch) continue;
    const resolvedRef = rawRef.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (full, braced, bare) => args.get(braced ?? bare) ?? full,
    );
    externalBases.push(resolvedRef);
  }
  return externalBases;
}

/**
 * Extract every external FROM base image reference directly as written (without
 * ARG interpolation), skipping `scratch` and earlier stage aliases.
 */
function extractLiteralExternalFroms(content) {
  const stageAliases = new Set();
  const externalBases = [];
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const fromMatch = rawLine.trim().match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    if (!fromMatch) continue;
    const [, rawRef, alias] = fromMatch;
    const refLower = rawRef.toLowerCase();
    const isInternalOrScratch = stageAliases.has(refLower) || refLower === 'scratch';
    if (alias) stageAliases.add(alias.toLowerCase());
    if (!isInternalOrScratch) externalBases.push(rawRef);
  }
  return externalBases;
}

/**
 * Derive every scan target from the recipe sources.
 * @param {{compose: string, supercolliderDockerfile: string, eidoverseDockerfile: string, umbrelDockerfile?: string, supercolliderRecipeFiles: {name: string, content: string}[], umbrelRecipeFiles: {name: string, content: string}[]}} sources
 */
export function deriveTargets({ compose, supercolliderDockerfile, eidoverseDockerfile, umbrelDockerfile, supercolliderRecipeFiles, umbrelRecipeFiles }) {
  const {
    SUPERCOLLIDER_IMAGE,
    SUPERCOLLIDER_RECIPE_DIR,
    SUPERCOLLIDER_SUPPORTED_ARCHITECTURES,
    hashSuperColliderRecipe,
  } = requireSuperColliderRuntime();
  const [, pgvectorRef] = lineValue(compose, /^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m, 'the pgvector image', COMPOSE_PATH);
  if (!DIGEST_RE.test(pgvectorRef)) throw new Error(`${COMPOSE_PATH}: ${pgvectorRef} is not pinned by sha256 digest`);

  const scDockerfilePath = `${SUPERCOLLIDER_RECIPE_DIR}/Dockerfile`;
  const scFroms = extractLiteralExternalFroms(supercolliderDockerfile);
  if (scFroms.length === 0) throw new Error(`${scDockerfilePath}: could not find external FROM base image`);
  for (const ref of scFroms) {
    if (!DIGEST_RE.test(ref)) throw new Error(`${scDockerfilePath}: ${ref} is not pinned by sha256 digest`);
  }
  const debianImage = scFroms[0];
  if (scFroms.some((ref) => ref !== debianImage)) {
    throw new Error(`${scDockerfilePath}: FROM stages use different base image digests (${scFroms.join(', ')})`);
  }
  const [, snapshot] = lineValue(supercolliderDockerfile, /^ARG DEBIAN_SNAPSHOT=(\S+)\s*$/m, 'ARG DEBIAN_SNAPSHOT', scDockerfilePath);
  const [, scVersion] = lineValue(supercolliderDockerfile, /^ARG SC_VERSION=(\S+)\s*$/m, 'ARG SC_VERSION', scDockerfilePath);

  const [, parent] = lineValue(eidoverseDockerfile, /^FROM\s+(\S+)/m, 'the FROM parent', EIDOVERSE_RECIPE_PATH);
  const [, rapierName, rapierVersion] = lineValue(eidoverseDockerfile, /\bnpm:(@[^\s@/]+\/[^\s@]+|[^\s@/]+)@(\d[^\s]*)/, 'the inline npm pin', EIDOVERSE_RECIPE_PATH);

  const umbrelFilesByName = new Map((umbrelRecipeFiles ?? []).map((file) => [file.name, file.content]));
  if (umbrelDockerfile !== undefined) umbrelFilesByName.set(UMBREL_RECIPE_PATH, umbrelDockerfile);
  const missingUmbrelInputs = UMBREL_RECIPE_INPUTS.filter((name) => !umbrelFilesByName.has(name));
  if (missingUmbrelInputs.length > 0) {
    throw new Error(`${UMBREL_RECIPE_PATH}: missing recipe input(s): ${missingUmbrelInputs.join(', ')}`);
  }
  const effectiveUmbrelDockerfile = umbrelFilesByName.get(UMBREL_RECIPE_PATH);
  const [, umbrelSnapshot] = lineValue(effectiveUmbrelDockerfile, /^ARG DEBIAN_SNAPSHOT=(\S+)\s*$/m, 'ARG DEBIAN_SNAPSHOT', UMBREL_RECIPE_PATH);
  const umbrelFroms = [...String(effectiveUmbrelDockerfile ?? '').matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)/gm)].map((match) => match[1]);
  if (umbrelFroms.length < 2) throw new Error(`${UMBREL_RECIPE_PATH}: expected build and runtime FROM stages`);
  for (const ref of umbrelFroms) {
    if (!DIGEST_RE.test(ref)) throw new Error(`${UMBREL_RECIPE_PATH}: ${ref} is not pinned by sha256 digest`);
  }
  const umbrelBaseImage = umbrelFroms[0];
  if (umbrelFroms.some((ref) => ref !== umbrelBaseImage)) {
    throw new Error(`${UMBREL_RECIPE_PATH}: FROM stages use different base image digests (${umbrelFroms.join(', ')})`);
  }
  const normalizedUmbrelFiles = UMBREL_RECIPE_INPUTS.map((name) => ({ name, content: umbrelFilesByName.get(name) }));

  return {
    pgvector: {
      id: 'pgvector',
      kind: 'image',
      architectures: ['amd64', 'arm64'],
      recipe: COMPOSE_PATH,
      imageRef: pgvectorRef,
      // The tag the pin was taken from: its newest digest is what a bump adopts.
      latestImageRef: pgvectorRef.replace(DIGEST_RE, ''),
      expectedPackageTypes: ['deb'],
    },
    supercollider: {
      id: 'supercollider',
      kind: 'image',
      architectures: [...SUPERCOLLIDER_SUPPORTED_ARCHITECTURES],
      recipe: SUPERCOLLIDER_RECIPE_DIR,
      recipeHash: hashSuperColliderRecipe(supercolliderRecipeFiles),
      imageRef: SUPERCOLLIDER_IMAGE,
      baseImage: debianImage,
      latestImageRef: debianImage.replace(DIGEST_RE, ''),
      latestExpectedPackageTypes: ['deb'],
      debianSnapshot: snapshot,
      sourceVersion: scVersion,
      expectedPackageTypes: ['deb'],
    },
    umbrel: {
      id: 'umbrel',
      kind: 'image',
      architectures: ['amd64'],
      recipe: UMBREL_RECIPE_PATH,
      recipeInputs: [...UMBREL_RECIPE_INPUTS],
      recipeHash: hashRecipeFiles(normalizedUmbrelFiles),
      imageRef: UMBREL_IMAGE,
      baseImage: umbrelBaseImage,
      latestImageRef: umbrelBaseImage.replace(DIGEST_RE, ''),
      latestExpectedPackageTypes: ['deb'],
      debianSnapshot: umbrelSnapshot,
      expectedPackageTypes: ['deb', 'npm'],
    },
    'eidoverse-rapier': {
      id: 'eidoverse-rapier',
      kind: 'npm-pin',
      architectures: ['any'],
      recipe: EIDOVERSE_RECIPE_PATH,
      // The pin is the identity, but a Dockerfile edit around it (e.g. the lock context) still stales the evidence.
      recipeHash: createHash('sha256').update(eidoverseDockerfile.replace(/\r\n?/g, '\n')).digest('hex'),
      package: rapierName,
      packageVersion: rapierVersion,
      declaredParent: parent,
      expectedPackageTypes: ['npm'],
    },
  };
}

export function loadTargets(root = REPO_ROOT) {
  const { SUPERCOLLIDER_RECIPE_DIR } = requireSuperColliderRuntime();
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const scDir = join(root, SUPERCOLLIDER_RECIPE_DIR);
  const supercolliderRecipeFiles = readdirSync(scDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => ({ name: entry.name, content: readFileSync(join(scDir, entry.name), 'utf8') }));
  const umbrelRecipeFiles = UMBREL_RECIPE_INPUTS.map((name) => ({ name, content: read(name) }));
  return deriveTargets({
    compose: read(COMPOSE_PATH),
    supercolliderDockerfile: read(`${SUPERCOLLIDER_RECIPE_DIR}/Dockerfile`),
    eidoverseDockerfile: read(EIDOVERSE_RECIPE_PATH),
    umbrelDockerfile: read(UMBREL_RECIPE_PATH),
    supercolliderRecipeFiles,
    umbrelRecipeFiles,
  });
}

export function buildUmbrelBuildArgs({ repoRoot = REPO_ROOT, recipeHash, cacheFrom, cacheTo } = {}) {
  const build = cacheFrom || cacheTo
    ? [
      'buildx', 'build', '--load',
      ...(cacheFrom ? ['--cache-from', `type=local,src=${cacheFrom}`] : []),
      ...(cacheTo ? ['--cache-to', `type=local,dest=${cacheTo},mode=max`] : []),
    ]
    : ['build'];
  return [
    ...build,
    '--platform', 'linux/amd64',
    '--file', join(repoRoot, UMBREL_RECIPE_PATH),
    '--tag', UMBREL_IMAGE,
    ...(recipeHash ? ['--label', `org.portos.umbrel.recipe-sha256=${recipeHash}`] : []),
    repoRoot,
  ];
}

/** Throws unless the SBOM is a non-empty syft document covering the target's expected package ecosystems. */
export function validateSbom(sbom, target) {
  if (sbom?.descriptor?.name !== 'syft' || !Array.isArray(sbom.artifacts)) {
    throw new Error('SBOM is not a syft JSON document (missing descriptor or artifacts)');
  }
  if (sbom.artifacts.length === 0) throw new Error('SBOM lists zero packages; an empty inventory is a scanner failure, not a clean image');
  const types = [...new Set(sbom.artifacts.map((artifact) => artifact.type))].sort();
  for (const expected of target.expectedPackageTypes) {
    if (!types.includes(expected)) throw new Error(`SBOM has no ${expected} packages (found: ${types.join(', ') || 'none'}); the ${expected} inventory is missing`);
  }
  if (target.kind === 'image' && !sbom.distro?.id) throw new Error('SBOM carries no OS distro, so OS package advisories cannot be matched');
  return { packageCount: sbom.artifacts.length, packageTypes: types, syftVersion: sbom.descriptor.version ?? null, distro: sbom.distro ? `${sbom.distro.id} ${sbom.distro.versionID ?? sbom.distro.version ?? ''}`.trim() : null };
}

/** Throws unless the document is a grype JSON result; returns severity counts and de-duplicated findings. */
export function validateScan(scan, sbom = null) {
  if (scan?.descriptor?.name !== 'grype' || !Array.isArray(scan.matches)) {
    throw new Error('Scan result is not a grype JSON document (missing descriptor or matches)');
  }
  // Grype 0.121 wraps ProviderStatus in db.status; older reports expose it
  // directly. A descriptor alone does not prove a usable DB ran.
  const db = scan.descriptor.db?.status ?? scan.descriptor.db;
  if (db?.valid !== true || !db.schemaVersion || !Number.isFinite(Date.parse(db.built))) {
    throw new Error('Scan result has no usable vulnerability database');
  }
  const source = scan.source;
  if (!source?.type || !source.target) throw new Error('Scan result has no source identity');
  if (sbom) {
    // Grype preserves the Syft SBOM source (syft_sbom_provider.go), exposing
    // image metadata as target and directory metadata as the path string.
    const metadata = sbom.source?.metadata;
    const matchesSource = source.type === sbom.source?.type && (
      source.type === 'image' ? typeof metadata?.imageID === 'string' && metadata.imageID.length > 0 && source.target.imageID === metadata.imageID
        : source.type === 'directory' && typeof metadata?.path === 'string' && metadata.path.length > 0 && source.target === metadata.path
    );
    if (!matchesSource) throw new Error('Scan result source does not match the supplied SBOM');
  }
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
  const seen = new Set();
  const findings = [];
  for (const match of scan.matches) {
    const id = match?.vulnerability?.id;
    const artifact = match?.artifact;
    if (!id || !artifact?.name) throw new Error('Scan result contains a match without a vulnerability id or package');
    const key = `${id}|${artifact.name}|${artifact.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const severity = SEVERITIES.includes(match.vulnerability.severity) ? match.vulnerability.severity : 'Unknown';
    counts[severity] += 1;
    findings.push({
      id,
      severity,
      package: artifact.name,
      version: artifact.version ?? null,
      type: artifact.type ?? null,
      fixState: match.vulnerability.fix?.state ?? null,
      fixedIn: match.vulnerability.fix?.versions ?? [],
    });
  }
  const severityRank = (f) => SEVERITIES.indexOf(f.severity);
  findings.sort((a, b) => severityRank(a) - severityRank(b) || a.id.localeCompare(b.id) || a.package.localeCompare(b.package));
  return { counts, findings, grypeVersion: scan.descriptor.version ?? null, db: scan.descriptor.db ?? null };
}

const findingKey = (finding) => `${finding.id}|${finding.package}`;
const packageKey = (finding) => `${finding.type ?? ''}|${finding.package}`;

const REMEDIATION_LABELS = Object.freeze({
  'bump-pin': 'bump the pin',
  'bump-base-digest': 'bump base digest',
  'refresh-debian-snapshot': 'refresh DEBIAN_SNAPSHOT',
  'update-npm-lockfile': 'update npm lockfiles',
});

function classifyRemediation(finding, { isBuiltImage, latestNewer, basePackages }) {
  if (!isBuiltImage) return 'bump-pin';
  if (finding.type === 'npm') {
    if (latestNewer && basePackages?.has(packageKey(finding))) return 'bump-base-digest';
    return 'update-npm-lockfile';
  }
  if (latestNewer && (!basePackages || basePackages.has(packageKey(finding)))) {
    return 'bump-base-digest';
  }
  return 'refresh-debian-snapshot';
}

/**
 * Mark the findings an update would remove: High or Critical, fixed upstream,
 * and no longer detected in the scan of the newest digest of the same tag (or
 * base image for built targets, which also flags fixed CVEs in DEBIAN_SNAPSHOT
 * or npm packages layered on top of the base image). With no newer-digest scan
 * nothing is actionable, because "fixed" alone is not proof the newest image
 * carries the fix.
 */
export function markActionable(findings, latestFindings, { isBuiltImage = false, latestNewer = true, basePackages = null } = {}) {
  const stillInLatest = new Set((latestFindings ?? []).map(findingKey));
  return findings.map((finding) => {
    const actionable = latestFindings != null
      && ACTIONABLE_SEVERITIES.has(finding.severity)
      && finding.fixState === 'fixed'
      && !stillInLatest.has(findingKey(finding));
    const remediation = actionable
      ? classifyRemediation(finding, { isBuiltImage, latestNewer, basePackages })
      : null;
    return {
      ...finding,
      actionable,
      ...(remediation ? { remediation } : {}),
    };
  });
}

const MAX_SUMMARY_ROWS = 1000;

function formatBuiltImageRemediation(actionable, latest) {
  const kinds = new Set(actionable.map((finding) => finding.remediation));
  const steps = [];
  if (kinds.has('bump-base-digest')) {
    steps.push(`bump the base digest of \`${latest.ref}\` to \`${latest.digest}\``);
  }
  if (kinds.has('refresh-debian-snapshot')) {
    steps.push('refresh `DEBIAN_SNAPSHOT` (and `debian-inrelease.sha256`)');
  }
  if (kinds.has('update-npm-lockfile')) {
    steps.push('update npm lockfiles');
  }
  return steps.join('; ');
}

export function renderSummary({ provenance, counts, findings, latest }) {
  const { target, arch, ref, sbom } = provenance;
  const actionable = findings.filter((finding) => finding.actionable);
  const isBuiltImage = Boolean(ref.baseImage);
  const lines = [
    `### Runtime image security: ${target} (${arch})`,
    '',
    `- Subject: \`${ref.image ?? ref.package}\`${ref.imageId ? ` (image ID \`${ref.imageId}\`)` : ''}`,
    `- Recipe: \`${provenance.recipe.path}\`${provenance.recipe.sha256 ? ` (recipe sha256 \`${provenance.recipe.sha256.slice(0, 12)}\`)` : ''}; commit \`${String(provenance.gitSha).slice(0, 12)}\``,
    `- SBOM: ${sbom.packageCount} packages (${sbom.packageTypes.join(', ')}); syft ${sbom.syftVersion}${sbom.distro ? `; ${sbom.distro}` : ''}`,
    `- Findings: ${SEVERITIES.map((severity) => `${severity} ${counts[severity]}`).join(', ')}`,
  ];
  if (latest) {
    if (latest.newer) {
      lines.push(`- Newest digest of \`${latest.ref}\`: \`${latest.digest}\` (differs from the pin)`);
    } else if (isBuiltImage) {
      lines.push(`- Newest digest of \`${latest.ref}\` is the pinned base digest (\`${latest.digest}\`): a base digest bump cannot remove base-image findings, but \`DEBIAN_SNAPSHOT\` or \`npm\` packages may still have fixes.`);
    } else {
      lines.push(`- Newest digest of \`${latest.ref}\` is the pinned one: a pin bump cannot remove any finding.`);
    }
  }
  lines.push('');
  if (actionable.length) {
    const guidance = isBuiltImage
      ? `**${actionable.length} actionable High/Critical finding(s) in \`${ref.image}\`: ${formatBuiltImageRemediation(actionable, latest)}.**`
      : `**${actionable.length} actionable High/Critical finding(s): fixed in the newest digest of \`${latest.ref}\`. Bump the pin of \`${ref.image}\` to \`${latest.digest}\`.**`;
    lines.push(guidance, '');
  }
  if (findings.length) {
    lines.push('| Severity | Advisory | Package | Installed | Fix | Action |', '| --- | --- | --- | --- | --- | --- |');
    for (const finding of findings.slice(0, MAX_SUMMARY_ROWS)) {
      const action = finding.actionable ? (REMEDIATION_LABELS[finding.remediation] ?? 'bump the pin') : 'report only';
      lines.push(`| ${finding.severity} | ${finding.id} | ${finding.package} | ${finding.version ?? ''} | ${finding.fixedIn.join(', ') || finding.fixState || ''} | ${action} |`);
    }
    if (findings.length > MAX_SUMMARY_ROWS) lines.push('', `${findings.length - MAX_SUMMARY_ROWS} more in the uploaded findings.json.`);
    lines.push('');
  }
  return lines.join('\n');
}

export function renderUnavailable(entry) {
  return [
    `### Runtime image security: ${entry.id} UNAVAILABLE`,
    '',
    `- Not scanned: ${entry.subject} (recipe \`${entry.recipe}\`).`,
    `- Why: ${entry.reason}`,
    `- Owning project: ${entry.owner}.`,
    `- Next step: ${entry.nextStep}`,
    '- This is a coverage gap, not zero findings.',
    '',
  ].join('\n');
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * Validate the scan of the newest digest of the pinned tag (or base image for
 * built targets). For direct images, a digest list that still contains the pin
 * means the pin IS the newest so no scan is expected; for built images, the
 * newest base image is always scanned so base-image findings can be separated
 * from DEBIAN_SNAPSHOT and npm packages.
 */
function checkLatest(def, { repoDigests, sbomPath, scanPath }) {
  const pinnedRef = def.baseImage ?? def.imageRef;
  const pinned = pinnedRef.match(DIGEST_RE)?.[0].slice(1);
  const digests = String(repoDigests ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  if (!digests.length) throw new Error(`No repo digest was recorded for the newest ${def.latestImageRef}`);
  const same = digests.some((entry) => entry.endsWith(`@${pinned}`));
  const isBuiltImage = Boolean(def.baseImage);
  const digest = same ? pinned : digests[0].slice(digests[0].indexOf('@') + 1);
  const result = { ref: def.latestImageRef, digest, newer: !same, findings: null, basePackages: null };
  if (same && !isBuiltImage) return result;
  if (!sbomPath || !scanPath) {
    throw new Error(isBuiltImage
      ? `The newest base digest of ${def.latestImageRef} was not scanned for ${def.id}`
      : `The newest digest of ${def.latestImageRef} differs from the pin but was not scanned`);
  }
  const sbomDocument = readJson(sbomPath);
  const latestTarget = def.latestExpectedPackageTypes
    ? { ...def, expectedPackageTypes: def.latestExpectedPackageTypes }
    : def;
  validateSbom(sbomDocument, latestTarget);
  const basePackages = new Set(sbomDocument.artifacts.map((artifact) => `${artifact.type ?? ''}|${artifact.name}`));
  return { ...result, findings: validateScan(readJson(scanPath), sbomDocument).findings, basePackages };
}

/**
 * Validate one scanner run and write its provenance + findings. Returns the exit
 * code: 0 recorded, 3 strict and an actionable finding remains. Invalid evidence throws.
 *
 * `latest` describes the newest digest of the pinned tag: `{ref, repoDigests}`
 * plus the scan of that digest when it differs from the pin (or always for
 * built images) (`{sbomPath, scanPath}`). A target without a `latestImageRef`
 * takes none.
 */
export function verifyRun({ target, arch, sbomPath, scanPath, outDir, strict = false, env = process.env, root = REPO_ROOT, dbStatusPath = null, imageId = null, repoDigests = null, latest = null, summarize = (text) => process.stdout.write(`${text}\n`), annotate = (text) => process.stderr.write(`${text}\n`) }) {
  const def = loadTargets(root)[target];
  if (!def) throw new Error(`Unknown target: ${target}`);
  if (!def.architectures.includes(arch)) throw new Error(`${target} is not scanned for architecture ${arch}`);
  const sbomDocument = readJson(sbomPath);
  const sbom = validateSbom(sbomDocument, def);
  const scan = validateScan(readJson(scanPath), sbomDocument);
  if (def.latestImageRef && !latest) throw new Error(`${target} needs the newest-digest evidence for ${def.latestImageRef}; without it no finding can be judged actionable`);
  if (latest && !def.latestImageRef) throw new Error(`${target} has no newest-digest reference to compare against`);
  const latestResult = latest ? checkLatest(def, latest) : null;
  const findings = markActionable(scan.findings, latestResult?.findings ?? null, {
    isBuiltImage: Boolean(def.baseImage),
    latestNewer: latestResult?.newer ?? false,
    basePackages: latestResult?.basePackages ?? null,
  });
  const actionable = findings.filter((finding) => finding.actionable);

  const provenance = {
    schema: EVIDENCE_SCHEMA,
    target,
    arch,
    gitSha: env.GITHUB_SHA ?? null,
    runId: env.GITHUB_RUN_ID ?? null,
    generatedAt: new Date().toISOString(),
    ref: def.kind === 'image'
      ? { image: def.imageRef, imageId, repoDigests: repoDigests ? repoDigests.split(',').filter(Boolean) : [], baseImage: def.baseImage ?? null }
      : { package: `${def.package}@${def.packageVersion}` },
    recipe: {
      path: def.recipe,
      sha256: def.recipeHash ?? null,
      debianSnapshot: def.debianSnapshot ?? null,
      ...(def.recipeInputs ? { inputs: def.recipeInputs } : {}),
    },
    sbom,
    latest: latestResult ? { ref: latestResult.ref, digest: latestResult.digest, newer: latestResult.newer } : null,
    scan: { grypeVersion: scan.grypeVersion, db: scan.db, dbStatus: dbStatusPath ? readJson(dbStatusPath) : null, counts: scan.counts },
    scope: def.kind === 'npm-pin'
      ? `Inline ${def.package}@${def.packageVersion} npm pin resolved from the registry at scan time; does not cover the eidoverse:render parent or its deno.lock.`
      : 'Every OS package and library in the built image.',
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  writeFileSync(join(outDir, 'findings.json'), `${JSON.stringify({ schema: EVIDENCE_SCHEMA, target, arch, findings }, null, 2)}\n`);
  summarize(renderSummary({ provenance, counts: scan.counts, findings, latest: provenance.latest }));
  if (actionable.length === 0) return 0;
  if (def.baseImage) {
    const remediationSummary = [...new Set(actionable.map((finding) => REMEDIATION_LABELS[finding.remediation] ?? finding.remediation))].join(', ');
    annotate(`::error title=Runtime image security::${actionable.length} actionable High/Critical finding(s) in ${def.imageRef} (${arch}): ${remediationSummary}`);
  } else {
    annotate(`::error title=Runtime image security::${actionable.length} actionable High/Critical finding(s) in ${def.imageRef} (${arch}) are fixed in ${latestResult.digest}: bump the pin`);
  }
  return strict ? 3 : 0;
}

const parseFlags = (argv) => {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const name = argv[i].slice(2);
    if (name === 'strict') flags.strict = true;
    else flags[name] = argv[++i];
  }
  return flags;
};

const summaryWriter = (env) => (text) => {
  process.stdout.write(`${text}\n`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
};

function resolvePullRequestChangedFiles(execGit = execFileSync) {
  try {
    // actions/checkout builds refs/pull/<n>/merge with HEAD^1 = base, HEAD^2 = PR head.
    execGit('git', ['rev-parse', '--verify', '--quiet', 'HEAD^2^{commit}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const out = execGit('git', ['diff', '--name-only', 'HEAD^1...HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    // Fail safe: if we cannot prove which files changed, scan every target.
    return null;
  }
}

export function runCli(argv, env = process.env) {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  if (command === 'plan') {
    const eventName = env.GITHUB_EVENT_NAME ?? '';
    const changedFiles = eventName === 'pull_request' ? resolvePullRequestChangedFiles() : null;
    const matrix = planMatrix({ eventName, changedFiles });
    const grypeDbDay = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const lines = [
      `matrix=${JSON.stringify(matrix)}`,
      `grype_db_day=${grypeDbDay}`,
    ];
    for (const line of lines) {
      process.stdout.write(`${line}\n`);
      if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${line}\n`);
    }
    return 0;
  }
  if (command === 'describe') {
    const target = loadTargets()[rest[0]];
    if (!target) throw new Error(`Unknown target: ${rest[0]}`);
    const out = { TARGET_ID: target.id, TARGET_KIND: target.kind, TARGET_RECIPE: target.recipe, TARGET_IMAGE_REF: target.imageRef ?? '', TARGET_BASE_IMAGE_REF: target.baseImage ?? '', TARGET_LATEST_IMAGE_REF: target.latestImageRef ?? '', TARGET_PACKAGE: target.package ? `${target.package}@${target.packageVersion}` : '', TARGET_RECIPE_SHA256: target.recipeHash ?? '' };
    for (const [key, value] of Object.entries(out)) process.stdout.write(`${key}=${value}\n`);
    return 0;
  }
  if (command === 'build' && rest[0] === 'supercollider') {
    const { SUPERCOLLIDER_RECIPE_DIR, buildSuperColliderBuildArgs } = requireSuperColliderRuntime();
    const { recipeHash } = loadTargets().supercollider;
    const args = buildSuperColliderBuildArgs({
      recipeDir: join(REPO_ROOT, SUPERCOLLIDER_RECIPE_DIR),
      recipeHash,
      cacheFrom: env.PORTOS_SUPERCOLLIDER_BUILDX_CACHE_FROM,
      cacheTo: env.PORTOS_SUPERCOLLIDER_BUILDX_CACHE_TO,
    });
    execFileSync('docker', args, { stdio: 'inherit' });
    return 0;
  }
  if (command === 'build' && rest[0] === 'umbrel') {
    const { recipeHash } = loadTargets().umbrel;
    const args = buildUmbrelBuildArgs({
      repoRoot: REPO_ROOT,
      recipeHash,
      cacheFrom: env.PORTOS_UMBREL_BUILDX_CACHE_FROM,
      cacheTo: env.PORTOS_UMBREL_BUILDX_CACHE_TO,
    });
    execFileSync('docker', args, { stdio: 'inherit' });
    return 0;
  }
  if (command === 'rapier-project') {
    const { package: name, packageVersion } = loadTargets()['eidoverse-rapier'];
    mkdirSync(rest[0], { recursive: true });
    writeFileSync(join(rest[0], 'package.json'), `${JSON.stringify({ name: 'portos-eidoverse-rapier-pin', private: true, version: '0.0.0', dependencies: { [name]: packageVersion } }, null, 2)}\n`);
    return 0;
  }
  if (command === 'verify') {
    return verifyRun({
      target: flags.target,
      arch: flags.arch,
      sbomPath: flags.sbom,
      scanPath: flags.scan,
      outDir: flags.out,
      strict: Boolean(flags.strict),
      dbStatusPath: flags['db-status'] ?? null,
      imageId: flags['image-id'] ?? null,
      repoDigests: flags['repo-digests'] ?? null,
      latest: flags['latest-digests'] ? { repoDigests: flags['latest-digests'], sbomPath: flags['latest-sbom'], scanPath: flags['latest-scan'] } : null,
      env,
      summarize: summaryWriter(env),
    });
  }
  if (command === 'unavailable') {
    mkdirSync(flags.out, { recursive: true });
    const summarize = summaryWriter(env);
    for (const entry of UNAVAILABLE_TARGETS) {
      writeFileSync(join(flags.out, `${entry.id}.unavailable.json`), `${JSON.stringify({ schema: EVIDENCE_SCHEMA, status: 'unavailable', gitSha: env.GITHUB_SHA ?? null, ...entry }, null, 2)}\n`);
      summarize(renderUnavailable(entry));
      process.stdout.write(`::warning title=Runtime image security coverage gap::${entry.id} is unavailable (${entry.owner} owns the input)\n`);
    }
    return 0;
  }
  throw new Error('Usage: runtime-image-security.js plan|describe|build|rapier-project|verify|unavailable');
}

if (isDirectlyInvoked(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ runtime image security: ${error.message}`);
    process.exitCode = 1;
  }
}
