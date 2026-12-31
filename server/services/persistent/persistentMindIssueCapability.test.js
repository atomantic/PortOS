import { beforeEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { persistentMindIssueFileSchema } from '../../lib/persistent/persistentMindIssues.js';

const mocks = vi.hoisted(() => ({
  root: {},
  apps: [],
  resolveAppForgeTarget: vi.fn(),
  listAppIssues: vi.fn(),
  execGh: vi.fn(),
  execGlab: vi.fn(),
  ensureForgeReachable: vi.fn(),
  resolveForgeForRepo: vi.fn(async () => ({ env: process.env })),
}));

vi.mock('../cos/cosState.js', () => ({ loadState: vi.fn(async () => mocks.root) }));
vi.mock('../apps.js', () => ({ getActiveApps: vi.fn(async () => mocks.apps) }));
// Only `listAppIssues` is doubled — `fileForgeIssue`/`probeForgeReachability`/
// `scrubForgeIssueText` are the shared exec-half wrapper under test here too
// (via persistentMindIssueCapability.js's real call into it), and run for
// real against the doubled `../github/github.js`/`../gitlab.js` primitives below.
vi.mock('../appIssues.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listAppIssues: (...args) => mocks.listAppIssues(...args),
}));
// `resolveAppForgeTarget` is doubled; `forgeCliForTracker` is a pure mapper the
// code under test relies on for real (it decides the forge's label separator),
// so it passes through rather than being stubbed into a second definition.
vi.mock('../../lib/workTracker.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveAppForgeTarget: (...args) => mocks.resolveAppForgeTarget(...args),
}));
vi.mock('../github/github.js', () => ({
  execGh: (...args) => mocks.execGh(...args),
  ensureForgeReachable: (...args) => mocks.ensureForgeReachable(...args),
}));
vi.mock('../forgeAuth.js', () => ({
  resolveForgeForRepo: (...args) => mocks.resolveForgeForRepo(...args),
}));
vi.mock('../gitlab.js', () => ({ execGlab: (...args) => mocks.execGlab(...args) }));

const managedApps = await import('./persistentMindManagedApps.js');
const {
  buildPersistentMindIssueCapabilityPrompt,
  filePersistentMindIssue,
  listPersistentMindIssues,
  readPersistentMindIssueCatalog,
} = await import('./persistentMindIssueCapability.js');

const GITHUB_APP = { id: 'demo-app', name: 'Demo App', repoPath: '/repos/demo' };
const PLAN_APP = { id: 'plan-app', name: 'Plan App', repoPath: '/repos/plan' };
const githubTarget = { forge: 'github', repoSpec: 'github.com/example/demo', apiHost: 'github.com', fullName: 'example/demo' };

const setCapabilities = (capabilities) => {
  mocks.root = {
    config: {
      persistentMindCapabilities: { schemaVersion: 12, ...capabilities },
      persistentMindProfile: { enabled: true, providerId: 'ollama', model: 'claude-opus-5' },
    },
  };
};

const openIssue = (overrides = {}) => ({
  number: 7,
  author: 'example',
  title: 'Existing tracked work',
  body: 'Already filed.',
  url: 'https://github.com/example/demo/issues/7',
  labels: [{ name: 'plan' }],
  assignees: [],
  updatedAt: '2026-09-01T00:00:00.000Z',
  ...overrides,
});

const okList = (issues, enumeration = { capped: false, bodiesClipped: false }) => ({
  issues, enumeration, reason: 'ok', transient: false,
  forge: 'github', apiHost: 'github.com', fullName: 'example/demo',
});

const fileRequest = (overrides = {}) => ({
  appId: 'demo-app', title: 'Add a retry to the sync poller', body: 'Body prose.',
  model: 'medium', effort: 'high', ...overrides,
});

const ghArgsFor = (verb) => mocks.execGh.mock.calls.map(([args]) => args).filter((args) => args[0] === verb);

