import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from '../../../lib/router/index.js';
import { Toaster, toast } from '../../ui/Toast';
import { getRuns, deleteRun, deleteFailedRuns, getRunPrompt, getRunOutput } from '../../../services/apiRuns.js';
import socket from '../../../services/socket';
import RunsTab, { runLogProcessName } from './RunsTab';

vi.mock('../../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../../ui/ProcessLogModal', () => ({ default: () => null }));
vi.mock('../../../services/apiRuns.js', () => ({
  getRuns: vi.fn(async (_limit, _offset, source, { status }) => {
    const runs = [failedRun, runningRun].filter(run =>
      (source === 'all' || source === run.source) && (status === 'all' || status === (run.success === false ? 'failed' : 'running')));
    return { runs, total: runs.length };
  }),
  getRun: vi.fn(),
  getRunPrompt: vi.fn().mockResolvedValue('Full prompt'),
  getRunOutput: vi.fn().mockResolvedValue('Full output'),
  stopRun: vi.fn(),
  deleteRun: vi.fn(),
  deleteFailedRuns: vi.fn(),
}));

const failedRun = {
  id: 'failed-example',
  source: 'cos-agent',
  success: false,
  providerName: 'Example provider',
  model: 'sample-model',
  prompt: 'Failed task',
  startTime: '2026-01-01T12:00:00Z',
  executionOptions: { requested: { serviceTier: 'fast' }, effective: { serviceTier: 'standard' } },
};
const runningRun = {
  ...failedRun,
  id: 'running-example',
  source: 'devtools',
  success: null,
  model: undefined,
  prompt: 'Running task',
};

function Location() {
  return <div data-testid="location">{useLocation().search}</div>;
}

const renderTab = (path = '/cos/runs') => render(
  <MemoryRouter initialEntries={[path]}>
    <Location />
    <RunsTab />
    <Toaster />
  </MemoryRouter>,
);

afterEach(() => act(() => toast.dismiss()));

