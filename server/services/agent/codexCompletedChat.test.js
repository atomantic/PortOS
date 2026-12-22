import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import {
  archiveMarkedCodexThread, canArchiveCompletedCodexAgent, codexArchivePrompt,
  hasVerifiedCodexMerge, isPublishedReleaseReceipt, prepareCodexChatBinding, reportedReleaseTag,
} from './codexCompletedChat.js';

const token = '3b600000-0000-4000-8000-000000000003';
const id = '3b600000-0000-4000-8000-000000000004';
const cwd = resolve('example-repo');
const binding = { token, cwd, sourceKind: 'exec' };
const startedAt = '2026-10-01T10:00:02.000Z';
const completedAt = '2026-10-01T11:00:02.000Z';
const root = { id, cwd, source: 'exec', preview: codexArchivePrompt(binding, 'Example task'),
  createdAt: Date.parse(startedAt) / 1000, updatedAt: Date.parse(completedAt) / 1000,
  status: { type: 'notLoaded' } };
const different = { ...root, id: token, preview: 'An unrelated chat in the same checkout' };
const branch = 'claim/issue-42';
const prUrl = 'https://github.com/example/repo/pull/42';
const proof = { branch, status: 'verified', prUrl, committedIntegrationVerified: true, reason: 'already-absent-merged' };

const requestFor = (rows, readThread = root, nextCursor = null) => vi.fn(async method => {
  if (method === 'thread/list') return { data: rows, nextCursor };
  if (method === 'thread/read') return { thread: readThread };
  if (method === 'thread/archive') return {};
  throw new Error(`Unexpected operation: ${method}`);
});

const archive = (request, stillAllowed = async () => true) => archiveMarkedCodexThread({ request, binding, startedAt, completedAt, stillAllowed });

