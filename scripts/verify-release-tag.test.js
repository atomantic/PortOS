import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { workflowJobs } from './lib/workflowJobs.js';
import { checkReleaseTag } from './verify-release-tag.js';

const repoRoot = join(import.meta.dirname, '..');
const TAG = 'v1.2.3';
const TESTED_TREE = 'a'.repeat(40);
const MAIN_TREE = 'b'.repeat(40);

// A fake GitHub: refs maps path -> {status, body}; anything absent is unanswerable.
const fakeApi = (routes) => (path) => routes[path] ?? null;
const tagRef = (object) => ({ status: 200, body: { ref: `refs/tags/${TAG}`, object } });
const commitRoute = (sha, tree) => ({ [`git/commits/${sha}`]: { status: 200, body: { tree: { sha: tree } } } });

describe('checkReleaseTag', () => {
  it('lets a missing tag through so the pinned target creates it', () => {
    const api = fakeApi({ [`git/ref/tags/${TAG}`]: { status: 404, body: null } });
    expect(checkReleaseTag({ tag: TAG, headTree: TESTED_TREE, api })).toMatchObject({ ok: true, exists: false });
  });

  it('accepts a lightweight tag on a different commit with the same tree', () => {
    const api = fakeApi({
      [`git/ref/tags/${TAG}`]: tagRef({ type: 'commit', sha: 'mainparent' }),
      ...commitRoute('mainparent', TESTED_TREE),
    });
    expect(checkReleaseTag({ tag: TAG, headTree: TESTED_TREE, api })).toMatchObject({ ok: true, exists: true });
  });

  it('requires the exact merge commit for publication, even when a different commit has the same tree', () => {
    const api = fakeApi({
      [`git/ref/tags/${TAG}`]: tagRef({ type: 'commit', sha: 'same-tree-parent' }),
      ...commitRoute('same-tree-parent', TESTED_TREE),
    });
    expect(checkReleaseTag({ tag: TAG, headTree: TESTED_TREE, headCommit: 'merge-commit', api })).toMatchObject({ ok: false });
    expect(checkReleaseTag({ tag: TAG, headTree: TESTED_TREE, headCommit: 'same-tree-parent', api })).toMatchObject({ ok: true });
  });

  it('peels an annotated tag before comparing trees', () => {
    const api = fakeApi({
      [`git/ref/tags/${TAG}`]: tagRef({ type: 'tag', sha: 'tagobj' }),
      'git/tags/tagobj': { status: 200, body: { object: { type: 'commit', sha: 'c1' } } },
      ...commitRoute('c1', TESTED_TREE),
    });
    expect(checkReleaseTag({ tag: TAG, headTree: TESTED_TREE, api }).ok).toBe(true);
  });

  it('fails a tag that landed on main after it advanced (different tree)', () => {
    const api = fakeApi({
      [`git/ref/tags/${TAG}`]: tagRef({ type: 'commit', sha: 'maintip' }),
      ...commitRoute('maintip', MAIN_TREE),
    });
    const result = checkReleaseTag({ tag: TAG, headTree: TESTED_TREE, api });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not the verified release tree');
  });

  it.each([
    ['the tag lookup is unavailable', {}],
    ['the tag lookup is a server error', { [`git/ref/tags/${TAG}`]: { status: 500, body: null } }],
    ['the answer is for a different ref', { [`git/ref/tags/${TAG}`]: { status: 200, body: { ref: 'refs/tags/v1.2.30', object: { type: 'commit', sha: 'x' } } } }],
    ['the tag points at a tree', { [`git/ref/tags/${TAG}`]: tagRef({ type: 'tree', sha: 'x' }) }],
    ['the commit cannot be read', { [`git/ref/tags/${TAG}`]: tagRef({ type: 'commit', sha: 'x' }) }],
    ['the annotated tag cannot be read', { [`git/ref/tags/${TAG}`]: tagRef({ type: 'tag', sha: 'x' }) }],
  ])('fails closed when %s', (_name, routes) => {
    expect(checkReleaseTag({ tag: TAG, headTree: TESTED_TREE, api: fakeApi(routes) }).ok).toBe(false);
  });

  it('fails closed when the release tree is unknown, before asking GitHub', () => {
    const api = () => { throw new Error('should not be called'); };
    expect(checkReleaseTag({ tag: TAG, headTree: null, api }).ok).toBe(false);
  });
});