describe('RunsTab details', () => {
  it('renders successful empty details even when the row has a prompt preview', async () => {
    const user = userEvent.setup();
    getRunPrompt.mockResolvedValueOnce('');
    getRunOutput.mockResolvedValueOnce('');
    renderTab();
    const row = within(await screen.findByTestId('run-row-failed-example'));
    const disclosure = row.getByRole('button', { expanded: false });
    await user.click(disclosure);
    const details = within(document.getElementById(disclosure.getAttribute('aria-controls')));

    expect(await details.findByText('(no prompt)')).toBeVisible();
    expect(details.getByText('(no output)')).toBeVisible();
    expect(details.queryByRole('status', { name: 'Loading run details' })).not.toBeInTheDocument();
  });

  it.each([
    ['prompt', getRunPrompt],
    ['output', getRunOutput],
  ])('shows an inline error when the %s read fails and recovers on Retry', async (field, read) => {
    const user = userEvent.setup();
    read.mockRejectedValueOnce(new Error(`Unavailable ${field}`));
    renderTab();
    const row = within(await screen.findByTestId('run-row-failed-example'));
    const disclosure = row.getByRole('button', { expanded: false });
    await user.click(disclosure);
    const details = within(document.getElementById(disclosure.getAttribute('aria-controls')));

    const error = within(await details.findByRole('alert'));
    expect(error.getByText(`Could not load run details — Unavailable ${field}`)).toBeVisible();
    expect(details.queryByText('(no output)')).not.toBeInTheDocument();
    await user.click(error.getByRole('button', { name: 'Retry' }));

    expect(await details.findByText('Full prompt')).toBeVisible();
    expect(details.getByText('Full output')).toBeVisible();
    expect(details.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('RunsTab accessibility', () => {
  it('exposes a native keyboard disclosure and separate, run-specific actions', async () => {
    const user = userEvent.setup();
    const { container } = renderTab();
    const failed = within(await screen.findByTestId('run-row-failed-example'));
    const running = within(screen.getByTestId('run-row-running-example'));
    const disclosure = failed.getByRole('button', { name: /Run details for Example provider/, expanded: false });
    const nextControls = [
      failed.getByRole('button', { name: 'View system logs for run Example provider sample-model (failed-example)' }),
      failed.getByRole('button', { name: 'Resume run Example provider sample-model (failed-example)' }),
      failed.getByRole('button', { name: 'Delete run Example provider sample-model (failed-example)' }),
      running.getByRole('button', { expanded: false }),
      running.getByRole('button', { name: 'Stop run Example provider (running-example)' }),
      running.getByRole('button', { name: 'Delete run Example provider (running-example)' }),
    ];
    expect(disclosure.tagName).toBe('BUTTON');
    expect(disclosure).toHaveAttribute('type', 'button');
    expect(disclosure).not.toHaveAttribute('aria-controls');
    expect(failed.getByText(/requested fast; effective standard/)).toBeVisible();

    disclosure.focus();
    await user.keyboard('{Enter}');
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(disclosure).toHaveAttribute('aria-controls', 'run-details-failed-example');
    expect(document.getElementById('run-details-failed-example')).toContainElement(await screen.findByText('Full output'));
    expect(container.querySelector(':is(button, [role="button"]) :is(button, [role="button"], a[href], [tabindex])')).toBeNull();

    await user.keyboard(' ');
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(disclosure).not.toHaveAttribute('aria-controls');
    expect(document.getElementById('run-details-failed-example')).toBeNull();
    for (const control of nextControls) {
      await user.tab();
      expect(control).toHaveFocus();
    }
  });

  it('requires a separate confirmation to stop and delete a running run', async () => {
    const user = userEvent.setup();
    deleteRun.mockResolvedValueOnce({ success: true });
    getRuns.mockResolvedValueOnce({ runs: [failedRun, runningRun], total: 2 });
    renderTab();
    const row = within(await screen.findByTestId('run-row-running-example'));
    const deleteButton = () => row.getByRole('button', { name: /^Delete run/ });

    deleteButton().focus();
    await user.keyboard('{Enter}');
    const confirmation = within(row.getByRole('group', { name: /^Confirm stop and delete run/ }));
    expect(confirmation.getByText('Stop and delete?')).toBeVisible();
    expect(row.queryByRole('button', { name: /^Stop run/ })).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(deleteRun).not.toHaveBeenCalled();

    await user.click(confirmation.getByRole('button', { name: 'Cancel' }));
    expect(deleteButton()).toBeVisible();
    expect(deleteRun).not.toHaveBeenCalled();

    await user.click(deleteButton());
    await user.click(row.getByRole('button', { name: 'Delete', exact: true }));
    expect(deleteRun).toHaveBeenCalledExactlyOnceWith(runningRun.id);
    expect(screen.queryByTestId('run-row-running-example')).not.toBeInTheDocument();
  });

  it('describes the install-wide scope and requires confirmation before clearing failed runs', async () => {
    const user = userEvent.setup();
    deleteFailedRuns.mockResolvedValueOnce({ deletedCount: 20 });
    getRuns.mockResolvedValueOnce({ runs: [failedRun, runningRun], total: 2 });
    renderTab();
    const clear = await screen.findByRole('button', { name: 'Clear Failed', exact: true });
    const question = 'Delete every failed run on this install? This removes their prompts and output.';

    await user.click(clear);
    const confirmation = screen.getByRole('group', { name: question });
    expect(confirmation).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(deleteFailedRuns).not.toHaveBeenCalled();

    await user.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('run-row-failed-example')).toBeVisible();
    expect(deleteFailedRuns).not.toHaveBeenCalled();

    await user.click(clear);
    await user.click(screen.getByRole('button', { name: 'Delete failed runs' }));
    expect(deleteFailedRuns).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('run-row-failed-example')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-row-running-example')).toBeVisible();
  });

  it('shows a run waiting on GitHub as waiting, with no failure and nothing to clear', async () => {
    getRuns.mockResolvedValueOnce({ total: 1, runs: [{ ...failedRun, id: 'waiting-example', outcome: 'waiting' }] });
    renderTab();

    expect(await screen.findByText('Waiting for GitHub')).toBeVisible();
    expect(screen.queryByText('Failed', { selector: 'span' })).not.toBeInTheDocument();
    expect(screen.queryByText('Run failed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear Failed', exact: true })).not.toBeInTheDocument();
  });

  it('copies the selected execution ID and announces success', async () => {
    const user = userEvent.setup();
    renderTab();
    const row = within(await screen.findByTestId('run-row-failed-example'));
    await user.click(row.getByRole('button', { expanded: false }));
    const copy = screen.getByRole('button', { name: 'Copy execution ID' });

    expect(copy).toHaveAttribute('type', 'button');
    expect(copy).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    await user.click(copy);

    expect(await navigator.clipboard.readText()).toBe(failedRun.id);
    expect(await screen.findByRole('status')).toHaveTextContent('Execution ID copied to clipboard');
  });

  it('restores URL filters and loads matching results past the first 100 while preserving other parameters', async () => {
    const user = userEvent.setup();
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ ...failedRun, id: `failed-${index}` }));
    getRuns.mockResolvedValueOnce({ runs: firstPage, total: 101 });
    getRuns.mockResolvedValueOnce({ runs: [{ ...failedRun, id: 'failed-100' }], total: 101 });
    renderTab('/cos/runs?source=cos-agent&status=failed&run=failed-0');

    expect(await screen.findByTestId('run-row-failed-0')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Chief of Staff', pressed: true })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Failed', pressed: true })).toBeVisible();
    expect(getRuns).toHaveBeenLastCalledWith(100, 0, 'cos-agent', expect.objectContaining({ status: 'failed' }));
    await user.click(screen.getByRole('button', { name: 'Load older runs' }));
    expect(await screen.findByTestId('run-row-failed-100')).toBeVisible();
    expect(screen.getByTestId('run-row-failed-0')).toBeVisible();
    expect(getRuns).toHaveBeenLastCalledWith(100, 100, 'cos-agent', expect.objectContaining({ status: 'failed' }));

    await user.click(screen.getByRole('button', { name: 'DevTools' }));
    expect(screen.getByTestId('location')).toHaveTextContent('?source=devtools&status=failed&run=failed-0');
    expect(await screen.findByText('No runs match the selected filters')).toBeVisible();
    expect(screen.queryByTestId('run-row-failed-100')).not.toBeInTheDocument();
    expect(getRuns).toHaveBeenLastCalledWith(100, 0, 'devtools', expect.objectContaining({ status: 'failed' }));
  });

  it('presses exactly the selected button in each named filter group', async () => {
    const user = userEvent.setup();
    renderTab();
    const source = within(await screen.findByRole('group', { name: 'Filter runs by source' }));
    const status = within(screen.getByRole('group', { name: 'Filter runs by status' }));
    const sourceButtons = ['All', 'DevTools', 'Chief of Staff'];
    const statusButtons = ['All Status', 'Success', 'Running', 'Failed'];
    const expectPressed = (group, names, active) => {
      for (const name of names) {
        expect(group.getByRole('button', { name, pressed: name === active })).toHaveAttribute('type', 'button');
      }
    };

    expectPressed(source, sourceButtons, 'All');
    expectPressed(status, statusButtons, 'All Status');
    await user.click(source.getByRole('button', { name: 'Chief of Staff' }));
    await user.click(await screen.findByRole('button', { name: 'Failed', pressed: false }));

    expectPressed(within(screen.getByRole('group', { name: 'Filter runs by source' })), sourceButtons, 'Chief of Staff');
    expectPressed(within(screen.getByRole('group', { name: 'Filter runs by status' })), statusButtons, 'Failed');
    expect(screen.getByTestId('run-row-failed-example')).toBeVisible();
    expect(screen.queryByTestId('run-row-running-example')).not.toBeInTheDocument();
  });
});

