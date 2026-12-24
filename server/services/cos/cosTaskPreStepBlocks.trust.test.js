import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ screen: vi.fn() }));
vi.mock('../apps.js', () => ({ getActiveApps: vi.fn() }));
vi.mock('./cosState.js', () => ({ readAgentsStateForSafetyCheck: vi.fn(async () => ({ trusted: true, agents: {} })) }));
vi.mock('../codeReview.js', () => ({ getCodeReviewDefaults: vi.fn() }));
vi.mock('./cosEvents.js', () => ({ emitLog: vi.fn() }));
vi.mock('../github/github.js', () => ({ execGh: vi.fn() }));
vi.mock('../../lib/gitRemote.js', () => ({ getOriginInfo: vi.fn(async () => ({ host: 'github.com' })) }));
const reconcileIssues = vi.hoisted(() => vi.fn());
vi.mock('../issueReconcile.js', async original => ({ ...await original(), reconcile: reconcileIssues }));
vi.mock('../forgeExecOptions.js', () => ({ resolveForgeExecOptions: vi.fn(async () => ({ cwd: '/repo', env: {} })) }));
vi.mock('../forgeMaintenanceEvidence.js', () => ({ screenForgeMaintenance: mock.screen }));
import { resolveIssueReconcileBlock } from './cosTaskPreStepBlocks.js';
import { emitLog } from './cosEvents.js';

describe('issue-reconcile screening hold logging', () => {
  const app = { id: 'example', name: 'Example', repoPath: '/repo' };
  const heldLog = () => emitLog.mock.calls.find(([, message]) => message.startsWith('issue-reconcile held:'));
  beforeEach(() => {
    vi.clearAllMocks();
    reconcileIssues.mockResolvedValue({
      forge: 'github', repoSpec: 'github.com/example/project', fullName: 'example/project',
      zombies: [{ number: 3 }], stalled: [], reserved: [], abandoned: [],
    });
  });

  it('logs the deliberate maintenance-discussion hold at info', async () => {
    mock.screen.mockResolvedValue({ ok: false, code: 'maintenance-discussion-deferred' });
    expect(await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, { parkPerpetual: vi.fn() })).toEqual({ skip: true });
    expect(heldLog()[0]).toBe('info');
  });

  it('keeps any other screening failure at warn', async () => {
    mock.screen.mockResolvedValue({ ok: false, code: 'unavailable' });
    await resolveIssueReconcileBlock(app, 'issue-reconcile', {}, { parkPerpetual: vi.fn() });
    expect(heldLog()[0]).toBe('warn');
  });
});
