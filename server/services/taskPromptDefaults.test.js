import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { DEFAULT_TASK_PROMPTS, PROMPT_VERSIONS, REFERENCE_WATCH_AUDITED_VERSION, promptMatchesShippedDefault } from './taskPromptDefaults.js';
import { UNPERSISTED_PROMPT_KEYS } from './taskPromptDefaults/versions.js';
import {
  buildPromptIntegritySnapshot,
  hashPromptBody,
  readPromptIntegritySnapshot,
} from './taskPromptDefaults/integrityHash.js';
import { reconcileStoredPrompt } from './taskPromptDefaults/storedPrompt.js';
import { composeClaimIssuePrompt } from './taskPromptDefaults/prompts.js';
import { RETIRED_CONSOLE_ERRORS_PROMPT } from './taskPromptDefaults/retiredPromptFixtures.js';
import { ACTIVE_AUDIT_DOMAIN_IDS, AUDIT_DOMAIN_ALIASES } from '../lib/auditDomains.js';
import { EPIC_DECOMPOSED_LABEL } from './perpetualWork.js';

// Hash snapshot of every exported prompt body and version. This pins the
// cross-install prompt-upgrade contract (see AGENTS.md "Distribution model"):
// a refactor of the taskPromptDefaults/ split cannot silently alter a prompt
// byte, and an INTENTIONAL prompt change forces the author through this file —
// where the rule is: edit the body, then run
//
//   node scripts/regen-prompt-integrity-snapshot.js
//
// which bumps the snapshot's version for that key and retires the outgoing
// default's hash onto its PREVIOUS_DEFAULT_PROMPTS history.
// Prompt bodies embed the install's API origin, so hashing normalizes it to a
// placeholder first — see taskPromptDefaults/integrityHash.js, which this test,
// that tool and promptMatchesShippedDefault all share so they can't drift apart.
const SNAPSHOT = readPromptIntegritySnapshot();
// The history is not derivable from source (only its hashes are in the tree),
// so the build is checked against the three sections the source owns.
const { PREVIOUS_DEFAULT_PROMPTS: _retiredHashes, ...SOURCE_SECTIONS } = SNAPSHOT;

// A fresh import of the data leaf under a stubbed API origin. The afterEach
// below unstubs and resets; the origin assertion guards the guard — if the stub
// stopped taking effect, a case would pass vacuously on the ambient environment.
const importDefaultsUnder = async (env, expectedOrigin) => {
  vi.resetModules();
  Object.entries(env).forEach(([key, value]) => vi.stubEnv(key, value));
  const [fresh, { PORTOS_API_URL }] = await Promise.all([
    import('./taskPromptDefaults.js'),
    import('../lib/portosUrls.js'),
  ]);
  expect(PORTOS_API_URL).toBe(expectedOrigin);
  return { fresh, PORTOS_API_URL };
};

