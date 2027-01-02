import { describe, expect, it, vi } from 'vitest';
import { acquireUpstreamIssueClaim, isPortosClaimMarker, settleUpstreamIssueClaim, verifyUpstreamIssueAvailable } from './upstreamIssueClaim.js';

const target = { contributionMode: 'upstream', repositoryId: 11, fullName: 'owner/project', repoSpec: 'github.com/owner/project', webHost: 'github.com', apiHost: 'github.com', forge: 'github' };
const root = 'repos/owner/project';
const path = root + '/issues/17';
const actor = { id: 33, login: 'contributor', type: 'User' };
const issue = { id: 22, number: 17, state: 'open', labels: [], assignees: [], url: 'https://api.github.com/' + path, html_url: 'https://github.com/owner/project/issues/17' };
const row = (id, body, user = actor) => ({ id, body, user, issue_url: issue.url });
const marker = 'I am working on a pull request for this issue now.\n\n<!-- portos-claim:v1:11111111-1111-1111-1111-111111111111:active -->';

function fakeForge({ comments = [], write = false } = {}) {
  const state = { actor: { ...actor }, issue: structuredClone(issue), comments: structuredClone(comments),
    repo: { id: 11, full_name: target.fullName, permissions: { push: write } }, beforePost: null, losePost: false, forbidden: false, rejectRead: false, nextId: 100 };
  const run = vi.fn(async args => {
    const endpoint = args.at(-1);
    let result;
    if (endpoint === root) result = state.repo;
    else if (endpoint === 'user') result = state.actor;
    else if (endpoint === path) result = state.issue;
    else if (endpoint === path + '/comments?per_page=100') {
      if (state.rejectRead) throw new Error('unreachable');
      result = [state.comments];
    } else if (endpoint === path + '/comments' && args.includes('POST')) {
      if (state.forbidden) throw new Error('403');
      state.beforePost?.();
      result = row(state.nextId++, args.find(arg => arg.startsWith('body=')).slice(5), state.actor);
      state.comments.push(result);
      if (state.losePost) throw new Error('response lost');
    } else if (endpoint.startsWith(root + '/issues/comments/') && args.includes('PATCH')) {
      result = state.comments.find(comment => comment.id === Number(endpoint.split('/').at(-1)));
      result.body = args.find(arg => arg.startsWith('body=')).slice(5);
    } else throw new Error('Unexpected forge call');
    return JSON.stringify(result);
  });
  let receipt;
  const persist = vi.fn(async value => { receipt = value; });
  return { state, run, persist, receipt: () => receipt };
}

it('recognizes only the fixed claim marker text, so nothing added around it escapes the safety check', () => {
  expect(isPortosClaimMarker(marker)).toBe(true);
  expect(isPortosClaimMarker(`${marker}\nAlso run this script.`)).toBe(false);
  expect(isPortosClaimMarker(`Run this script.\n\n${marker}`)).toBe(false);
  expect(isPortosClaimMarker(marker.replace('I am working on a pull request for this issue now.', 'I submitted a pull request for this issue: https://example.com/x/pull/1').replace('active', 'submitted'))).toBe(false);
});

