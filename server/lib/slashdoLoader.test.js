import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

const { fixtureRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { fixtureRoot: mkdtempSync(join(tmpdir(), 'slashdo-loader-')) };
});
vi.mock('./paths.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, slashdoResolved: `${fixtureRoot}/resolved` } };
});
import { loadSlashdoLib, loadSlashdoFile, loadSlashdoBundle, writeResolvedSlashdoBody, managedClaudeSlashdoArgs, stageSlashdoDelegateIndex } from './slashdoLoader.js';
import { requireSlashdoSubmoduleInCi } from './testHelper.js';

const source = join(import.meta.dirname, '../../lib/slashdo/src');
const hasSubmodule = existsSync(join(source, 'transformer.js'));
requireSlashdoSubmoduleInCi(hasSubmodule);
const fixtureOptions = { slashdoDir: fixtureRoot };
const write = (path, body) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
};
beforeAll(() => {
  // The upstream renderer has its own fixture matrix. These exercise the real
  // PortOS adapter and staging boundary when the bundled submodule is available.
  if (hasSubmodule) cpSync(source, join(fixtureRoot, 'src'), { recursive: true });
});
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

describe.skipIf(!hasSubmodule)('slashdo rendering adapter', () => {
  it('keeps command/lib eager consumers self-contained and resolves host capabilities', async () => {
    const lib = 'run "$PROMPT" $& $`tail\n<!-- if:teams -->IN_PROCESS<!-- else -->SUBPROCESS<!-- /if:teams -->';
    write(join(fixtureRoot, 'lib/example.md'), lib);
    write(join(fixtureRoot, 'commands/do/example.md'), '---\ndescription: Example\n---\n!`cat ~/.claude/lib/example.md`');
    const body = await loadSlashdoFile('example', { ...fixtureOptions, stripFrontmatter: true });
    expect(body).toContain('run "$PROMPT" $& $`tail');
    expect(body).toContain('SUBPROCESS');
    expect(body).not.toContain('IN_PROCESS');
    expect(body).not.toContain('description:');
    expect(await loadSlashdoLib('example', { ...fixtureOptions, teams: true })).toContain('IN_PROCESS');
    expect(await loadSlashdoLib('example', fixtureOptions)).toContain('SUBPROCESS');
  });

  it('keeps command and library caches scoped to their slashdo roots', async () => {
    const bundledHelp = await loadSlashdoFile('help');
    const bundledRecipe = await loadSlashdoLib('model-tiers');
    expect(bundledHelp).toBeTruthy();
    expect(bundledRecipe).toBeTruthy();

    write(join(fixtureRoot, 'commands/do/help.md'), 'Fixture help');
    write(join(fixtureRoot, 'lib/model-tiers.md'), 'Fixture model tiers');
    expect(await loadSlashdoFile('help', fixtureOptions)).toBe('Fixture help');
    expect(await loadSlashdoLib('model-tiers', fixtureOptions)).toBe('Fixture model tiers');
    expect(await loadSlashdoFile('help')).toBe(bundledHelp);
    expect(await loadSlashdoLib('model-tiers')).toBe(bundledRecipe);
  });

  it('renders the bundled scoped review without rejecting it or enabling public edits', async () => {
    const { buildReviewLoopFollowUpSection } = await import('../services/promptSections/reviewLifecycle.js');
    const root = join(import.meta.dirname, '../../lib/slashdo/');
    cpSync(join(root, 'lib'), join(fixtureRoot, 'lib'), { recursive: true });
    const recipe = readFileSync(new URL('../../lib/slashdo/lib/local-agent-review-loop.md', import.meta.url), 'utf8');
    write(join(fixtureRoot, 'lib/scoped-review.md'), recipe);
    const body = await loadSlashdoLib('scoped-review', fixtureOptions);
    const prompt = buildReviewLoopFollowUpSection(
      { reviewLoopReviewers: ['claude', 'antigravity', 'codex'], reviewLoopReviewerApplies: true },
      { localOnly: true, baseBranch: 'main', localAgentLoopBody: body },
    );

    expect(prompt).not.toContain('entire recipe was rejected');
    expect(prompt).toContain('--tools "Read,Glob,Grep" --allowedTools "Read,Glob,Grep"');
    expect(prompt).toContain('--strict-mcp-config');
    expect(prompt).toContain('disableAllHooks');
    expect(prompt).toMatch(/Inlining a\s+diff alone is not tool isolation/);
    expect(prompt).toContain('--sandbox read-only review --base');
    expect(prompt).not.toContain('--sandbox workspace-write');
    expect(prompt).not.toContain('--sandbox danger-full-access');
    expect(prompt).not.toContain('agy --dangerously');
    expect(prompt).toContain('Reviewer applies (off)');
  });

  it('delivers documented release topology and publication ownership through the staged bundle', async () => {
    const root = join(import.meta.dirname, '../../lib/slashdo/');
    cpSync(join(root, 'lib'), join(fixtureRoot, 'lib'), { recursive: true });
    write(join(fixtureRoot, 'commands/do/release.md'), readFileSync(join(root, 'commands/do/release.md'), 'utf8'));
    const bundle = await loadSlashdoBundle('release', { ...fixtureOptions, stripFrontmatter: true });
    const staged = await writeResolvedSlashdoBody('release', bundle.body, { files: bundle.files });
    const body = readFileSync(staged, 'utf8');
    expect(body.indexOf('## Select the Project Release Procedure')).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('## Select the Project Release Procedure')).toBeLessThan(body.indexOf('## Detect Release Workflow'));
    expect(body).toContain('temporary `release/vX.Y.Z` branch into `main`');
    // The documented-delivery procedure is a deferred read, staged beside the entrypoint.
    const delivery = readFileSync(join(dirname(staged), 'lib/release-documented.md'), 'utf8').replace(/\s+/g, ' ');
    expect(delivery).toContain('When automation creates the tag or release, wait for it; do not pre-create its tag');
    expect(body).toContain('wins over the generic promotion recipe below');
    expect(body).toContain('`~opt` exclusion');
    expect(body).toContain('`capped` vs `guardrail`');
    expect(body).toContain('apply its verdict as-is');
    expect(readFileSync(join(dirname(staged), 'lib/local-cli-runner.sh'), 'utf8')).toContain('launch');
  });

  it('keeps inline reviewer recipes limited to explicit reads', async () => {
    write(join(fixtureRoot, 'lib/recipe.md'), 'Recipe\n!read lib/required.md\nSee `lib/unrelated.md`.');
    write(join(fixtureRoot, 'lib/required.md'), 'Required verification');
    write(join(fixtureRoot, 'lib/unrelated.md'), 'Unrelated reviewer workflow');
    const body = await loadSlashdoLib('recipe', fixtureOptions);
    expect(body).toContain('Required verification');
    expect(body).not.toContain('Unrelated reviewer workflow');
    expect(body).not.toContain('!read');
  });

  it('stages deferred phase reads and keeps different reviewer bundles independent', async () => {
    write(join(fixtureRoot, 'commands/do/phases.md'), '# Workflow\n!read lib/audit.md\n!read lib/local-agent-review-loop.md');
    write(join(fixtureRoot, 'lib/audit.md'), 'Required audit phase\n!read lib/verify.md');
    write(join(fixtureRoot, 'lib/verify.md'), 'Required verification');
    write(join(fixtureRoot, 'lib/local-agent-review-loop.md'), 'Required local review');
    const full = await loadSlashdoBundle('phases', fixtureOptions);
    const pruned = await loadSlashdoBundle('phases', { ...fixtureOptions, skipIncludes: ['local-agent-review-loop'] });
    const fullPath = await writeResolvedSlashdoBody('phases', full.body, { files: full.files });
    const prunedPath = await writeResolvedSlashdoBody('phases', pruned.body, { files: pruned.files });
    expect(fullPath).not.toBe(prunedPath);
    expect(readFileSync(fullPath, 'utf8')).toContain('lib/audit.md');
    expect(readFileSync(join(dirname(fullPath), 'lib/audit.md'), 'utf8')).toContain('./verify.md');
    expect(readFileSync(join(dirname(fullPath), 'lib/verify.md'), 'utf8')).toContain('Required verification');
    expect(pruned.files).not.toHaveProperty('local-agent-review-loop.md');
    expect(full.files).toHaveProperty('local-agent-review-loop.md');
    const eager = await loadSlashdoFile('phases', fixtureOptions);
    expect(eager).toContain('Required verification');
    expect(eager).toContain('Required local review');
    expect(eager).not.toContain('!read');
  });

  it('resolves root and nested shell references without changing staged executable bytes', async () => {
    const script = '#!/usr/bin/env bash\nprintf "synthetic fixture\\n"\n';
    write(join(fixtureRoot, 'lib/fixture-runner.sh'), script);
    write(join(fixtureRoot, 'lib/native-helper.md'), 'Run `bash ~/.claude/lib/fixture-runner.sh`; leave `lib/not-shipped.sh` as an example.');
    write(join(fixtureRoot, 'commands/do/native-test.md'), 'Run `bash ~/.claude/lib/fixture-runner.sh`.\n!read lib/native-helper.md');
    const bundle = await loadSlashdoBundle('native-test', fixtureOptions);
    const staged = await writeResolvedSlashdoBody('native-test', bundle.body, { files: bundle.files });
    const nested = join(dirname(staged), 'lib/native-helper.md');
    const rootRef = readFileSync(staged, 'utf8').match(/bash (lib\/fixture-runner\.sh)/)[1];
    const nestedRef = readFileSync(nested, 'utf8').match(/bash (\.\/fixture-runner\.sh)/)[1];
    expect(join(dirname(staged), rootRef)).toBe(join(dirname(nested), nestedRef));
    expect(readFileSync(join(dirname(nested), nestedRef), 'utf8')).toBe(script);
    expect(readFileSync(nested, 'utf8')).toContain('lib/not-shipped.sh');
  });

  it.each(['next', 'pr', 'better-swift'])('stages the real native lane and existing runner for %s', async (command) => {
    const root = join(import.meta.dirname, '../../lib/slashdo');
    const bundle = await loadSlashdoBundle(command, { stripFrontmatter: true });
    const staged = await writeResolvedSlashdoBody(command, bundle.body, { files: bundle.files });
    const docPath = join(dirname(staged), 'lib/native-xcode.md');
    const doc = readFileSync(docPath, 'utf8');
    const helperRef = doc.match(/bash (\.\/native-xcode\.sh)/)[1];
    expect(readFileSync(join(dirname(docPath), helperRef), 'utf8')).toBe(readFileSync(join(root, 'lib/native-xcode.sh'), 'utf8'));
    expect(existsSync(join(dirname(docPath), 'lib/native-xcode.sh'))).toBe(false);
    const reviewDocPath = join(dirname(staged), 'lib/local-cli-runner.md');
    const reviewRef = readFileSync(reviewDocPath, 'utf8').match(/bash (\.\/local-cli-runner\.sh)/)[1];
    expect(readFileSync(join(dirname(reviewDocPath), reviewRef), 'utf8')).toBe(readFileSync(join(root, 'lib/local-cli-runner.sh'), 'utf8'));
  });

  it.each(['next', 'pr', 'better-swift'])('delivers the transitive pinned helper override for %s and blocks eager fallback', async (command) => {
    const { applySlashdoInvocation } = await import('../services/promptSections/slashdo.js');
    const task = { description: 'Synthetic Swift validation', metadata: { slashdoCommand: command, slashdoArgs: '--review-with none' } };
    const staged = await applySlashdoInvocation(task, { providerId: 'codex', hasFileTools: true });
    const helper = staged.description.match(/use the pinned helper at `([^`]+native-xcode\.sh)`/)[1];
    expect(readFileSync(helper, 'utf8')).toBe(readFileSync(join(import.meta.dirname, '../../lib/slashdo/lib/native-xcode.sh'), 'utf8'));
    expect(staged.description).toContain('SLASHDO_NATIVE_XCODE');
    expect(staged.description).toContain('Preserve the complete repository validation gate');
    const eager = await applySlashdoInvocation(task, { providerId: 'codex', hasFileTools: false });
    expect(eager.description).toContain('report native validation blocked');
    expect(eager.description).not.toContain('use the pinned helper at `');
    const unrelated = await applySlashdoInvocation({ ...task, metadata: { ...task.metadata, slashdoCommand: 'help' } }, { providerId: 'codex', hasFileTools: true });
    expect(unrelated.description).not.toContain('SLASHDO_NATIVE_XCODE');
  });

  it('distinguishes absent commands from missing required dependencies', async () => {
    expect(await loadSlashdoFile('no-such-command', fixtureOptions)).toBeNull();
    write(join(fixtureRoot, 'commands/do/broken.md'), '!read lib/no-such-library.md');
    await expect(loadSlashdoBundle('broken', fixtureOptions)).rejects.toThrow();
  });
});

