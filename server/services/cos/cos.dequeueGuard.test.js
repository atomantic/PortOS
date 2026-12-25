/**
 * #5644 — the CoS scheduler fires `dequeueNextTask` from ~10 timer/setImmediate
 * callbacks. Those run outside the Express request lifecycle, so a rejection
 * inside the cycle (a corrupt `cos-state.json`, a provider-list fetch that
 * throws, a runner transport error) has nowhere to bubble: it escapes as an
 * unhandled rejection, which `setupProcessErrorHandlers` classifies
 * `severity: 'critical'` and broadcasts to every connected browser.
 *
 * This drives the real listener registered by `init()` with a
 * `loadState` that rejects, and asserts each failed cycle is logged and never
 * reaches the process-level unhandled-rejection handler.
 *
 * The same seam covers #25333: a cycle or immediate spawn triggered inside a
 * Git mutation scope must not inherit it.
 *
 * Lives in its own file because the `cosState.js` partial mock is module-wide
 * and cos.test.js exercises the real state helpers.
 */

import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

const STATE_ERROR = 'corrupt cos-state.json';

// Runs inside every scheduled cycle's first state read, i.e. in its async context.
const probe = vi.hoisted(() => ({ run: null, handBack: null }));

vi.mock('../blockedPrRemediation.js', () => ({
  handBackBlockedPrRemediation: vi.fn(async (data) => probe.handBack?.(data)),
}));

vi.mock('./cosState.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ensureDirectories: vi.fn(async () => {}),
  isDaemonRunning: () => true,
  loadState: vi.fn(async () => {
    await probe.run?.();
    throw new Error(STATE_ERROR);
  }),
}));

const { init } = await import('./cos.js');
const { cosEvents } = await import('./cosEvents.js');
const { withGitMutationLifetime } = await import('../../lib/gitMutationLifetime.js');
const { execGit } = await import('../../lib/execGit.js');
const { resolveTaskStatusTransition } = await import('../../lib/taskStatusTransition.js');

// One macrotask turn is enough: the listener schedules with setImmediate and the
// wrapper's .catch settles on the microtask queue right after.
const drainScheduled = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));

// Wire CoS listeners once for the file so every test passes both in isolation
// and in the full suite. init() reads state at the end (mocked to reject),
// after every listener is already attached.
beforeAll(async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  await init().catch(() => {});
  errorSpy.mockRestore();
});

afterEach(() => {
  probe.run = null;
  probe.handBack = null;
  vi.restoreAllMocks();
});

describe('scheduleDequeue — rejections stay inside the cycle (#5644)', () => {
  it('logs a rejecting dequeue cycle instead of leaking an unhandled rejection', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Independent event sources, so a guard added to only one of them fails.
    cosEvents.emit('tasks:changed', { action: 'approved' });
    // A completed task returned to pending must wake this real listener (#12058).
    cosEvents.emit('tasks:changed', {
      action: resolveTaskStatusTransition('completed', 'pending').action,
      previousStatus: 'completed',
      task: { id: 'task-revived', status: 'pending' }
    });
    await drainScheduled();

    process.off('unhandledRejection', onUnhandled);

    expect(unhandled, 'no rejection may escape the scheduled callback').toEqual([]);
    const logged = errorSpy.mock.calls
      .map(args => args.join(' '))
      .filter(line => line.includes('CoS dequeue cycle failed'));
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain(STATE_ERROR);
  });
});

describe('scheduled spawns leave the triggering Git scope (#25333)', () => {
  it('lets the dequeue and the immediate spawn run Git after the scope closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const git = () => execGit(['--version'], process.cwd()).then(() => 'ran', err => err.code);
    const results = [];
    probe.run = async () => { results.push(await git()); };

    let lateCall;
    await withGitMutationLifetime(async () => {
      lateCall = new Promise(resolve => setImmediate(() => resolve(git())));
      cosEvents.emit('tasks:changed', { action: 'added', type: 'user', task: { id: 'task-resolver', status: 'pending' } });
    });

    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results).toEqual(['ran', 'ran']);
    expect(await lateCall).toBe('GIT_MUTATION_LIFETIME_CLOSED');
  });

  it('lets agent:completed dequeue and blocked-task PR hand-back run Git after the scope closed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const git = () => execGit(['--version'], process.cwd()).then(() => 'ran', err => err.code);
    const dequeueResults = [];
    const handBackResults = [];
    const afterScopeClosed = Promise.withResolvers();
    probe.run = async () => { dequeueResults.push(await git()); };
    probe.handBack = async () => {
      // Wait until the enclosing Git mutation lifetime has closed so inheriting
      // it causes execGit to reject with GIT_MUTATION_LIFETIME_CLOSED.
      await afterScopeClosed.promise;
      handBackResults.push(await git());
    };

    let lateCall;
    await withGitMutationLifetime(async () => {
      lateCall = new Promise(resolve => setImmediate(() => resolve(git())));
      cosEvents.emit('agent:completed', { id: 'agent-refused', taskId: 'task-refused', result: { success: false } });
      cosEvents.emit('tasks:changed', {
        action: 'updated',
        type: 'internal',
        previousStatus: 'pending',
        task: { id: 'task-pr', status: 'blocked', metadata: { prRemediationFollowUp: true } },
      });
    });
    afterScopeClosed.resolve();

    await vi.waitFor(() => {
      expect(dequeueResults).toHaveLength(1);
      expect(handBackResults).toHaveLength(1);
    });
    expect(dequeueResults).toEqual(['ran']);
    expect(handBackResults).toEqual(['ran']);
    expect(await lateCall).toBe('GIT_MUTATION_LIFETIME_CLOSED');
  });
});
