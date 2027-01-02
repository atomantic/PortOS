import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetIssueScreening, assertIssueClear, assertOthersIssueClear } from './issueScreening.js';

const { screen, apps } = vi.hoisted(() => ({ screen: vi.fn(), apps: new Map() }));
vi.mock('./untrustedContent.js', () => ({ screenUntrustedContent: screen }));
vi.mock('./apps.js', () => ({ getAppById: async id => apps.get(id) }));

const app = { id: 'app-1' };
const flagged = { ok: false, safe: false, code: 'untrusted-content-blocked', message: 'Flagged.', screening: { ok: true, safe: false } };
beforeEach(() => {
  __resetIssueScreening();
  apps.set('app-1', { ...app });
  screen.mockReset().mockResolvedValue({ ok: true, safe: true });
});

describe('issue check', () => {
  const issue = { number: 7, title: 'Add a page', body: 'Please.', user: { login: 'author' } };
  const marker = { user: { login: 'me' }, body: `I am working on a pull request for this issue now.\n\n<!-- portos-claim:v1:${'a'.repeat(36)}:active -->` };
  const check = (comments = [], over = {}) => assertIssueClear({ app, issue: { ...issue, ...over }, comments });

  it('screens the title, body and every comment, without the PortOS claim marker', async () => {
    screen.mockResolvedValue({ ok: true, safe: true });
    await check([{ user: { login: 'other' }, body: 'Agreed.' }, marker]);
    const [{ source, content }] = screen.mock.calls[0];
    expect(source).toBe('github-issue');
    expect(JSON.parse(content)).toEqual({ title: 'Add a page', author: 'author', body: 'Please.', comments: [{ author: 'other', body: 'Agreed.' }] });
  });

  it('holds flagged text once without screening it again, and asks again when the discussion changes', async () => {
    screen.mockResolvedValue(flagged);
    const error = await check().catch(err => err);
    expect(error).toMatchObject({ code: 'UPSTREAM_SCREEN_HELD', context: { scope: 'issue' } });
    apps.set('app-1', { ...app, upstreamAllowedFindings: [error.context.findings[0].key] });
    await expect(check()).resolves.toBeUndefined();
    expect(screen).toHaveBeenCalledTimes(1);
    await expect(check([{ user: { login: 'x' }, body: 'New text' }])).rejects.toMatchObject({ code: 'UPSTREAM_SCREEN_HELD' });
  });

  it('reports a guard that could not run as a condition of every issue, and retries it', async () => {
    screen.mockResolvedValue({ ok: false, safe: false, code: 'security-guard-not-ready', message: 'Could not run.', screening: { ok: false } });
    await expect(check()).rejects.toMatchObject({ context: { scope: 'guard' } });
    await expect(check()).rejects.toMatchObject({ context: { scope: 'guard' } });
    expect(screen).toHaveBeenCalledTimes(2);
  });
});

describe("an issue in the app's own tracker", () => {
  const rows = {
    'repos/acme/widget/issues/7': { number: 7, title: 'Live title', body: 'Live body', user: { login: 'other' }, state: 'open', labels: [{ name: 'bug' }], url: 'api/issues/7' },
    'repos/acme/widget/issues/7/comments?per_page=100': [[{ user: { login: 'third' }, body: 'Me too', issue_url: 'api/issues/7' }]],
    'projects/:id/issues/7': { iid: 7, title: 'Live title', description: 'Live body', author: { username: 'other' }, state: 'opened', labels: ['bug'] },
    'projects/:id/issues/7/notes?per_page=100': [{ author: { username: 'third' }, body: 'Me too', noteable_iid: 7 }, { system: true, body: 'changed the description', noteable_iid: 7 }],
  };
  const run = vi.fn(async args => JSON.stringify(rows[args.at(-1)]));
  const check = over => assertOthersIssueClear({ app, tracker: 'github', host: 'github.com', fullName: 'acme/widget', issueNumber: '7', account: 'me', author: 'other', run, ...over });
  beforeEach(() => { run.mockClear(); });

  it('leaves an issue the connected account filed alone', async () => {
    expect(await check({ author: 'Me' })).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

  it.each(['github', 'gitlab'])("checks someone else's whole %s discussion and resolves the text it checked", async tracker => {
    expect(await check({ tracker })).toEqual({ title: 'Live title', body: 'Live body', state: 'open', labels: ['bug'], comments: [{ author: 'third', body: 'Me too' }] });
    expect(JSON.parse(screen.mock.calls[0][0].content)).toEqual({ title: 'Live title', author: 'other', body: 'Live body', comments: [{ author: 'third', body: 'Me too' }] });
  });

  it.each([{ account: null }, { author: undefined }])('checks the issue when who filed it is unknown (%o)', async unknown => {
    screen.mockResolvedValue(flagged);
    await expect(check(unknown)).rejects.toMatchObject({ code: 'UPSTREAM_SCREEN_HELD' });
  });

  it('refuses when the discussion cannot be read', async () => {
    await expect(check({ run: async () => 'not json' })).rejects.toMatchObject({ code: 'UPSTREAM_SCREEN_UNAVAILABLE' });
    expect(screen).not.toHaveBeenCalled();
  });

  // An answer that is not this issue's discussion must never be screened as if it were an empty one.
  it.each([
    ['github', { issue: {} }], ['github', { issue: { number: 8 } }], ['github', { issue: { title: null } }], ['github', { issue: { body: undefined } }],
    ['github', { issue: { state: 'unknown' } }], ['github', { issue: { pull_request: {} } }], ['github', { comments: [] }], ['github', { comments: [{}] }],
    ['github', { comments: [[{ body: 'Hi', issue_url: 'api/issues/8' }]] }], ['gitlab', { issue: {} }], ['gitlab', { issue: { iid: 8 } }],
    ['gitlab', { comments: {} }], ['gitlab', { comments: [{ body: 'Hi', noteable_iid: 8 }] }],
  ])('refuses a malformed or misdirected %s answer (%o)', async (tracker, { issue, comments }) => {
    const answer = async args => {
      const path = args.at(-1);
      if (path.includes('?')) return JSON.stringify(comments ?? rows[path]);
      return JSON.stringify(issue ? Object.keys(issue).length ? { ...rows[path], ...issue } : {} : rows[path]);
    };
    await expect(check({ tracker, run: answer })).rejects.toMatchObject({ code: 'UPSTREAM_SCREEN_UNAVAILABLE' });
    expect(screen).not.toHaveBeenCalled();
  });

  it('accepts an issue without a description or comments', async () => {
    const bare = async args => (args.at(-1).includes('?') ? '[[]]' : JSON.stringify({ ...rows['repos/acme/widget/issues/7'], body: null, user: null }));
    expect(await check({ run: bare })).toMatchObject({ title: 'Live title', body: '', comments: [] });
  });

  it('continues on the text rules when the guard was never set up, but not when an installed guard is broken', async () => {
    const notReady = classifier => ({ ok: false, safe: false, code: 'security-guard-not-ready', message: 'Not ready.', screening: { ok: false, layers: { deterministic: 'passed', classifier } } });
    screen.mockResolvedValue(notReady('not-installed'));
    await expect(check()).resolves.toBeTruthy();
    screen.mockResolvedValue(notReady('incomplete'));
    await expect(check()).rejects.toMatchObject({ context: { scope: 'guard' } });
  });
});