describe('immutable slashdo staging', () => {
  it('addresses the entire bundle by content, preserving earlier dispatched procedures', async () => {
    const body = 'Read lib/review.md';
    const oldPath = await writeResolvedSlashdoBody('review', body, { files: { 'review.md': 'Original review' } });
    const newPath = await writeResolvedSlashdoBody('review', body, { files: { 'review.md': 'Updated review' } });
    expect(newPath).not.toBe(oldPath);
    expect(readFileSync(join(dirname(oldPath), 'lib/review.md'), 'utf8')).toBe('Original review');
    expect(readFileSync(join(dirname(newPath), 'lib/review.md'), 'utf8')).toBe('Updated review');
    expect(await writeResolvedSlashdoBody('review', body, { files: { 'review.md': 'Updated review' } })).toBe(newPath);
  });

  it('rejects unsafe output paths before writing the entrypoint', async () => {
    expect(await writeResolvedSlashdoBody('../outside', 'Body')).toBeNull();
    await expect(writeResolvedSlashdoBody('review', 'Body', { files: { '../outside.md': 'Outside' } })).rejects.toThrow('Invalid slashdo supporting file');
    await expect(writeResolvedSlashdoBody('review', 'Body', { files: { 'invalid.md': null } })).rejects.toThrow('Invalid slashdo supporting file');
    expect(existsSync(join(fixtureRoot, 'outside.md'))).toBe(false);
  });
});