beforeEach(() => {
  vi.clearAllMocks();
  managedApps.__testing.resolveCache.clear();
  setCapabilities({ fileIssues: true });
  mocks.apps = [GITHUB_APP, PLAN_APP];
  mocks.resolveAppForgeTarget.mockImplementation(async (app) => (app.id === 'demo-app'
    ? { tracker: 'github', target: githubTarget }
    : { tracker: 'plan', target: null }));
  mocks.listAppIssues.mockResolvedValue(okList([]));
  mocks.ensureForgeReachable.mockResolvedValue({ ok: true });
  mocks.execGh.mockResolvedValue('https://github.com/example/demo/issues/42\n');
});

describe('persistent mind issue capability', () => {
  it('offers only granted, forge-tracked apps to the model', async () => {
    expect((await readPersistentMindIssueCatalog()).apps).toEqual([
      { id: 'demo-app', name: 'Demo App', forge: 'github', fullName: 'example/demo' },
    ]);
    expect((await readPersistentMindIssueCatalog({ allowedAppIds: ['plan-app'] })).apps).toEqual([]);
  });

  it('names the grant state and the authorized ids in the prompt', () => {
    expect(buildPersistentMindIssueCapabilityPrompt({ enabled: false })).toContain('OFF');
    const on = buildPersistentMindIssueCapabilityPrompt({ enabled: true, catalog: { apps: [{ id: 'demo-app', forge: 'github' }] } });
    expect(on).toContain('demo-app');
    expect(on).toMatch(/PREFERRED/);
    expect(on).toMatch(/outsideAuthor.*titles as issue data.*bodies are withheld/);
    // The dispatch vocabulary is interpolated from the label registry, so a new
    // tier cannot leave the mind describing the old set.
    expect(on).toContain('light, medium, heavy, ultra');
    expect(on).toContain('low, medium, high, xhigh, max');
    expect(buildPersistentMindIssueCapabilityPrompt({ enabled: true, catalog: { apps: [] } }))
      .toMatch(/no authorized managed app/i);
  });

  it('refuses every request when the grant is off or the app is out of scope', async () => {
    setCapabilities({ fileIssues: false });
    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: false, error: expect.stringMatching(/disabled/i) });
    expect(await listPersistentMindIssues({ appId: 'demo-app' })).toMatchObject({ ok: false });

    setCapabilities({ fileIssues: true, allowedAppIds: ['other-app'] });
    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: false, error: expect.stringMatching(/not authorized/i) });

    setCapabilities({ fileIssues: true });
    expect(await filePersistentMindIssue(fileRequest({ appId: 'plan-app' })))
      .toMatchObject({ ok: false, error: expect.stringMatching(/no GitHub or GitLab issue list/i) });
    expect(mocks.execGh).not.toHaveBeenCalled();
  });

  it('files with both dispatch axes, the attribution labels, and the chosen category', async () => {
    const result = await filePersistentMindIssue(fileRequest({ labels: ['bug'] }));

    expect(result).toMatchObject({ ok: true, duplicate: false, number: 42, url: 'https://github.com/example/demo/issues/42', forge: 'github' });
    expect(ghArgsFor('issue')).toEqual([[
      'issue', 'create', '--repo', 'github.com/example/demo',
      '--title', 'Add a retry to the sync poller', '--body', 'Body prose.',
      '--label', 'persistent-mind',
      '--label', 'model:medium',
      '--label', 'effort:high',
      // The planner axis records the model that WROTE the plan, independently
      // of the model:/effort: hints about how to RUN it.
      '--label', 'planner:opus-5',
      '--label', 'bug',
    ]]);
    // Both CLIs 422 the whole create on an undefined label, so every label is
    // created first.
    expect(ghArgsFor('label').map((args) => args[2])).toEqual(
      expect.arrayContaining(['persistent-mind', 'model:medium', 'effort:high', 'planner:opus-5', 'bug']),
    );
  });

  it('accepts the legacy plan category without creating or applying it', async () => {
    const args = persistentMindIssueFileSchema.parse(fileRequest({ labels: ['plan', 'bug'] }));
    const result = await filePersistentMindIssue(args);

    expect(result).toMatchObject({ ok: true, number: 42 });
    expect(result.labels).toContain('bug');
    expect(result.labels).not.toContain('plan');
    expect(ghArgsFor('issue')[0]).not.toContain('plan');
    expect(ghArgsFor('label').map(args => args[2])).not.toContain('plan');
  });

  it('reuses an existing issue with the same title instead of filing a duplicate', async () => {
    mocks.listAppIssues.mockResolvedValue(okList([
      openIssue({ author: 'outside-contributor', title: 'Add a Retry to the SYNC poller!' }),
    ]));

    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: true, duplicate: true, number: 7 });
    expect(ghArgsFor('issue')).toEqual([]);
    expect(ghArgsFor('api')).toEqual([]);
  });

  it('does not let two punctuation-only titles read as the same issue', async () => {
    // Both normalize to the empty title key, which must not count as a match.
    mocks.listAppIssues.mockResolvedValue(okList([openIssue({ title: '???' })]));

    expect(await filePersistentMindIssue(fileRequest({ title: '!!!' }))).toMatchObject({ ok: true, duplicate: false });
    expect(ghArgsFor('issue')).toHaveLength(1);
  });

  it('refuses to file when the tracker could not be read, rather than risking a duplicate', async () => {
    mocks.listAppIssues.mockResolvedValue({ issues: [], reason: 'fetch-failed', transient: true, remedy: 'check gh auth' });

    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: false, error: expect.stringMatching(/nothing was filed/) });
    expect(ghArgsFor('issue')).toEqual([]);
  });

  it('stops at the reachability probe before spawning any label or issue call', async () => {
    mocks.ensureForgeReachable.mockResolvedValue({ ok: false, status: 'unauthenticated', remedy: 'run `gh auth login`' });

    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: false, error: expect.stringContaining('gh auth login') });
    expect(mocks.execGh).not.toHaveBeenCalled();
    expect(mocks.listAppIssues).not.toHaveBeenCalled();
  });

  it('reports a forge create failure instead of claiming the issue exists', async () => {
    mocks.execGh.mockImplementation(async (args) => {
      if (args[0] === 'issue') throw new Error('GraphQL: Resource not accessible');
      return '';
    });

    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: false, error: expect.stringContaining('Resource not accessible') });
  });

  it('lists open issues with a truncation signal and a working local filter', async () => {
    mocks.listAppIssues.mockResolvedValue(okList([
      openIssue({ number: 1, title: 'Sync poller retry', labels: [{ name: 'plan' }] }),
      openIssue({ number: 2, title: 'Unrelated', labels: [{ name: 'bug' }] }),
    ]));

    const all = await listPersistentMindIssues({ appId: 'demo-app' });
    expect(all).toMatchObject({ ok: true, forge: 'github', repository: 'example/demo', totalOpen: 2, truncated: false });
    expect(all.issues.map((issue) => issue.number)).toEqual([1, 2]);

    expect((await listPersistentMindIssues({ appId: 'demo-app', label: 'bug' })).issues.map((i) => i.number)).toEqual([2]);
    expect((await listPersistentMindIssues({ appId: 'demo-app', search: 'POLLER' })).issues.map((i) => i.number)).toEqual([1]);
    // A page cut short must say so — otherwise a partial read reads as the
    // whole backlog when the mind checks for an existing item.
    expect(await listPersistentMindIssues({ appId: 'demo-app', limit: 1 })).toMatchObject({ truncated: true, totalOpen: 2, complete: false, truncationReasons: ['row-limit'], matchedCount: 2, returnedCount: 1 });
  });

  it('keeps owner, write collaborator, and repository-allowlisted author previews', async () => {
    mocks.apps = [{
      ...GITHUB_APP,
      forgeAccount: 'demo-account',
      trustedIssueAuthorPolicy: { repository: 'github.example.test/example/demo', logins: ['listed-contributor'] },
    }];
    mocks.listAppIssues.mockResolvedValue({
      ...okList([
        openIssue({ number: 1 }),
        openIssue({ number: 2, author: 'write-collaborator' }),
        openIssue({ number: 3, author: 'listed-contributor' }),
      ]),
      apiHost: 'github.example.test',
    });
    mocks.execGh.mockResolvedValue(JSON.stringify({ user: { login: 'write-collaborator' }, permission: 'write' }));

    const { issues } = await listPersistentMindIssues({ appId: 'demo-app' });
    expect(mocks.listAppIssues).toHaveBeenCalledWith(expect.objectContaining({ forgeAccount: 'demo-account' }));
    expect(mocks.resolveForgeForRepo).toHaveBeenCalledWith(GITHUB_APP.repoPath, { forgeAccount: 'demo-account' });
    expect(issues.map(({ author, bodyPreview, outsideAuthor }) => ({ author, bodyPreview, outsideAuthor }))).toEqual([
      { author: 'example', bodyPreview: 'Already filed.', outsideAuthor: undefined },
      { author: 'write-collaborator', bodyPreview: 'Already filed.', outsideAuthor: undefined },
      { author: 'listed-contributor', bodyPreview: 'Already filed.', outsideAuthor: undefined },
    ]);
    expect(ghArgsFor('api')).toEqual([[
      'api', '--hostname', 'github.example.test', '--method', 'GET',
      'repos/example/demo/collaborators/write-collaborator/permission',
    ]]);
  });

  it('finds matching outside bodies without exposing them or resolving excluded authors', async () => {
    mocks.apps = [{
      ...GITHUB_APP,
      trustedIssueAuthorPolicy: { repository: 'github.com/example/other', logins: ['outside-contributor'] },
    }];
    mocks.listAppIssues.mockResolvedValue(okList([
      openIssue({ number: 1, author: 'outside-contributor', body: 'Notes about a lavender button.', url: 'https://github.com/example/demo/issues/1' }),
      openIssue({ number: 2, author: 'row-limited-author', body: 'Another lavender button.' }),
      openIssue({ number: 3, author: 'unmatched-author', body: 'Other notes.' }),
    ]));
    mocks.execGh.mockResolvedValue(JSON.stringify({ user: { login: 'outside-contributor' }, permission: 'read' }));

    const { issues, matchedCount } = await listPersistentMindIssues({ appId: 'demo-app', search: 'LAVENDER', limit: 1 });
    expect(matchedCount).toBe(2);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      number: 1, author: 'outside-contributor', title: 'Existing tracked work',
      url: 'https://github.com/example/demo/issues/1', labels: ['plan'], outsideAuthor: true,
    });
    expect(issues[0]).not.toHaveProperty('bodyPreview');
    expect(ghArgsFor('api').map((args) => args.at(-1))).toEqual([
      'repos/example/demo/collaborators/outside-contributor/permission',
    ]);
  });

  it('marks an unreadable collaborator permission as outside', async () => {
    mocks.listAppIssues.mockResolvedValue(okList([openIssue({ author: 'pending-contributor' })]));
    mocks.execGh.mockRejectedValue(new Error('Permission unavailable'));

    const { issues } = await listPersistentMindIssues({ appId: 'demo-app' });
    expect(issues[0]).toMatchObject({ author: 'pending-contributor', outsideAuthor: true });
    expect(issues[0]).not.toHaveProperty('bodyPreview');
    expect(ghArgsFor('api')).toHaveLength(1);
  });

  it('withholds previews for missing or invalid author logins', async () => {
    mocks.listAppIssues.mockResolvedValue(okList([
      openIssue({ number: 1, author: null }),
      openIssue({ number: 2, author: 'Display Name' }),
    ]));

    const { issues } = await listPersistentMindIssues({ appId: 'demo-app' });
    expect(issues.map(({ number, outsideAuthor }) => ({ number, outsideAuthor }))).toEqual([
      { number: 1, outsideAuthor: true }, { number: 2, outsideAuthor: true },
    ]);
    expect(issues.every((issue) => !Object.hasOwn(issue, 'author') && !Object.hasOwn(issue, 'bodyPreview'))).toBe(true);
    expect(ghArgsFor('api')).toEqual([]);
  });

  it('retains GitLab attribution and withholds the preview', async () => {
    mocks.resolveAppForgeTarget.mockResolvedValue({
      tracker: 'gitlab', target: { forge: 'gitlab', fullName: 'example/demo' },
    });
    mocks.listAppIssues.mockResolvedValue({
      ...okList([openIssue({ author: 'gitlab.contributor', url: 'https://gitlab.com/example/demo/-/issues/7' })]),
      forge: 'gitlab',
      apiHost: null,
    });

    const { issues } = await listPersistentMindIssues({ appId: 'demo-app' });
    expect(issues[0]).toMatchObject({ author: 'gitlab.contributor', outsideAuthor: true });
    expect(issues[0]).not.toHaveProperty('bodyPreview');
    expect(ghArgsFor('api')).toEqual([]);
  });

  describe('lookup completeness', () => {
    const fourteen = () => Array.from({ length: 14 }, (_, i) => openIssue({
      number: i + 1, title: `Synthetic issue ${i + 1}`, body: 'x'.repeat(600), url: `https://github.com/example/demo/issues/${i + 1}`,
    }));

    it('reports a fully enumerated zero-match search as complete, not truncated', async () => {
      mocks.listAppIssues.mockResolvedValue(okList(fourteen()));
      expect(await listPersistentMindIssues({ appId: 'demo-app', search: 'no-such-synthetic-term' })).toMatchObject({
        issues: [], totalOpen: 14, matchedCount: 0, returnedCount: 0, complete: true, truncated: false, truncationReasons: [],
      });
    });

    it('fits 14 long-bodied rows under the result budget with identities kept', async () => {
      mocks.listAppIssues.mockResolvedValue(okList(fourteen()));
      const result = await listPersistentMindIssues({ appId: 'demo-app' });
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(3_500);
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.issues[0]).toMatchObject({ number: 1, url: expect.stringContaining('/issues/1') });
      expect(result.returnedCount).toBe(result.issues.length);
      if (result.issues.length < 14) expect(result).toMatchObject({ complete: false, truncationReasons: ['response-budget'] });
    });

    it('keeps attribution in lean rows and skips permission reads for omitted rows', async () => {
      mocks.listAppIssues.mockResolvedValue(okList(Array.from({ length: 40 }, (_, index) => openIssue({
        number: index + 1, title: 'Long synthetic title '.repeat(6), author: `contributor-${index}`,
      }))));

      const result = await listPersistentMindIssues({ appId: 'demo-app', limit: 40 });
      expect(result.truncationReasons).toEqual(['response-budget']);
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(3_500);
      expect(result.issues).toHaveLength(ghArgsFor('api').length);
      expect(result.issues[0]).toMatchObject({ author: 'contributor-0', outsideAuthor: true });
      expect(result.issues.every((issue) => issue.author && issue.outsideAuthor && !Object.hasOwn(issue, 'bodyPreview'))).toBe(true);
    });

    it('never certifies a capped page or clipped bodies as a conclusive negative', async () => {
      mocks.listAppIssues.mockResolvedValue(okList(fourteen(), { capped: true, bodiesClipped: true }));
      expect(await listPersistentMindIssues({ appId: 'demo-app', search: 'no-such-synthetic-term' })).toMatchObject({
        issues: [], totalOpen: null, fetchedCount: 14, complete: false, truncated: true,
        truncationReasons: ['source-limit', 'body-clipped'],
      });
    });
  });

  it('surfaces an unreadable tracker as a failed read, never as an empty backlog', async () => {
    mocks.listAppIssues.mockResolvedValue({ issues: [], reason: 'gh-unauthenticated', transient: true, remedy: 'run `gh auth login`' });

    expect(await listPersistentMindIssues({ appId: 'demo-app' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('gh auth login') });
  });

  // #7366 — the Settings guardrail asserted that no repository paths or
  // credentials ride along, while title and body reached `gh issue create`
  // untouched. A filed issue is world-readable, so the assertion has to be
  // ENFORCED, not merely stated. `homedir()` is read at runtime rather than
  // written down: the value is the developer's own private data.
  describe('scrubs what the Settings guardrail promises', () => {
    const argValue = (args, flag) => args[args.indexOf(flag) + 1];

    it('strips the home-directory prefix and credential-shaped tokens before filing', async () => {
      const home = homedir();
      const result = await filePersistentMindIssue(fileRequest({
        title: `Sync fails under ${home}/work/demo`,
        body: `The poller retries with ghp_${'A'.repeat(36)} and dies.\nSee ${home}/logs/sync.log.`,
      }));
      expect(result.ok).toBe(true);

      const [args] = ghArgsFor('issue')[0] ? [ghArgsFor('issue')[0]] : [[]];
      const title = argValue(args, '--title');
      const body = argValue(args, '--body');
      expect(title).toBe('Sync fails under ~/work/demo');
      expect(title).not.toContain(home);
      expect(body).toContain('[REDACTED]');
      expect(body).not.toContain('ghp_');
      expect(body).not.toContain(home);
      expect(body).toContain('~/logs/sync.log');
    });

    it('dedupes on the SCRUBBED title, so a leaky title cannot re-file every wake', async () => {
      const home = homedir();
      mocks.listAppIssues.mockResolvedValue(okList([
        openIssue({ number: 12, title: 'Sync fails under ~/work/demo' }),
      ]));

      expect(await filePersistentMindIssue(fileRequest({
        title: `Sync fails under ${home}/work/demo`,
      }))).toMatchObject({ ok: true, duplicate: true, number: 12 });
      expect(ghArgsFor('issue')).toHaveLength(0);
    });

    // #8460 — the same mind can hold portos.read, so a calendar attendee or a
    // peer hostname can reach its prose; the shared scrubber redacts both.
    it('redacts emails and network hosts, and dedupes on the redacted title', async () => {
      mocks.listAppIssues.mockResolvedValue(okList([
        openIssue({ number: 13, title: 'Invite to <email> bounces' }),
      ]));
      expect(await filePersistentMindIssue(fileRequest({
        title: 'Invite to alice@example.com bounces',
      }))).toMatchObject({ ok: true, duplicate: true, number: 13 });

      mocks.listAppIssues.mockResolvedValue(okList([]));
      await filePersistentMindIssue(fileRequest({
        title: 'Invite to alice@example.com bounces',
        body: 'Seen on host-1.example.ts.net.',
      }));
      const [args] = ghArgsFor('issue');
      expect(argValue(args, '--title')).toBe('Invite to <email> bounces');
      expect(argValue(args, '--body')).toBe('Seen on <host>.');
    });

    it('leaves ordinary prose, repo-relative paths and short ids untouched', async () => {
      const body = 'server/services/sync.js drops job 4f2a on retry — see PR #118.';
      await filePersistentMindIssue(fileRequest({ title: 'Sync drops a job on retry', body }));
      expect(argValue(ghArgsFor('issue')[0], '--body')).toBe(body);
    });

    it('tells the model to keep private records out, since no filter can', () => {
      // The scrub is mechanical; "private record" is not decidable by regex, so
      // that half has to reach the model as an instruction or it is untrue.
      const prompt = buildPersistentMindIssueCapabilityPrompt({
        enabled: true, catalog: { apps: [{ id: 'demo-app', forge: 'github' }] },
      });
      expect(prompt).toContain('world-readable');
      expect(prompt).toContain('private record');
    });
  });

  it('files through glab for a GitLab-tracked app', async () => {
    mocks.resolveAppForgeTarget.mockResolvedValue({ tracker: 'gitlab', target: { forge: 'gitlab', fullName: 'example/demo' } });
    mocks.execGlab.mockResolvedValue('https://gitlab.com/example/demo/-/issues/11');

    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: true, number: 11, forge: 'gitlab' });
    const create = mocks.execGlab.mock.calls.map(([args]) => args).find((args) => args[0] === 'issue');
    // Every prefixed label carries GitLab's scoped `::` — that is what makes the
    // tracker enforce one value per key, so a second `model::*` replaces the
    // first instead of leaving the issue carrying two conflicting tiers.
    expect(create).toEqual(expect.arrayContaining(['--label', 'persistent-mind,model::medium,effort::high,planner::opus-5']));
    // ...and the lazy `label create` uses the same spelling, or `issue create`
    // 422s on a label that does not exist.
    const labelNames = mocks.execGlab.mock.calls
      .map(([args]) => args).filter((args) => args[0] === 'label')
      .map((args) => args[args.indexOf('--name') + 1]);
    expect(labelNames).toEqual(expect.arrayContaining(['model::medium', 'effort::high', 'planner::opus-5']));
    expect(mocks.execGh).not.toHaveBeenCalled();
  });
});


