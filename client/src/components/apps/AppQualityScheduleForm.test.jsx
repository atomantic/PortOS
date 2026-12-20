import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, RouterProvider, createMemoryRouter } from '../../lib/router/index.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import AppQualityScheduleForm from './AppQualityScheduleForm';
import { findEnabledByRole } from '../../test/enabledBarrier.js';

vi.mock('../../services/apiApps', () => ({
  getAppQualitySchedule: vi.fn(),
  previewAppQualitySchedule: vi.fn(),
  applyAppQualitySchedule: vi.fn(),
}));
vi.mock('../ui/Toast');

import { applyAppQualitySchedule, getAppQualitySchedule, previewAppQualitySchedule } from '../../services/apiApps';
import toast from '../ui/Toast';

// The server resolves the whole bag, so the form never fills a default itself.
const OPTIONS = { checksPerDay: null, windowStartHour: 0, windowEndHour: 23, claimBetween: true, claimOffsetHours: 3, claimTaskType: 'claim-work', padBeforeHours: 1, padAfterHours: 2, fileIssues: null };

const response = (overrides = {}) => ({
  checks: [
    { taskType: 'security', label: 'Security', applicable: true, reason: null },
    { taskType: 'accessibility', label: 'Accessibility', applicable: false, reason: 'no user interface found in this repository' },
  ],
  capabilities: { ui: false, tests: true },
  scanned: 120,
  complete: true,
  claimTaskTypes: ['claim-work', 'claim-issue', 'plan-task'],
  busySources: [{ taskType: 'do-release', cron: '30 3 * * *', origin: 'app' }],
  plan: {
    checksPerDay: 1,
    slots: [{ taskType: 'security', label: 'Security', day: 1, hour: 9, fileIssues: true, cron: '0 9 * * 1' }],
    claim: { taskType: 'claim-work', hours: [12], gapHours: [3], cron: '0 12 * * *' },
    warnings: [],
    options: OPTIONS,
  },
  ...overrides,
});

const app = { id: 'example-app', name: 'Example App' };
const renderForm = () => render(<MemoryRouter><AppQualityScheduleForm app={app} /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  getAppQualitySchedule.mockResolvedValue(response());
  previewAppQualitySchedule.mockImplementation(async () => response());
  applyAppQualitySchedule.mockImplementation(async () => response());
});

