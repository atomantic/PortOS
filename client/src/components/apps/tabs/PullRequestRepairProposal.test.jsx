import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';

const { toastMock } = vi.hoisted(() => {
  const fn = vi.fn();
  fn.success = vi.fn();
  fn.error = vi.fn();
  return { toastMock: fn };
});

const { copyToClipboard } = vi.hoisted(() => ({
  copyToClipboard: vi.fn(),
}));

const { refreshSlot, refreshOptions } = vi.hoisted(() => ({
  refreshSlot: { active: false, pending: false, device: null, refusal: null, clearRefusal: vi.fn(), start: vi.fn(), cancel: vi.fn() },
  refreshOptions: {},
}));

vi.mock('../../ui/Toast', () => ({ default: toastMock }));
vi.mock('../../../lib/clipboard.js', () => ({ copyToClipboard }));
vi.mock('../useForgeScopeRefresh', () => ({
  default: (options) => { refreshOptions.current = options; return refreshSlot; },
}));
vi.mock('../../../services/apiApps.js', () => ({
  applyAppPullRequestRepair: vi.fn(),
  proposeAppPullRequestRepair: vi.fn(),
  startAppPullRequestResolution: vi.fn(),
  getAppPullRequestResolution: vi.fn(),
}));

import {
  applyAppPullRequestRepair,
  proposeAppPullRequestRepair,
  getAppPullRequestResolution,
} from '../../../services/apiApps.js';
import PullRequestRepairProposal from './PullRequestRepairProposal';

const HEAD_SHA = 'a'.repeat(40);

const PULL_REQUEST = {
  number: 42,
  title: 'Fix contributor test',
  url: 'https://github.com/acme/widget/pull/42',
  headSha: HEAD_SHA,
  repairProposalEligible: true,
};

const PROPOSAL = {
  id: 'proposal-1',
  digest: 'e'.repeat(64),
  repository: 'contributor/widget',
  branch: 'fix-test',
  headSha: HEAD_SHA,
  paths: ['src/save.js'],
};

const REPORT = {
  headSha: HEAD_SHA,
  canEdit: true,
  diagnosis: 'The save helper omits the trailing newline.',
  edits: [{ path: 'src/save.js', before: 'return text;', after: 'return `${text}\\n`;' }],
  rejected: [],
  verification: 'Run npm test -- src/save.test.js',
  patch: '--- a/src/save.js\n+++ b/src/save.js\n@@ -1 +1 @@\n-return text;\n+return `${text}\\n`;',
  applyProposal: PROPOSAL,
};