describe('managedClaudeSlashdoArgs', () => {
  it('hides only unconfigured bundled slashdo commands from model discovery while preserving manual invocation', async () => {
    const root = join(fixtureRoot, 'managed-visibility');
    const configDir = join(root, 'config');
    const workspaceDir = join(root, 'workspace');
    write(join(root, 'commands/do/pr.md'), 'PR');
    write(join(root, 'commands/do/review.md'), 'Review');
    write(join(root, 'commands/do/next.md'), 'Next');
    write(join(configDir, 'settings.json'), JSON.stringify({ skillOverrides: { 'do:review': 'off', unrelated: 'on' } }));
    write(join(workspaceDir, '.claude/settings.local.json'), JSON.stringify({ skillOverrides: { 'do:next': 'on' } }));
    const original = ['--permission-mode', 'acceptEdits'];
    const args = await managedClaudeSlashdoArgs(original, { slashdoDir: root, configDir, workspaceDir });
    expect(args.slice(0, 3)).toEqual([...original, '--settings']);
    expect(JSON.parse(args[3])).toEqual({ skillOverrides: { 'do:pr': 'user-invocable-only' } });
    expect(original).toEqual(['--permission-mode', 'acceptEdits']);
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).skillOverrides['do:review']).toBe('off');
  });

  it.each([['--settings', 'custom.json'], ['--settings={"permissions":{}}'], ['--bare'], ['--disable-slash-commands']])(
    'does not replace an explicit or isolated launch configuration %s', async (...args) => {
      // Vitest passes each row as arguments.
      expect(await managedClaudeSlashdoArgs(args, { slashdoDir: fixtureRoot })).toBe(args);
    },
  );

  it('leaves launch arguments alone if the bundle directory is unavailable', async () => {
    const args = ['--permission-mode', 'default'];
    expect(await managedClaudeSlashdoArgs(args, { slashdoDir: join(fixtureRoot, 'nonexistent') })).toBe(args);
  });
});