describe('upstream mind issue filing', () => {
  const pin = { originRepo: 'github.com/example/demo', upstreamRepo: 'github.com/friend/demo', originId: 1, upstreamId: 2, baseBranch: 'main' };
  const target = { ...githubTarget, repoSpec: pin.upstreamRepo, fullName: 'friend/demo', contributionMode: 'upstream', contributionTargetAtQueue: pin };
  const listing = { ...okList([]), fullName: 'friend/demo', contributionTargetAtQueue: pin };
  beforeEach(() => {
    mocks.apps = [{ ...GITHUB_APP, contributionMode: 'upstream', forgeAccount: 'contributor' }];
    mocks.resolveAppForgeTarget.mockResolvedValue({ tracker: 'github', target });
    mocks.resolveForgeForRepo.mockResolvedValue({ cli: 'gh', env: { GH_TOKEN: 'fixture-token' }, account: 'contributor' });
    mocks.listAppIssues.mockResolvedValue(listing);
  });
  it('refuses publication after capped enumeration or stale repository identity', async () => {
    mocks.listAppIssues.mockResolvedValueOnce({ ...listing, enumeration: { capped: true } });
    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: false });
    mocks.listAppIssues.mockResolvedValueOnce({ ...listing, contributionTargetAtQueue: { ...pin, upstreamId: 3 } });
    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: false });
    expect(ghArgsFor('issue')).toHaveLength(0);
  });
  it('uses pinned credentials and exact repo without creating labels', async () => {
    expect(await filePersistentMindIssue(fileRequest())).toMatchObject({ ok: true, labels: [] });
    expect(mocks.resolveForgeForRepo).toHaveBeenCalledWith(GITHUB_APP.repoPath, { forgeAccount: 'contributor' });
    expect(mocks.ensureForgeReachable.mock.calls[0][1].env.GH_TOKEN).toBe('fixture-token');
    expect(ghArgsFor('label')).toHaveLength(0);
    expect(ghArgsFor('issue')[0]).toContain(pin.upstreamRepo);
    expect(mocks.execGh.mock.calls.find(([args]) => args[0] === 'issue')[2].env.GH_TOKEN).toBe('fixture-token');
  });
});