describe('AppQualityScheduleForm', () => {
  it('keeps the intended selection when the plan comes back empty', async () => {
    const empty = response({
      selectedTaskTypes: ['security'],
      selectedFileIssuesByType: { security: true },
      plan: { checksPerDay: 0, slots: [], claim: null, warnings: ['Not enough unoccupied hours'], options: OPTIONS },
    });
    getAppQualitySchedule.mockResolvedValue(empty);
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    expect(screen.getByLabelText('Security')).toBeChecked();
  });

  it('renders the planned week and says which checks the repository skipped', async () => {
    renderForm();
    expect(await screen.findByRole('heading', { name: 'Weekly quality schedule' })).toBeInTheDocument();
    expect(screen.getByText(/1 of 2 checks apply to this repository/)).toBeInTheDocument();
    // The planned week, not just the checkbox list, names the check and its hour.
    const week = screen.getByRole('table');
    expect(within(week).getByText('Mon')).toBeInTheDocument();
    expect(within(week).getByText('09:00')).toBeInTheDocument();
    expect(within(week).getByText(/Security/)).toBeInTheDocument();
    expect(screen.getByText(/no user interface found in this repository/)).toBeInTheDocument();
    expect(screen.getByText(/Planned around 1 existing job/)).toBeInTheDocument();
  });

  it('writes nothing until Apply is pressed', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.change(screen.getByLabelText('Checks per day'), { target: { value: '2' } });
    await waitFor(() => expect(previewAppQualitySchedule).toHaveBeenCalled());
    expect(applyAppQualitySchedule).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Apply schedule/ }));
    await waitFor(() => expect(applyAppQualitySchedule).toHaveBeenCalled());
    expect(applyAppQualitySchedule.mock.calls[0][1]).toMatchObject({ taskTypes: ['security'], checksPerDay: 2 });
    expect(toast.success).toHaveBeenCalled();
  });

  it('singularizes the saved-check toast for a one-check plan', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.click(screen.getByRole('button', { name: /Apply schedule/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Scheduled 1 quality check across the week'));
  });

  it('says no checks are selected instead of spreading over zero days', async () => {
    previewAppQualitySchedule.mockImplementation(async (_id, body) => response(body?.taskTypes?.length ? {} : {
      plan: { checksPerDay: 0, slots: [], claim: null, warnings: [], options: OPTIONS },
    }));
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.click(screen.getByLabelText('Security'));
    expect(await screen.findByText(/No checks selected\./)).toBeInTheDocument();
    expect(screen.queryByText(/Spread over 0 days/)).not.toBeInTheDocument();
  });

  it('asks for one plan after a burst of edits, not one per keystroke', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    // Arrow-keying a 24-option hour select fires a change per step; each
    // preview behind it is a repository scan and a database read.
    const earliest = screen.getByLabelText('Earliest hour');
    for (const value of ['1', '2', '3', '4', '5']) fireEvent.change(earliest, { target: { value } });
    await waitFor(() => expect(previewAppQualitySchedule).toHaveBeenCalled());
    expect(previewAppQualitySchedule).toHaveBeenCalledTimes(1);
    expect(previewAppQualitySchedule.mock.calls[0][1].windowStartHour).toBe(5);
  });

  it('asks for no plan at all until the form is touched', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    // The initial GET already carried the plan for the untouched form.
    await waitFor(() => expect(screen.getByRole('table')).toBeInTheDocument());
    expect(previewAppQualitySchedule).not.toHaveBeenCalled();
  });

  it('sends only the checks still ticked', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.click(screen.getByLabelText('Security'));
    await waitFor(() => {
      const last = previewAppQualitySchedule.mock.calls.at(-1)?.[1];
      expect(last?.taskTypes).toEqual([]);
    });
  });

  it('drops the claim job from the request when the user turns it off', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.change(screen.getByLabelText('Between checks'), { target: { value: '' } });
    await waitFor(() => expect(previewAppQualitySchedule.mock.calls.at(-1)?.[1].claimBetween).toBe(false));
  });

  it('will not apply a plan the user has not seen', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    // Untick everything and click immediately: the grid and the button label
    // still describe the OLD plan, so applying here would wipe the whole
    // cadence from a button that promised to schedule it.
    fireEvent.click(screen.getByLabelText('Security'));
    expect(screen.getByRole('button', { name: /Re-planning/ })).toBeDisabled();
    expect(applyAppQualitySchedule).not.toHaveBeenCalled();
    await findEnabledByRole('button', { name: /Apply schedule/ });
  });

  it('re-enables Apply after a failed save instead of locking the form', async () => {
    applyAppQualitySchedule.mockRejectedValue(new Error('Disk full'));
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.click(screen.getByRole('button', { name: /Apply schedule/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Disk full'));
    expect(screen.getByRole('button', { name: /Apply schedule/ })).toBeEnabled();
  });

  it('keeps the last good plan on screen when a re-plan fails, offers Retry preview, and recovers', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    previewAppQualitySchedule.mockRejectedValueOnce(new Error('Server unreachable'));
    fireEvent.change(screen.getByLabelText('Earliest hour'), { target: { value: '5' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unreachable');
    // The week the user was looking at is still there — Apply stays shut,
    // no longer falsely claiming a re-plan is active, and Retry preview is offered.
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-planning/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply schedule/ })).toBeDisabled();

    previewAppQualitySchedule.mockResolvedValueOnce(response({
      plan: { ...response().plan, options: { ...OPTIONS, windowStartHour: 5 } },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
    await findEnabledByRole('button', { name: /Apply schedule/ });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('sends a per-check delivery override', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.change(screen.getByLabelText('Security delivery'), { target: { value: 'fix' } });
    await waitFor(() => expect(previewAppQualitySchedule.mock.calls.at(-1)?.[1].fileIssuesByType)
      .toEqual({ security: false }));
  });

  it('clears the per-check overrides when the form-wide default changes', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    fireEvent.change(screen.getByLabelText('Security delivery'), { target: { value: 'fix' } });
    await waitFor(() => expect(previewAppQualitySchedule).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Default delivery'), { target: { value: 'file' } });
    await waitFor(() => {
      const last = previewAppQualitySchedule.mock.calls.at(-1)?.[1];
      // Otherwise a row the user never touched keeps contradicting the default
      // they just picked.
      expect(last.fileIssuesByType).toEqual({});
      expect(last.fileIssues).toBe(true);
    });
  });

  it('surfaces a planner warning rather than hiding an unschedulable form', async () => {
    getAppQualitySchedule.mockResolvedValue(response({
      plan: { ...response().plan, warnings: ['26 checks need 4 slots a day, which does not fit in a 3-hour window — widen the window or deselect checks.'] },
    }));
    renderForm();
    expect(await screen.findByText(/does not fit in a 3-hour window/)).toBeInTheDocument();
  });

  it('does not render one app’s plan under another app’s name', async () => {
    // The parent currently remounts on app.id, but that invariant lives two
    // files away; without the reset here a switch would show app A's week and
    // let Apply write A's selection onto B.
    const { rerender } = render(<MemoryRouter><AppQualityScheduleForm app={app} /></MemoryRouter>);
    await screen.findByRole('table');
    let resolveSecond;
    getAppQualitySchedule.mockReturnValue(new Promise(resolve => { resolveSecond = resolve; }));
    rerender(<MemoryRouter><AppQualityScheduleForm app={{ id: 'other-app', name: 'Other App' }} /></MemoryRouter>);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading the weekly quality schedule');
    resolveSecond(response({ plan: { ...response().plan, slots: [] } }));
    await waitFor(() => expect(getAppQualitySchedule).toHaveBeenCalledWith('other-app'));
  });

  it('reports a failed load instead of rendering an empty schedule', async () => {
    getAppQualitySchedule.mockRejectedValue(new Error('Server unreachable'));
    renderForm();
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unreachable');
    expect(screen.queryByRole('button', { name: /Apply schedule/ })).not.toBeInTheDocument();
  });

  it('offers Reset to defaults only for a saved schedule and reloads the default layout', async () => {
    getAppQualitySchedule.mockResolvedValueOnce(response({
      hasExistingSchedule: true,
      plan: { ...response().plan, options: { ...OPTIONS, windowStartHour: 9, windowEndHour: 11 } },
    }));
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    // The saved window is shown, not the factory 00:00-23:00.
    expect(screen.getByLabelText('Earliest hour')).toHaveValue('9');
    expect(screen.getByLabelText('Latest hour')).toHaveValue('11');
    // A previewed edit must not hide the button (previews omit the flag).
    fireEvent.change(screen.getByLabelText('Checks per day'), { target: { value: '2' } });
    await waitFor(() => expect(previewAppQualitySchedule).toHaveBeenCalled());

    fireEvent.click(await findEnabledByRole('button', { name: 'Reset to defaults' }));
    await waitFor(() => expect(getAppQualitySchedule).toHaveBeenLastCalledWith(app.id, { defaults: true, silent: true }));
    await waitFor(() => expect(screen.getByLabelText('Earliest hour')).toHaveValue('0'));
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).not.toBeInTheDocument();
  });

  it('hides Reset to defaults when nothing is saved', async () => {
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).not.toBeInTheDocument();
  });

  it('clears checksPerDay to null when selecting an 8th check raises the floor above 1', async () => {
    const eightChecks = Array.from({ length: 8 }, (_, index) => ({
      taskType: `check-${index + 1}`,
      label: `Check ${index + 1}`,
      applicable: true,
      reason: null,
    }));
    const sevenSelected = eightChecks.slice(0, 7).map(check => check.taskType);
    getAppQualitySchedule.mockResolvedValueOnce(response({
      checks: eightChecks,
      selectedTaskTypes: sevenSelected,
    }));
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });

    const checksPerDaySelect = screen.getByLabelText('Checks per day');
    fireEvent.change(checksPerDaySelect, { target: { value: '1' } });
    expect(checksPerDaySelect).toHaveValue('1');

    fireEvent.click(screen.getByLabelText('Check 8'));
    expect(checksPerDaySelect).toHaveValue('');

    await waitFor(() => {
      const last = previewAppQualitySchedule.mock.calls.at(-1)?.[1];
      expect(last?.taskTypes).toHaveLength(8);
      expect(last?.checksPerDay).toBeNull();
    });

    fireEvent.click(await findEnabledByRole('button', { name: /Apply schedule/ }));
    await waitFor(() => expect(applyAppQualitySchedule).toHaveBeenCalled());
    expect(applyAppQualitySchedule.mock.calls[0][1].checksPerDay).toBeNull();
  });

  it('clears checksPerDay to null on seed when saved checks exceed the seeded floor', async () => {
    const eightChecks = Array.from({ length: 8 }, (_, index) => ({
      taskType: `check-${index + 1}`,
      label: `Check ${index + 1}`,
      applicable: true,
      reason: null,
    }));
    getAppQualitySchedule.mockResolvedValueOnce(response({
      checks: eightChecks,
      selectedTaskTypes: eightChecks.map(check => check.taskType),
      plan: { ...response().plan, checksPerDay: 2, options: { ...OPTIONS, checksPerDay: 1 } },
    }));
    renderForm();
    await screen.findByRole('heading', { name: 'Weekly quality schedule' });

    expect(screen.getByLabelText('Checks per day')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: /Apply schedule/ }));
    await waitFor(() => expect(applyAppQualitySchedule).toHaveBeenCalled());
    expect(applyAppQualitySchedule.mock.calls[0][1].checksPerDay).toBeNull();
  });

  describe('unsaved-edit guard', () => {
    const renderRouted = () => {
      const router = createMemoryRouter([
        { path: '/apps/:id', element: <AppQualityScheduleForm app={app} /> },
        { path: '/cos/schedule', element: <div>schedule page</div> },
      ], { initialEntries: ['/apps/example-app?qualityPanel=schedule'] });
      render(<RouterProvider router={router} />);
      return router;
    };
    const navigate = (router, to) => act(async () => { await router.navigate(to); });
    const closeDrawer = router => navigate(router, '/apps/example-app');
    const edit = async () => {
      await screen.findByRole('heading', { name: 'Weekly quality schedule' });
      fireEvent.change(screen.getByLabelText('Earliest hour'), { target: { value: '5' } });
    };

    it('lets a clean form close without a prompt', async () => {
      const router = renderRouted();
      await screen.findByRole('heading', { name: 'Weekly quality schedule' });
      await closeDrawer(router);
      expect(router.state.location.search).toBe('');
      expect(screen.queryByText('Discard your unapplied schedule changes?')).toBeNull();
    });

    it('parks a dirty drawer close and keeps the edits on Keep editing', async () => {
      const router = renderRouted();
      await edit();
      await closeDrawer(router);
      expect(await screen.findByText('Discard your unapplied schedule changes?')).toBeInTheDocument();
      expect(router.state.location.search).toBe('?qualityPanel=schedule');
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      await waitFor(() => expect(screen.queryByText('Discard your unapplied schedule changes?')).toBeNull());
      expect(screen.getByLabelText('Earliest hour')).toHaveValue('5');
    });

    it('closes the drawer on Discard', async () => {
      const router = renderRouted();
      await edit();
      await closeDrawer(router);
      fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(router.state.location.search).toBe(''));
    });

    it('parks navigation via the Schedule page link', async () => {
      const router = renderRouted();
      await edit();
      fireEvent.click(screen.getByRole('link', { name: 'Review on the Schedule page' }));
      expect(await screen.findByText('Discard your unapplied schedule changes?')).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/apps/example-app');
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      expect(await screen.findByText('schedule page')).toBeInTheDocument();
    });

    it('closes without a prompt after Apply schedule', async () => {
      const router = renderRouted();
      await edit();
      fireEvent.click(await findEnabledByRole('button', { name: /Apply schedule/ }));
      await waitFor(() => expect(applyAppQualitySchedule).toHaveBeenCalled());
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
      await closeDrawer(router);
      expect(router.state.location.search).toBe('');
      expect(screen.queryByText('Discard your unapplied schedule changes?')).toBeNull();
    });
  });
});