describe('PortOS Codex chat archive', () => {
  it('marks new local native launches without changing an unselected or resumed launch', async () => {
    const options = { enabled: true, provider: { type: 'tui', command: 'codex' }, workspacePath: process.cwd() };
    const identity = await prepareCodexChatBinding(options);
    expect(identity).toMatchObject({ sourceKind: 'cli', token: expect.any(String) });
    expect(codexArchivePrompt(identity, 'Task')).toBe(`PortOS-run:${identity.token}\n\nTask`);
    expect(await prepareCodexChatBinding({ ...options, enabled: false })).toBeNull();
    expect(await prepareCodexChatBinding({ ...options, provider: { ...options.provider, args: ['resume', id] } })).toBeNull();
    expect(codexArchivePrompt(null, 'Task')).toBe('Task');
  });

  it('archives one exact marked root through Codex, not another chat at the same cwd', async () => {
    const request = requestFor([different, root]);
    expect(await archive(request)).toBe(id);
    expect(request.mock.calls).toEqual([
      ['thread/list', { cwd, sourceKinds: ['exec'], limit: 25, useStateDbOnly: true }],
      ['thread/read', { threadId: id, includeTurns: false }],
      ['thread/archive', { threadId: id }],
    ]);
  });

  it.each([
    ['no exact preview', [different], root, null],
    ['copied marker', [root, { ...root, id: token }], root, null],
    ['truncated inventory', [root], root, 'more'],
    ['different cwd', [{ ...root, cwd: resolve('another') }], root, null],
    ['different source', [{ ...root, source: 'cli' }], root, null],
    ['fork', [{ ...root, forkedFromId: token }], root, null],
    ['resumed session', [{ ...root, createdAt: root.createdAt - 10 }], root, null],
    ['active thread', [root], { ...root, status: { type: 'active' } }, null],
    ['updated after the run', [{ ...root, updatedAt: root.updatedAt + 50 }], { ...root, updatedAt: root.updatedAt + 50 }, null],
  ])('does not archive: %s', async (_label, rows, latest, cursor) => {
    const request = requestFor(rows, latest, cursor);
    expect(await archive(request)).toBeNull();
    expect(request.mock.calls.some(([name]) => name === 'thread/archive')).toBe(false);
  });

  it('archives a unique match on a later native page', async () => {
    const request = requestFor([root]).mockResolvedValueOnce({ data: [different], nextCursor: 'page-two' });
    expect(await archive(request)).toBe(id);
    expect(request).toHaveBeenCalledWith('thread/list', { cwd, sourceKinds: ['exec'], limit: 25, useStateDbOnly: true, cursor: 'page-two' });
  });

  it('fails closed on a duplicate marker across native pages', async () => {
    const request = requestFor([{ ...root, id: token }]).mockResolvedValueOnce({ data: [root], nextCursor: 'page-two' });
    expect(await archive(request)).toBeNull();
    expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/list']);
  });

  it('checks the owner opt-in again immediately before archiving', async () => {
    const request = requestFor([root]);
    expect(await archive(request, async () => false)).toBeNull();
    expect(request).not.toHaveBeenCalledWith('thread/archive', expect.anything());
  });

  it('requires independently verified merges on every bound claim branch', () => {
    const agent = { metadata: { claimBranches: [branch], cleanupOutcomes: { a: proof } } };
    expect(hasVerifiedCodexMerge(agent)).toBe(true);
    expect(hasVerifiedCodexMerge({ metadata: { ...agent.metadata, cleanupOutcomes: { a: { ...proof, reason: 'already-absent-integrated' } } } })).toBe(false);
    expect(hasVerifiedCodexMerge({ metadata: { ...agent.metadata, claimBranches: [branch, 'claim/issue-43'] } })).toBe(false);
    const result = { verified: true, observed: { prState: 'OPEN', prUrl } };
    expect(hasVerifiedCodexMerge({ metadata: { claimBranches: [branch] } }, result)).toBe(false);
  });

  it('only permits an inactive, successful run on the same install with completed task state', () => {
    const agent = { taskId: 'task-42', status: 'completed', metadata: { instanceId: 'example', codexArchiveBinding: binding },
      result: { executionSuccess: true, validationPassed: true } };
    const task = { id: agent.taskId, status: 'completed' };
    const snapshot = { agent, task, instanceId: 'example', active: false, enabled: true };
    expect(canArchiveCompletedCodexAgent(snapshot)).toBe(true);
    for (const override of [{ enabled: false }, { active: true }, { instanceId: 'another' },
      { task: { ...task, status: 'blocked' } }, { agent: { ...agent, result: { executionSuccess: false } } }]) {
      expect(canArchiveCompletedCodexAgent({ ...snapshot, ...override })).toBe(false);
    }
  });

  it('uses a single exact release tag as a hint for lookup on the managed origin', () => {
    const origin = { host: 'github.com', fullName: 'example/repo', isGithub: true };
    const url = 'https://github.com/example/repo/releases/tag/v1.2.3';
    expect(reportedReleaseTag(`Published [release](${url})`, origin)).toBe('v1.2.3');
    expect(reportedReleaseTag(`${url} ${url.replace('1.2.3', '1.2.4')}`, origin)).toBeNull();
    expect(reportedReleaseTag(url.replace('/example/', '/alien/'), origin)).toBeNull();
    expect(reportedReleaseTag('Published v1.2.3', origin)).toBeNull();
    const release = { tag_name: 'v1.2.3', draft: false, published_at: '2026-10-01T10:30:00.000Z' };
    const run = { startedAt, completedAt };
    expect(isPublishedReleaseReceipt(release, 'v1.2.3', run)).toBe(true);
    expect(isPublishedReleaseReceipt({ ...release, draft: true }, 'v1.2.3', run)).toBe(false);
    expect(isPublishedReleaseReceipt({ ...release, published_at: '2026-10-01T09:00:00.000Z' }, 'v1.2.3', run)).toBe(false);
    expect(isPublishedReleaseReceipt(release, 'v1.2.4', run)).toBe(false);
  });
});