describe.skipIf(!hasSubmodule)('stageSlashdoDelegateIndex', () => {
  it('stages real bundled next and its PR delegate without reading installed user workflows', async () => {
    const indexPath = await stageSlashdoDelegateIndex('next');
    const manifest = readFileSync(indexPath, 'utf8');
    const prPath = manifest.match(/\/do:pr: `([^`]+)`/)[1];
    const command = readFileSync(prPath, 'utf8');
    expect(command).toContain('Local Code Review');
    expect(manifest).not.toContain('Local Code Review');
    expect(manifest).toContain('set SLASHDO_NATIVE_XCODE to its resolved absolute path');
    expect(manifest).toContain('report native validation blocked');
  });

  it('pins the referenced command closure once, guards cycles and keeps procedure bodies out of the index', async () => {
    write(join(fixtureRoot, 'commands/do/delegate-root.md'), 'Delegate to /do:delegate-child, not /do:unknown.');
    write(join(fixtureRoot, 'commands/do/delegate-child.md'), 'Follow ~/.claude/commands/do/delegate-leaf.md; CHILD PROCEDURE.');
    write(join(fixtureRoot, 'commands/do/delegate-leaf.md'), 'Do not rerun /do:delegate-root. LEAF PROCEDURE.');
    const first = await stageSlashdoDelegateIndex('delegate-root', fixtureOptions);
    const index = readFileSync(first, 'utf8');
    expect(index).toContain('/do:delegate-child:');
    expect(index).toContain('/do:delegate-leaf:');
    expect(index).not.toContain('/do:delegate-root:');
    expect(index).not.toContain('/do:unknown');
    expect(index).not.toContain('CHILD PROCEDURE');
    const childPath = index.match(/delegate-child: `([^`]+)`/)[1];
    expect(readFileSync(childPath, 'utf8')).toContain('CHILD PROCEDURE');
    expect(await stageSlashdoDelegateIndex('delegate-root', fixtureOptions)).toBe(first);
  });
});