beforeEach(() => {
  Object.assign(refreshSlot, { active: false, pending: false, device: null, refusal: null });
  refreshSlot.start.mockClear();
  refreshSlot.cancel.mockClear();
  proposeAppPullRequestRepair.mockResolvedValue(REPORT);
  applyAppPullRequestRepair.mockResolvedValue({ applied: true, commit: 'b'.repeat(40), pullRequestCurrent: true });
  getAppPullRequestResolution.mockResolvedValue({ id: 'res-1', status: 'running', active: true, message: 'Running checks.' });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('PullRequestRepairProposal', () => {
  it('omits the repeated three-sentence policy paragraph from mounted rows', () => {
    render(<PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} />);

    expect(screen.queryByText(/Resolve authorizes scoped repairs on a verified branch/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Preview is read-only until separately confirmed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No contributor code runs on this machine/)).not.toBeInTheDocument();
  });

  it('surfaces polling errors inline with a Check status button that clears the alert on recovery', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onApplied = vi.fn();
    getAppPullRequestResolution
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce({ id: 'res-1', status: 'merged', active: false, message: 'Merged cleanly.' });

    render(
      <PullRequestRepairProposal
        appId="app-1"
        pullRequest={{
          ...PULL_REQUEST,
          repairResolution: { id: 'res-1', status: 'running', active: true, message: 'Waiting for CI.', attempts: 1 },
        }}
        onApplied={onApplied}
      />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(screen.getByRole('alert')).toHaveTextContent(/Could not check resolution status: Network offline/);
    const checkBtn = screen.getByRole('button', { name: 'Check status' });

    await act(async () => {
      fireEvent.click(checkBtn);
    });

    expect(getAppPullRequestResolution).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Merged cleanly.');
    expect(onApplied).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('hides the consumed Apply button and shows Refresh request and Preview fresh proposal on apply rejection', async () => {
    const onApplied = vi.fn();
    applyAppPullRequestRepair.mockRejectedValueOnce(new Error('Upstream timeout'));
    proposeAppPullRequestRepair
      .mockResolvedValueOnce(REPORT)
      .mockResolvedValueOnce({
        ...REPORT,
        diagnosis: 'Fresh diagnosis after timeout.',
        applyProposal: { ...PROPOSAL, id: 'proposal-2' },
      });

    render(<PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} onApplied={onApplied} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply verified patch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commit verified patch' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Upstream timeout');
    expect(screen.queryByRole('button', { name: 'Apply verified patch' })).not.toBeInTheDocument();
    expect(screen.getByText(/one-time proposal was consumed/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh request' }));
    expect(onApplied).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Preview fresh proposal' }));
    expect(await screen.findByText('Fresh diagnosis after timeout.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply verified patch' })).toBeInTheDocument();
    expect(applyAppPullRequestRepair).toHaveBeenCalledTimes(1);
  });

  it('shows an explicit error and recovery controls when apply returns applied: false', async () => {
    const onApplied = vi.fn();
    applyAppPullRequestRepair.mockResolvedValueOnce({ applied: false, message: 'Head moved before commit.' });

    render(<PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} onApplied={onApplied} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply verified patch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commit verified patch' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Head moved before commit.');
    expect(screen.queryByRole('button', { name: 'Apply verified patch' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh request' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview fresh proposal' })).toBeInTheDocument();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('renders ForgeScopeFix when apply rejects with FORGE_TOKEN_SCOPE_MISSING and recovers after token refresh', async () => {
    const onApplied = vi.fn();
    applyAppPullRequestRepair.mockRejectedValueOnce(Object.assign(
      new Error('Missing workflow scope on token'),
      {
        code: 'FORGE_TOKEN_SCOPE_MISSING',
        context: {
          host: 'github.com',
          scopes: ['workflow'],
          command: 'gh auth refresh -h github.com -s workflow',
          refreshable: true,
        },
      },
    ));

    render(<PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} onApplied={onApplied} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply verified patch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commit verified patch' }));

    expect(await screen.findByText(/github\.com token is missing the workflow scope/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Authorize workflow/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh request' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview fresh proposal' })).toBeInTheDocument();

    act(() => refreshOptions.current.onRefreshed());

    expect(screen.queryByText(/token is missing the workflow scope/)).not.toBeInTheDocument();
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('preview a fresh proposal'));
    expect(onApplied).toHaveBeenCalledTimes(1);
  });

  it('copies formatted Markdown for Copy proposal and keeps raw diff for Copy patch', async () => {
    render(<PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy proposal' }));

    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledTimes(1));
    const [copiedMarkdown, label] = copyToClipboard.mock.calls[0];
    expect(label).toBe('Repair proposal copied');
    expect(copiedMarkdown).toContain(`Commit: \`${HEAD_SHA}\``);
    expect(copiedMarkdown).toContain('#### Diagnosis');
    expect(copiedMarkdown).toContain(REPORT.diagnosis);
    expect(copiedMarkdown).toContain('```diff');
    expect(copiedMarkdown).toContain(REPORT.patch);
    expect(copiedMarkdown).toContain('#### Verification');
    expect(copiedMarkdown).toContain(REPORT.verification);
    expect(() => JSON.parse(copiedMarkdown)).toThrow();

    fireEvent.click(screen.getByRole('button', { name: 'Copy patch' }));
    expect(copyToClipboard).toHaveBeenLastCalledWith(REPORT.patch, 'Patch copied');
  });

  it('copies edit blocks in Markdown when no unified patch is present', async () => {
    proposeAppPullRequestRepair.mockResolvedValueOnce({ ...REPORT, patch: null });
    render(<PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy proposal' }));

    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledTimes(1));
    const [copiedMarkdown] = copyToClipboard.mock.calls[0];
    expect(copiedMarkdown).toContain('#### Proposed edits');
    expect(copiedMarkdown).toContain('##### `src/save.js`');
    expect(copiedMarkdown).toContain('return text;');
    expect(copiedMarkdown).toContain('return `${text}\\n`;');
  });

  it('preserves final blank context lines and trailing whitespace in Copy proposal Markdown without altering Copy patch', async () => {
    const patchWithBlankContext = '--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n-old\n+new  \n \n';
    proposeAppPullRequestRepair.mockResolvedValueOnce({ ...REPORT, patch: patchWithBlankContext });
    render(<PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy proposal' }));

    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledTimes(1));
    const [copiedMarkdown] = copyToClipboard.mock.calls[0];
    const diffBlockMatch = copiedMarkdown.match(/```diff\n([\s\S]*?)```/);
    expect(diffBlockMatch).not.toBeNull();
    expect(diffBlockMatch[1]).toBe(patchWithBlankContext);

    fireEvent.click(screen.getByRole('button', { name: 'Copy patch' }));
    expect(copyToClipboard).toHaveBeenLastCalledWith(patchWithBlankContext, 'Patch copied');
  });

  it('hides Preview fresh proposal while keeping Refresh request when eligibility becomes false on same-head rerender', async () => {
    const onApplied = vi.fn();
    applyAppPullRequestRepair.mockRejectedValueOnce(new Error('Apply request timed out'));

    const { rerender } = render(
      <PullRequestRepairProposal appId="app-1" pullRequest={PULL_REQUEST} onApplied={onApplied} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply verified patch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Commit verified patch' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Apply request timed out');
    expect(screen.getByRole('button', { name: 'Preview fresh proposal' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh request' })).toBeInTheDocument();

    rerender(
      <PullRequestRepairProposal
        appId="app-1"
        pullRequest={{
          ...PULL_REQUEST,
          repairProposalEligible: false,
          repairResolution: { id: 'res-1', status: 'needs-manual', active: false, message: 'Awaiting manual check.' },
        }}
        onApplied={onApplied}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Preview repair proposal' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Preview fresh proposal' })).not.toBeInTheDocument();
    const refreshBtn = screen.getByRole('button', { name: 'Refresh request' });
    expect(refreshBtn).toBeEnabled();
    fireEvent.click(refreshBtn);
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(proposeAppPullRequestRepair).toHaveBeenCalledTimes(1);
  });
});