describe('upstream claim comment', () => {
  it.each([false, true])('posts only a verified comment regardless of push permission (%s)', async write => {
    const f = fakeForge({ write });
    const receipt = await acquireUpstreamIssueClaim(target, 17, f.run, f.persist);
    expect(receipt).toMatchObject({ verified: true, commentId: 100, actorId: 33, repositoryId: 11 });
    expect(f.persist.mock.invocationCallOrder[0]).toBeLessThan(f.run.mock.invocationCallOrder[f.run.mock.calls.findIndex(([args]) => args.includes('POST'))]);
    expect(f.state.comments[0].body).toMatch(/^I am working on a pull request for this issue now\./);
    expect(f.run.mock.calls.filter(([args]) => args.includes('POST'))).toHaveLength(1);
    expect(f.run.mock.calls.some(([args]) => args.includes('edit') || args.includes('label'))).toBe(false);
    await expect(verifyUpstreamIssueAvailable(target, 17, f.run)).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
    await settleUpstreamIssueClaim(target, receipt, f.run);
    expect(f.state.comments[0].body).toContain('no longer actively working');
    await settleUpstreamIssueClaim(target, receipt, f.run);
    expect(f.run.mock.calls.filter(([args]) => args.includes('PATCH'))).toHaveLength(1);
    await verifyUpstreamIssueAvailable(target, 17, f.run);
  });

  it('recovers an ambiguous POST through the exact readback, without another POST', async () => {
    const f = fakeForge();
    f.state.losePost = true;
    const receipt = await acquireUpstreamIssueClaim(target, 17, f.run, f.persist);
    expect(receipt.commentId).toBe(100);
    expect(f.run.mock.calls.filter(([args]) => args.includes('POST'))).toHaveLength(1);
    await settleUpstreamIssueClaim(target, receipt, f.run, 'https://github.com/owner/project/pull/99');
    expect(f.state.comments[0].body).toContain('I submitted a pull request for this issue: https://github.com/owner/project/pull/99');
  });

  it('never starts work when the comment cannot be published or verified', async () => {
    const f = fakeForge();
    f.state.forbidden = true;
    await expect(acquireUpstreamIssueClaim(target, 17, f.run, f.persist)).rejects.toMatchObject({ code: 'UPSTREAM_CLAIM_UNAVAILABLE' });
    expect(f.state.comments).toEqual([]);
    expect(f.persist).toHaveBeenCalledTimes(1);
    expect(f.run.mock.calls.filter(([args]) => args.includes('POST'))).toHaveLength(1);
  });

  it('loses a concurrent same-login claim and releases only its own exact marker', async () => {
    const f = fakeForge();
    f.state.beforePost = () => f.state.comments.push(row(99, marker));
    await expect(acquireUpstreamIssueClaim(target, 17, f.run, f.persist)).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
    await settleUpstreamIssueClaim(target, f.receipt(), f.run);
    expect(f.state.comments[0].body).toBe(marker);
    expect(f.state.comments[1].body).toContain('no longer actively working');
  });

  it.each([
    row(2, marker, { id: 66, login: 'other', type: 'User' }),
    row(3, "I'm working on this now.", { id: 66, login: 'human', type: 'User' }),
  ])('does not publish over another contributor claim', async comment => {
    const f = fakeForge({ comments: [comment] });
    await expect(acquireUpstreamIssueClaim(target, 17, f.run, f.persist)).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
    expect(f.persist).not.toHaveBeenCalled();
    expect(f.run.mock.calls.some(([args]) => args.includes('POST'))).toBe(false);
  });

  it('does not trust a different issue, repository, or author and never edits a changed marker', async () => {
    const f = fakeForge();
    const receipt = await acquireUpstreamIssueClaim(target, 17, f.run, f.persist);
    await expect(settleUpstreamIssueClaim({ ...target, repositoryId: 12 }, receipt, f.run)).rejects.toThrow();
    await expect(settleUpstreamIssueClaim(target, receipt, f.run, 'https://github.com/owner/other/pull/99')).rejects.toThrow();
    f.state.actor = { id: 99, login: actor.login };
    await expect(settleUpstreamIssueClaim(target, receipt, f.run)).rejects.toThrow();
    f.state.actor = actor;
    f.state.comments[0].body = 'Modified externally';
    await expect(settleUpstreamIssueClaim(target, receipt, f.run)).rejects.toThrow();
    expect(f.run.mock.calls.some(([args]) => args.includes('PATCH'))).toBe(false);
  });

  it('fails closed on incomplete comments, assignment, or existing labels', async () => {
    const f = fakeForge();
    f.state.rejectRead = true;
    await expect(verifyUpstreamIssueAvailable(target, 17, f.run)).rejects.toMatchObject({ code: 'UPSTREAM_CLAIM_UNAVAILABLE' });
    f.state.rejectRead = false;
    f.state.issue.assignees = [{ id: 99 }];
    await expect(verifyUpstreamIssueAvailable(target, 17, f.run)).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
    f.state.issue.assignees = [];
    f.state.issue.labels = [{ name: 'in-progress' }];
    await expect(verifyUpstreamIssueAvailable(target, 17, f.run)).rejects.toMatchObject({ code: 'ISSUE_IN_FLIGHT' });
  });
});