describe('release.yml publication contract', () => {
  const yaml = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const jobs = workflowJobs(yaml);
  const { version, 'full-ci': fullCi, release } = jobs;

  it('publishes only version bumps on main and short-circuits completed publication', () => {
    expect(yaml).toMatch(/push:\n +branches: \[main\]\n +paths: \[package.json\]\n +workflow_dispatch:/);
    expect(jobs['verify-ci']).toBeUndefined();
    expect(version).toContain('node scripts/release-version-change.js');
    expect(version).toMatch(/GITHUB_EVENT_NAME: \$\{\{ github\.event_name \}\}[\s\S]*?node scripts\/release-version-change\.js/);
    expect(version).toContain('REQUIRE_TAG:');
    expect(version).toContain('node scripts/verify-ci-status.js');
    expect(version).toMatch(/permissions:\n +contents: read\n +checks: read/);
    for (const job of [fullCi, release]) {
      expect(job).toContain("needs.version.outputs.version != ''");
      expect(job).toContain("needs.version.outputs.published != 'true'");
    }
    expect(fullCi).toContain("needs.version.result == 'success'");
    expect(fullCi).toContain("needs.version.outputs.verified != 'true'");
  });

  it('guards workflow_dispatch to refs/heads/main before checkout', () => {
    const guardMatch = version.match(/if: github\.event_name == 'workflow_dispatch' && github\.ref != 'refs\/heads\/main'[\s\S]*?exit 1/);
    const checkoutIdx = version.indexOf('uses: actions/checkout@');
    expect(guardMatch).not.toBeNull();
    expect(guardMatch.index).toBeLessThan(checkoutIdx);
  });

  it('fails fast before checkout on CI failure and unshallows only when RELEASE.md is missing', () => {
    const reportIdx = release.indexOf('- name: Report release failure on CI failure');
    const checkoutIdx = release.indexOf('uses: actions/checkout@');
    const setupNodeIdx = release.indexOf('uses: actions/setup-node@');
    expect(reportIdx).toBeGreaterThan(-1);
    expect(reportIdx).toBeLessThan(checkoutIdx);
    expect(checkoutIdx).toBeLessThan(setupNodeIdx);
    expect(release).toMatch(/fetch-depth: 2/);
    expect(release).not.toMatch(/fetch-depth: 0/);
    expect(release).toContain('git fetch --unshallow --tags');
  });

  it('creates a new tag at the triggering SHA, never the default branch', () => {
    expect(release).toMatch(/TARGET_SHA: \$\{\{ github\.sha \}\}[\s\S]*?gh release create "\$RELEASE_TAG"[\s\S]*?--target "\$TARGET_SHA"/);
  });

  it('publishes with the preinstalled gh CLI and no third-party release action', () => {
    expect(yaml).not.toMatch(/softprops\/action-gh-release/);
    expect(release).toMatch(/gh release create "\$RELEASE_TAG"[\s\S]*?--title "\$RELEASE_TITLE"[\s\S]*?--notes-file "\$BODY_FILE"/);
    expect(release).not.toMatch(/--draft|--prerelease|--verify-tag/);
  });

  it('publishes the single RELEASE.md and never archives or renames notes', () => {
    expect(release).toContain('.changelog/RELEASE.md');
    expect(yaml).not.toMatch(/\.changelog\/v|\.x\.md|Archive changelog|git mv/);
  });

  it('uses separate source and rendered notes files to avoid a duplicate GitHub title', () => {
    expect(release).toContain('node scripts/release-title.js "$VERSION" "$SOURCE_FILE" "$BODY_FILE"');
    expect(release).toContain('--notes-file "$BODY_FILE"');
  });

  it('checks an existing tag before the release can be created', () => {
    const check = release.indexOf('node scripts/verify-release-tag.js');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(release.indexOf('gh release create'));
  });

  it('uses the shared fail-closed release check in both version and release jobs', () => {
    const publishedStart = version.indexOf('- name: Check for a published release');
    const publishedNext = version.indexOf('- name: Verify an already published release targets this commit');
    expect(publishedStart).toBeGreaterThan(-1);
    expect(publishedNext).toBeGreaterThan(publishedStart);
    const publishedCheck = version.slice(publishedStart, publishedNext);

    expect(publishedCheck).toContain('id: published');
    expect(publishedCheck).toContain("if: steps.version.outputs.version != ''");
    expect(publishedCheck).toMatch(/GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
    expect(publishedCheck).toMatch(/RELEASE_TAG: v\$\{\{ steps\.version\.outputs\.version \}\}/);
    expect(publishedCheck).toContain('run: node scripts/check-published-release.js');
    expect(publishedCheck).not.toContain('gh release view');

    const checkStart = release.indexOf('- name: Check if release exists');
    const nextStep = release.indexOf('- name: Verify existing release tag matches this commit');
    expect(checkStart).toBeGreaterThan(-1);
    expect(nextStep).toBeGreaterThan(checkStart);
    const releaseCheck = release.slice(checkStart, nextStep);

    expect(releaseCheck).toContain('id: release-check');
    expect(releaseCheck).toMatch(/GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
    expect(releaseCheck).toMatch(/RELEASE_TAG: v\$\{\{ needs\.version\.outputs\.version \}\}/);
    expect(releaseCheck).toContain('run: node scripts/check-published-release.js');
    expect(releaseCheck).not.toContain('gh release view');
  });

  it('re-checks the tag and grants write access only to the publishing job', () => {
    expect(release.lastIndexOf('node scripts/verify-release-tag.js')).toBeGreaterThan(release.indexOf('gh release create'));
    expect(yaml).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(release).toMatch(/permissions:\n +contents: write/);
    expect(yaml.match(/contents: write/g)).toHaveLength(1);
    expect(yaml).not.toMatch(/--force|git push[^\n]*\btag\b|git tag /);
  });

  it('packages a deterministic archive with pipefail, attests provenance before publishing, and attaches both assets', () => {
    const packageIdx = release.indexOf('- name: Package release archive and checksums');
    const attestIdx = release.indexOf('- name: Attest build provenance');
    const createIdx = release.indexOf('- name: Create Release');
    expect(packageIdx).toBeGreaterThan(-1);
    expect(attestIdx).toBeGreaterThan(packageIdx);
    expect(createIdx).toBeGreaterThan(attestIdx);

    const packageStep = release.slice(packageIdx, attestIdx);
    const pipefailIdx = packageStep.indexOf('set -euo pipefail');
    const archiveIdx = packageStep.indexOf('git archive --format=tar --prefix="portos-${RELEASE_TAG}/" "$TARGET_SHA"');
    expect(pipefailIdx).toBeGreaterThan(-1);
    expect(archiveIdx).toBeGreaterThan(pipefailIdx);

    expect(packageStep).toContain('gzip -n > "$DIST_DIR/$ARCHIVE_NAME"');
    expect(packageStep).toContain('sha256sum "$ARCHIVE_NAME" > SHA256SUMS');
    expect(packageStep).toContain('sha256sum -c SHA256SUMS');
    expect(release).toMatch(/gh release create "\$RELEASE_TAG"\s*\\\s*\n\s*"\$ARCHIVE_PATH"\s*\\\s*\n\s*"\$CHECKSUMS_PATH"/);
    expect(release).toMatch(/uses: actions\/attest-build-provenance@[a-f0-9]{40} # v\d+\.\d+\.\d+/);
    expect(release).toContain('${{ steps.package.outputs.archive_path }}');
    expect(release).toContain('${{ steps.package.outputs.checksums_path }}');
  });
});