describe('RunsTab running-to-finished details', () => {
  const finishedRun = { ...runningRun, success: true };
  const openRunning = async () => {
    const user = userEvent.setup();
    const handlers = [];
    socket.on.mockImplementation((event, handler) => { if (event === 'system:activity') handlers.push(handler); });
    let finished = false;
    getRuns.mockImplementation(async () => ({ runs: [finished ? finishedRun : runningRun], total: 1 }));
    getRunOutput.mockClear();
    getRunOutput.mockImplementation(async () => (finished ? 'Real output' : ''));
    renderTab();
    const row = within(await screen.findByTestId('run-row-running-example'));
    await user.click(row.getByRole('button', { expanded: false }));
    await screen.findByText('Full prompt');
    const finish = async () => {
      finished = true;
      await act(async () => { handlers.forEach(handler => handler()); });
    };
    return { user, row, finish };
  };

  it('shows the real output when an expanded run finishes', async () => {
    const { finish } = await openRunning();
    await finish();
    expect(await screen.findByText('Real output')).toBeVisible();
    expect(getRunOutput).toHaveBeenCalledTimes(2);
  });

  it('re-reads on reopen after finishing while collapsed, then caches settled details', async () => {
    const { user, row, finish } = await openRunning();
    await user.click(row.getByRole('button', { expanded: true }));
    await finish();
    await screen.findByText('Succeeded');
    await user.click(row.getByRole('button', { expanded: false }));
    expect(await screen.findByText('Real output')).toBeVisible();
    const reads = getRunOutput.mock.calls.length;
    await user.click(row.getByRole('button', { expanded: true }));
    await user.click(row.getByRole('button', { expanded: false }));
    expect(await screen.findByText('Real output')).toBeVisible();
    expect(getRunOutput).toHaveBeenCalledTimes(reads);
  });
});

describe('runLogProcessName', () => {
  it('maps cos-agent runs to the portos-cos process', () => {
    expect(runLogProcessName('cos-agent')).toBe('portos-cos');
  });

  it('maps devtools and unknown sources to the main portos-server process', () => {
    expect(runLogProcessName('devtools')).toBe('portos-server');
    expect(runLogProcessName(undefined)).toBe('portos-server');
  });
});