// Wording is pinned by the snapshot hashes, so no test here quotes a prompt
// sentence unless code parses it. What remains are safety, placeholder,
// history and assembly checks.
describe('taskPromptDefaults integrity snapshot', () => {
  it('security audits keep delegated authority generic', () => {
    expect(DEFAULT_TASK_PROMPTS.security).not.toContain('PORTOS_API_TOKEN');
  });

  it('moves retired audit hashes onto their active domain and removes executable snapshot keys', () => {
    for (const [id, domain] of Object.entries(AUDIT_DOMAIN_ALIASES)) {
      expect(DEFAULT_TASK_PROMPTS, id).not.toHaveProperty(id);
      expect(SNAPSHOT.DEFAULT_TASK_PROMPTS, id).not.toHaveProperty(id);
      expect(SNAPSHOT.PROMPT_VERSIONS, id).not.toHaveProperty(id);
      expect(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS[domain].length, id).toBeGreaterThan(0);
    }
    expect(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS).not.toHaveProperty('react-lifecycle');
    expect(promptMatchesShippedDefault(RETIRED_CONSOLE_ERRORS_PROMPT, 'ui-runtime-bugs')).toBe(true);
  });

  it('keeps the release prompt history under the renamed do-release key', () => {
    // The outgoing release-check default must stay recognizable as shipped,
    // or migration 417 would move an uncustomized prompt that never upgrades.
    expect(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS['do-release']).toContain('cd936b9a4fb76273b36ec54c3ed6d5ba');
    expect(SNAPSHOT.DEFAULT_TASK_PROMPTS).not.toHaveProperty('release-check');
    expect(SNAPSHOT.PROMPT_VERSIONS).not.toHaveProperty('release-check');
    expect(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS).not.toHaveProperty('release-check');
  });

  it.each(ACTIVE_AUDIT_DOMAIN_IDS)('ships the active %s prompt and preserves operator pins', (type) => {
    const prompt = DEFAULT_TASK_PROMPTS[type];
    expect(prompt).toContain('{appName}');
    expect(prompt).toContain('{modeInstructions}');
    expect(reconcileStoredPrompt({}, type)).toMatchObject({ prompt, promptVersion: PROMPT_VERSIONS[type] });
    expect(reconcileStoredPrompt({ prompt: 'My audit instructions', promptVersion: PROMPT_VERSIONS[type] - 1,
      promptCustomized: true, promptSource: 'user' }, type)).toMatchObject({
      prompt: 'My audit instructions', promptCustomized: true, changed: false,
    });
  });

  it.each(['plan-task', 'plan-task-claim', 'claim-issue'])('%s merges only the verified head and leaves branch deletion to PortOS', (key) => {
    const prompt = DEFAULT_TASK_PROMPTS[key];
    expect(prompt).not.toMatch(/^\s*gh pr merge[^\n]*--auto/m);
    expect(prompt).not.toContain('--delete-branch');
  });

  it('claim-issue-gitlab leaves source branch deletion to PortOS', () => {
    expect(DEFAULT_TASK_PROMPTS['claim-issue-gitlab']).not.toContain('--remove-source-branch');
  });

  it.each(['plan-task', 'plan-task-claim', 'claim-issue', 'claim-issue-gitlab', 'claim-issue-jira', 'branch-cleanup'])(
    '%s never overrides preservation with legacy shell teardown', key => {
      const prompt = DEFAULT_TASK_PROMPTS[key];
      expect(prompt).not.toContain('git worktree remove');
      expect(prompt).not.toContain('git branch -d');
      expect(prompt).not.toContain('git push origin --delete');
      expect(prompt).not.toContain('--remove-source-branch');
    },
  );

  it('pr-reviewer-review never applies a submitted patch', () => {
    expect(DEFAULT_TASK_PROMPTS['pr-reviewer-review']).not.toContain('git apply');
  });

  // An epic split files issues under the owner's account, which the default
  // `self` author filter then queues as the owner's own work, so the
  // tool-enabled session must not read a public comment thread while planning it.
  it.each(['claim-issue', 'claim-issue-gitlab'])('%s decomposes an epic without reading its public comment thread', (key) => {
    const current = DEFAULT_TASK_PROMPTS[key];
    const phase1b = current.slice(current.indexOf('## Phase 1b'), current.indexOf('## Phase 2'));

    expect(phase1b).toContain('issue view "${EPIC}"');
    expect(phase1b).not.toMatch(/issue view "\$\{EPIC\}" --comments/);
  });

  // claimOnDemand.js#DYNAMIC_CLAIM_HEADINGS matches this marker to defer the shipped review phase.
  it.each(['plan-task-claim', 'claim-issue', 'claim-issue-gitlab', 'claim-issue-jira'])('%s carries the review-publication marker', (key) => {
    expect(DEFAULT_TASK_PROMPTS[key]).toContain('**Required-review publication rule:**');
  });

  // planIds.js parses these PLAN.md markers and the `[slug]` checkbox form.
  it('names the PLAN.md markers in the form planIds.js parses', () => {
    for (const key of ['plan-task', 'plan-task-claim']) {
      expect(DEFAULT_TASK_PROMPTS[key], key).toContain('<!-- NEEDS_INPUT -->');
      expect(DEFAULT_TASK_PROMPTS[key], key).toContain('> ⚠️ DRIFT:');
    }
    expect(DEFAULT_TASK_PROMPTS['code-reviewer-implement']).toContain('- [ ] [<slug>] <description>');
  });

  // perpetualWork.js#isActionableIssue reads these labels to stop re-picking an issue.
  it.each([
    ['claim-issue', 'gh issue edit "${NUM}" --add-label needs-input'],
    ['claim-issue-gitlab', 'glab issue update "${NUM}" --label needs-input'],
    ['claim-issue-jira', EPIC_DECOMPOSED_LABEL],
    ['claim-issue', EPIC_DECOMPOSED_LABEL],
    ['claim-issue-gitlab', EPIC_DECOMPOSED_LABEL],
  ])('%s stamps %s for the work detector', (key, marker) => {
    expect(DEFAULT_TASK_PROMPTS[key]).toContain(marker);
  });

  // blockedIssueReconcile.js parses the `Blocked by` line to unblock the epic later.
  it.each(['claim-issue', 'claim-issue-gitlab', 'claim-issue-jira'])('%s parks a busy epic with a Blocked by line', (key) => {
    const current = DEFAULT_TASK_PROMPTS[key];
    expect(current.slice(current.indexOf('## Phase 1b'), current.indexOf('## Phase 2'))).toContain('Blocked by');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('DEFAULT_TASK_PROMPTS bodies match the snapshot hashes exactly', () => {
    const actual = Object.fromEntries(
      Object.entries(DEFAULT_TASK_PROMPTS).map(([k, v]) => [k, hashPromptBody(v)]),
    );
    expect(
      actual,
      'A prompt default changed without regenerating the snapshot; run `node scripts/regen-prompt-integrity-snapshot.js` (it bumps the version and retires the old hash)',
    ).toEqual(SNAPSHOT.DEFAULT_TASK_PROMPTS);
  });

  // The snapshot pins prompt BYTES, not the machine that generated it. Hashing
  // used to normalize only the runtime PORTOS_API_URL, so the historical bodies
  // that hardcode the legacy `http://localhost:5555` origin only matched on an
  // install whose own API origin happened to equal it. Anywhere else — a custom
  // PORTOS_HOST, or merely a shell with PORT set, as inside a CoS agent — five
  // untouched bodies hashed differently and this suite failed while nothing had
  // drifted (issue #3359).
  it.each([
    // PORTOS_API_URL cleared so the origin is derived from host/port — and so
    // the expectation can't inherit whatever the ambient environment sets,
    // which is the very bug under test.
    [
      { PORTOS_API_URL: undefined, PORTOS_HOST: 'portos.example.test', PORT: '5558' },
      'http://portos.example.test:5558',
    ],
    // An origin that is a PREFIX of the legacy literal (port 80). Normalizing
    // the shorter one first would rewrite `http://localhost:5555` into
    // `{{PORTOS_API_URL}}:5555`, which the legacy pass can no longer match.
    [{ PORTOS_API_URL: 'http://localhost' }, 'http://localhost'],
    [{ PORTOS_API_URL: 'https://portos.example.test:8443' }, 'https://portos.example.test:8443'],
  ])('reproduces the snapshot on an install whose API origin is %j', async (env, expectedOrigin) => {
    const { fresh, PORTOS_API_URL } = await importDefaultsUnder(env, expectedOrigin);
    expect(buildPromptIntegritySnapshot(fresh, PORTOS_API_URL)).toEqual(SOURCE_SECTIONS);
  });

  it('REFERENCE_WATCH_AUDITED_VERSION matches the snapshot', () => {
    expect(REFERENCE_WATCH_AUDITED_VERSION).toBe(SNAPSHOT.REFERENCE_WATCH_AUDITED_VERSION);
  });

  // The retired bodies are not in the tree — only their hashes are — so
  // recognition is pinned through the predicate itself, against one literal
  // retired body whose hash the snapshot carries (see retiredPromptFixtures.js).
  describe('promptMatchesShippedDefault recognizes a retired default by its snapshot hash', () => {
    it('matches the retired body exactly, and nothing one byte off it', () => {
      expect(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS['ui-runtime-bugs']).toContain(hashPromptBody(RETIRED_CONSOLE_ERRORS_PROMPT));
      expect(promptMatchesShippedDefault(RETIRED_CONSOLE_ERRORS_PROMPT, 'ui-runtime-bugs')).toBe(true);
      expect(promptMatchesShippedDefault(`${RETIRED_CONSOLE_ERRORS_PROMPT} `, 'ui-runtime-bugs')).toBe(false);
      expect(promptMatchesShippedDefault(RETIRED_CONSOLE_ERRORS_PROMPT.replace('Playwright', 'playwright'), 'ui-runtime-bugs')).toBe(false);
      // The current default still takes the byte-equal fast path…
      expect(promptMatchesShippedDefault(DEFAULT_TASK_PROMPTS['ui-runtime-bugs'], 'ui-runtime-bugs')).toBe(true);
      // …and a retired body is recognized only under the key that shipped it.
      expect(promptMatchesShippedDefault(RETIRED_CONSOLE_ERRORS_PROMPT, 'typing')).toBe(false);
      expect(promptMatchesShippedDefault(RETIRED_CONSOLE_ERRORS_PROMPT, 'no-such-task')).toBe(false);
      expect(promptMatchesShippedDefault(null, 'ui-runtime-bugs')).toBe(false);
    });

    // The fixture hardcodes the legacy `http://localhost:5555` origin. An install
    // whose own API origin differs must still recognize it — and must recognize
    // the same body rendered with ITS origin — because hashing folds both into
    // one placeholder (issue #3359's equivalence, now applied on read as well).
    it('matches a retired body carrying the legacy origin on an install whose PORTOS_API_URL differs', async () => {
      const { fresh } = await importDefaultsUnder({ PORTOS_API_URL: 'https://portos.example.test:8443' }, 'https://portos.example.test:8443');
      expect(RETIRED_CONSOLE_ERRORS_PROMPT).toContain('http://localhost:5555/');

      expect(fresh.promptMatchesShippedDefault(RETIRED_CONSOLE_ERRORS_PROMPT, 'ui-runtime-bugs')).toBe(true);
      const renderedHere = RETIRED_CONSOLE_ERRORS_PROMPT.replace('http://localhost:5555/', 'https://portos.example.test:8443/');
      expect(fresh.promptMatchesShippedDefault(renderedHere, 'ui-runtime-bugs')).toBe(true);
      // Some third origin is a real edit, not a rendering difference.
      const renderedElsewhere = RETIRED_CONSOLE_ERRORS_PROMPT.replace('http://localhost:5555/', 'http://other.example.test:9999/');
      expect(fresh.promptMatchesShippedDefault(renderedElsewhere, 'ui-runtime-bugs')).toBe(false);
    });
  });

  it('upgrades the historical Jira report prompt to the verified POST command', () => {
    const key = 'jira-status-report';
    const fixture = new URL('../test/fixtures/jira-status-report-pre-token.txt', import.meta.url);
    expect(promptMatchesShippedDefault(readFileSync(fixture, 'utf8'), key)).toBe(true);
  });

  it('recognizes shipped user action reviews saved before the URL token', () => {
    const key = 'user-action-review';
    const current = DEFAULT_TASK_PROMPTS[key];
    expect(current).toContain('{portosApiUrl}');
    expect(current).not.toContain('localhost:5555');
    // Put the removed feedback step back: that is the body those installs stored.
    const retired = current
      .replaceAll('{portosApiUrl}', 'http://localhost:5555')
      .replace('4. **Leftover', '5. **Leftover')
      .replace('3. **Settings churn**', '3. **Negative feedback clusters** — `cos.agent.feedback` events with low ratings concentrated on one task type, provider, or model. Propose the configuration change worth trying (different model/effort, a prompt fix), as a proposal the operator applies.\n4. **Settings churn**');
    expect(promptMatchesShippedDefault(retired, key)).toBe(true);
  });

  it('recognizes the actual pre-token Jira claim and preserves a customized copy', () => {
    const key = 'claim-issue-jira';
    const fixture = new URL('../test/fixtures/jira-claim-pre-token.txt', import.meta.url);
    const retired = readFileSync(fixture, 'utf8');
    expect(retired).toContain('http://localhost:5555');
    expect(DEFAULT_TASK_PROMPTS[key]).toContain('{portosApiUrl}');
    expect(DEFAULT_TASK_PROMPTS[key]).not.toContain('localhost:5555');
    expect(promptMatchesShippedDefault(retired, key)).toBe(true);
    expect(promptMatchesShippedDefault(retired + '\nOperator instructions', key)).toBe(false);
  });

  // Preserve recognition of the actual retired release bodies without retaining
  // obsolete instructions as literals or reconstructing them from today's prompt.
  it('upgrades pre-cutoff release defaults across installs', () => {
    expect(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS['do-release']).toEqual(expect.arrayContaining([
      'dcb1b0c84712f7824afd9c44cb4208da', // pre-token default
      '3061f2041d25fd80d60189f68ac5c3e0', // before frozen candidates
      '66febb7665c69c70a27a7155a55bcff1', // before the single-PR release flow
    ]));
  });

  // NOTE: PROMPT_VERSIONS keys are SCHEDULE keys, not always prompt keys —
  // code-reviewer-a/b version a pipeline whose stages use the
  // code-reviewer-review / code-reviewer-implement prompt bodies — so there is
  // deliberately no "every versioned key has a prompt body" invariant here.
  it('every retired-hash history key in the snapshot is a versioned prompt', () => {
    for (const key of Object.keys(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS)) {
      expect(PROMPT_VERSIONS[key], `PROMPT_VERSIONS['${key}']`).toBeTypeOf('number');
    }
  });

  // The other direction, and the one that actually bites: taskScheduleStore's
  // auto-upgrade block is gated on `PROMPT_VERSIONS[taskType] && …`, so a
  // prompt with no entry is silently exempt from upgrade forever — a body
  // change ships and no install ever receives it. console-errors,
  // error-handling and typing were frozen exactly that way.
  //
  // The exemptions are the explicit UNPERSISTED_PROMPT_KEYS allowlist in
  // versions.js, not a derived predicate.

  it('every persisted default prompt is versioned, so none is silently exempt from auto-upgrade', () => {
    for (const key of Object.keys(DEFAULT_TASK_PROMPTS)) {
      if (UNPERSISTED_PROMPT_KEYS.includes(key)) continue;
      expect(PROMPT_VERSIONS[key], `PROMPT_VERSIONS['${key}']`).toBeTypeOf('number');
    }
  });

  // taskPromptService and the dispatchers fill these; a dropped one ships a run
  // without that value.
  it.each([
    ['reference-watch', ['{trackerInstructions}']],
    ['better-dependency-freedom', ['{depfreeMode}']],
    ['plan-task', ['{worktreesRoot}', '{portosRoot}', '{repoPath}']],
    ['plan-task-claim', ['{worktreesRoot}', '{portosRoot}', '{repoPath}', '{reviewers}']],
    ['claim-issue', ['{worktreesRoot}', '{portosRoot}', '{repoPath}']],
    ['claim-issue-gitlab', ['{worktreesRoot}', '{portosRoot}', '{repoPath}', '{issueCandidateList}']],
    ['claim-issue-jira', ['{worktreesRoot}', '{portosRoot}', '{repoPath}']],
    ['dependency-updates', ['{worktreesRoot}', '{appSlug}', '{portosRoot}']],
    ['do-release', ['{reviewers}', '{releaseOptions}']],
    ['code-reviewer-implement', ['{appId}']],
    ['jira-status-report', ['{portosRoot}', '{portosApiUrl}', '{appId}']],
  ])('%s keeps its placeholders', (key, placeholders) => {
    for (const placeholder of placeholders) expect(DEFAULT_TASK_PROMPTS[key]).toContain(placeholder);
  });

  // …and that ONE shared directory is why the name must ALSO carry the app: two
  // managed apps routinely hold the same issue number or PLAN slug, so a
  // work-item-only name let the second app's `git worktree add` fail on a tree the
  // first already owned — which every claim prompt reads as "a concurrent run won
  // this claim", so it skipped work nobody had claimed.
  //
  // The `claim-`/`dep-` PREFIX has to stay in FRONT of {appSlug}: isHumanClaimWorktree
  // (server/lib/worktreeOwnership.js) keys on it to refuse destructive worktree
  // operations against a claim tree.
  //
  // Swept rather than listed per key, so a prompt that adds a worktree is covered
  // without a new row here.
  it('namespaces every shared-root worktree name per app, behind a recognized prefix', () => {
    const names = Object.values(DEFAULT_TASK_PROMPTS)
      .flatMap((body) => [...body.matchAll(/\{worktreesRoot\}\/([A-Za-z0-9{}$\\_-]+)/g)])
      .map((match) => match[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(name, `worktree name "${name}"`).toMatch(/^(claim|dep)-\{appSlug\}-/);
    }
  });

  // A branch created from a remote default-branch ref normally inherits that
  // ref as its upstream. The claim flows later derive their push destination
  // from the branch config, so that inherited upstream could send claim work
  // directly to the default branch instead of its PR branch. Keep these four
  // commands untracked until their explicit `git push -u` phase establishes
  // the correct upstream. dependency-updates intentionally differs: it starts
  // from the bot PR head, where tracking the existing PR branch is correct.
  it.each([
    'plan-task',
    'claim-issue',
    'claim-issue-gitlab',
    'claim-issue-jira',
  ])('%s creates a no-track claim worktree', (key) => {
    const current = DEFAULT_TASK_PROMPTS[key];
    const worktreeCommands = current.match(/^git(?: -C \{repoPath\})? worktree add\b.*$/gm) || [];

    expect(worktreeCommands).toHaveLength(1);
    expect(worktreeCommands.every((command) => command.includes('--no-track'))).toBe(true);
  });

  it('VERSIONING.md requires both hosted CI gates before the version bump merges', () => {
    const doc = readFileSync(new URL('../../docs/VERSIONING.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
    expect(doc).toContain('Run the ordinary `npm run pregate` for local validation');
    expect(doc).toContain('Wait for both **CI Gate** and **Full CI Gate** on the current PR head before merging');
    expect(doc).toContain('Pin the merge with `--match-head-commit`');
  });

  // Pipeline stage keys take no bump and no retired hash: getStagePrompt
  // (taskPromptService.js) reads them live from this catalog and never persists
  // them, so an edit reaches every install on the next dispatch. The versioned
  // key for such a pipeline is its SCHEDULE key, e.g. `pr-reviewer`.
  //
  // This pins the CONSTANTS only. The behavior it depends on — stage resolution
  // ignoring stored state — is pinned in taskPromptService.test.js, which hands
  // getStagePrompt an interval carrying a stale persisted prompt and asserts the
  // catalog body still wins. Keep both: this catches a stray PROMPT_VERSIONS
  // entry, that one catches a change in how a stage body is resolved.
  it.each([
    'pr-reviewer-security',
    'pr-reviewer-eligibility',
    'pr-reviewer-review',
    'code-reviewer-review',
    'code-reviewer-implement',
  ])('%s is an unversioned pipeline stage body, not a stored prompt', (stageKey) => {
    expect(DEFAULT_TASK_PROMPTS[stageKey]).toBeTypeOf('string');
    expect(PROMPT_VERSIONS[stageKey]).toBeUndefined();
    expect(SNAPSHOT.PREVIOUS_DEFAULT_PROMPTS[stageKey]).toBeUndefined();
  });
});

describe('composeClaimIssuePrompt compact pinned claim', () => {
  const full = composeClaimIssuePrompt({ forge: 'github', target: '12' });
  const compact = composeClaimIssuePrompt({ forge: 'github', target: '12', preverified: true, nonEpic: true });

  it('drops epic decomposition and server-verified listings for a verified non-epic target', () => {
    expect(full).toContain('Decompose an epic');
    expect(compact).not.toContain('Decompose an epic');
    expect(compact).toContain('Epic decomposition (not applicable)');
    expect(compact).toContain('PortOS already verified');
    expect(compact.length).toBeLessThan(full.length - 8000);
  });

  it('keeps the epic phase for an unpinned queue claim even when nonEpic is passed', () => {
    expect(composeClaimIssuePrompt({ forge: 'github', nonEpic: true })).toContain('Decompose an epic');
  });
});
