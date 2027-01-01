import { installTestHooks, renderTab } from './BackupTab.testFixtures.jsx';
import { describe, it, expect } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { getSettings, patchSettingsSlice, getBackupStatus, getBackupSnapshots, triggerBackup } from '../../services/apiSystem.js';
import socket from '../../services/socket';
import { formatDateTime } from '../../lib/formatters';
import toast from '../ui/Toast';
import socket from '../../services/socket';
import { BackupTab } from './BackupTab';

installTestHooks();

describe('BackupTab', () => {
  it('shows midnight as the default even when the saved schedule runs at a different time', async () => {
    await renderTab({ openExclusions: false, openSnapshots: false });
    expect(screen.getByText('Default schedule at 00:00. Times use the configured timezone.')).toBeVisible();
  });

  describe('database recovery banner from socket updates', () => {
    const recovery = { pending: true, id: '00000000-0000-4000-8000-000000000002', stage: 'replaying', snapshotId: 'snap-1' };
    const emitBackupChanged = () => act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });

    it('shows the recovery banner when a change reports a pending recovery, and clears it when none is pending', async () => {
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(screen.queryByText('Database restore needs recovery')).toBeNull();

      getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], pgBackup: null, restoreRecovery: recovery });
      await emitBackupChanged();
      expect(await screen.findByText('Database restore needs recovery')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Resume recovery/i })).toBeEnabled();

      getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], pgBackup: null, restoreRecovery: { pending: false } });
      await emitBackupChanged();
      await waitFor(() => expect(screen.queryByText('Database restore needs recovery')).toBeNull());
    });
  });

  describe('task-first workspace', () => {
    it('keeps the saved schedule summary separate from an unsaved draft', async () => {
      await renderTab({ openExclusions: false, openSnapshots: false });

      const savedSchedule = screen.getByRole('heading', { name: 'Saved schedule' }).parentElement;
      expect(within(savedSchedule).getByText('Scheduled backups are off')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('switch', { name: 'Scheduled backups' }));

      expect(within(savedSchedule).getByText('Scheduled backups are off')).toBeInTheDocument();
    });

    it('keeps exclusions and snapshot history behind named disclosures', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-hidden' }]);
      await renderTab({ openExclusions: false, openSnapshots: false });

      const exclusions = screen.getByRole('button', { name: /^Exclusions/i });
      const snapshots = screen.getByRole('button', { name: /^Snapshot history/i });
      expect(exclusions).toHaveAttribute('aria-expanded', 'false');
      expect(snapshots).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByLabelText(/Additional Exclude Paths/i)).not.toBeInTheDocument();
      expect(screen.queryByText('snap-hidden')).not.toBeInTheDocument();

      const content = screen.getByTestId('backup-settings-workspace').textContent;
      expect(content.indexOf('Backup health')).toBeLessThan(content.indexOf('Run Backup Now'));
      expect(content.indexOf('Run Backup Now')).toBeLessThan(content.indexOf('Exclusions'));
      expect(content.indexOf('Exclusions')).toBeLessThan(content.indexOf('Snapshot history'));
      expect(screen.getByRole('button', { name: /^Save$/i }).parentElement).toHaveClass('sticky', 'top-0');
      expect(screen.getByRole('button', { name: /^Save$/i }).parentElement).not.toHaveClass('bottom-0');

      fireEvent.click(exclusions);
      expect(screen.getByLabelText(/Additional Exclude Paths/i)).toBeInTheDocument();
      fireEvent.click(snapshots);
      expect(await screen.findByText('snap-hidden')).toBeInTheDocument();
    });
  });

  describe('settings save flow', () => {
    it('persists the destination path and toasts success', async () => {
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      const input = screen.getByLabelText(/Destination Path/i);
      fireEvent.change(input, { target: { value: '/new/dest' } });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(patchSettingsSlice).toHaveBeenCalledWith('backup', {
        destPath: '/new/dest',
        enabled: false,
        cronExpression: '0 2 * * *',
        retentionCount: null,
        excludePaths: [],
        disabledDefaultExcludes: [],
      }, { silent: true });
      expect(toast.success).toHaveBeenCalledWith('Settings saved');
    });

    it('asks before navigating away with an unsaved edit and discards on confirm', async () => {
      const router = createMemoryRouter([
        { path: '/settings/backup', element: <BackupTab /> },
        { path: '/elsewhere', element: <div>Elsewhere</div> },
      ], { initialEntries: ['/settings/backup'] });
      render(<RouterProvider router={router} />);
      fireEvent.change(await screen.findByLabelText(/Destination Path/i), { target: { value: '/new/dest' } });
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(screen.getByText('Discard your unsaved backup settings?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await screen.findByText('Elsewhere');
    });

    it('toasts an error when the save fails', async () => {
      patchSettingsSlice.mockRejectedValue(new Error('disk full'));
      await renderTab();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(toast.error).toHaveBeenCalledWith('Failed to save settings: disk full Check the connection and try again.');
    });
  });

  describe('retention control (#8334)', () => {
    it('saves a numeric retentionCount typed into the field', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: 30, excludePaths: [], disabledDefaultExcludes: [] },
      });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab({ openExclusions: false, openSnapshots: false });

      const input = screen.getByLabelText(/Retention \(snapshots kept on this machine\)/i);
      expect(input).not.toBeDisabled();
      fireEvent.change(input, { target: { value: '14' } });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(patchSettingsSlice).toHaveBeenCalledWith(
        'backup',
        expect.objectContaining({ retentionCount: 14 }),
        { silent: true }
      );
    });

    // Regression: a controlled `value` bound straight to the clamped number
    // snapped back to the old digits the instant the field was cleared
    // (parseInt('') is NaN), so a user could never select-all and retype.
    it('lets the field go empty mid-edit without snapping back to the old value', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: 30, excludePaths: [], disabledDefaultExcludes: [] },
      });
      await renderTab({ openExclusions: false, openSnapshots: false });

      const input = screen.getByLabelText(/Retention \(snapshots kept on this machine\)/i);
      expect(input.value).toBe('30');

      fireEvent.change(input, { target: { value: '' } });
      expect(input.value).toBe('');

      fireEvent.change(input, { target: { value: '9' } });
      expect(input.value).toBe('9');

      // Blurring with an empty field reconciles the display back to the last
      // committed (valid) value rather than leaving it blank.
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.blur(input);
      expect(input.value).toBe('9');
    });

    it('toggling Unlimited clears the field and saves retentionCount: null', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: 30, excludePaths: [], disabledDefaultExcludes: [] },
      });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab({ openExclusions: false, openSnapshots: false });

      const input = screen.getByLabelText(/Retention \(snapshots kept on this machine\)/i);
      expect(input.value).toBe('30');

      fireEvent.click(screen.getByRole('switch', { name: 'Unlimited retention' }));
      expect(input).toBeDisabled();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(patchSettingsSlice).toHaveBeenCalledWith(
        'backup',
        expect.objectContaining({ retentionCount: null }),
        { silent: true }
      );
    });

    it('refuses to render the form when retentionCount is not projected', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [] },
      });
      render(<BackupTab />, { wrapper: MemoryRouter });
      await waitFor(() => expect(screen.getByText(/Could not load backup settings/i)).toBeTruthy());
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('button', { name: /^Save$/i })).toBeInTheDocument();
    });
  });

  describe('action bar + default-exclusions disclosure', () => {
    const EXCLUDES = [
      { path: '/cache', reason: 'Regenerable cache', overridable: false },
      { path: '/models', reason: 'Large re-downloadable assets', overridable: true },
    ];

    it('surfaces an unsaved-changes hint next to Save and clears it on save', async () => {
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();
      expect(screen.queryByText(/Unsaved changes/i)).toBeNull();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });
      expect(screen.getByText(/Unsaved changes/i)).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });
      expect(screen.queryByText(/Unsaved changes/i)).toBeNull();
    });

    it('opens the effective rules and optional controls from the coverage note', async () => {
      const renderPath = '/music-video/*/blender/renders/';
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [
        { path: renderPath, reason: 'Blender film renders', overridable: true },
        { path: '/browser-profile/', reason: 'Browser cache', overridable: false },
      ] });
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: null, excludePaths: ['/custom/'], disabledDefaultExcludes: [] } });
      await renderTab({ openExclusions: false, openSnapshots: false });

      expect(screen.getByText(/not your whole installation or Mac/i)).toBeInTheDocument();
      expect(screen.getByText(/even disabling every optional exclusion does not make a complete backup/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Review backup exclusions' }));

      const exclusions = screen.getByRole('button', { name: /^Exclusions/i });
      expect(exclusions).toHaveFocus();
      expect(exclusions).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('button', { name: /Default exclusions/i })).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('button', { name: /Effective exclude list/i })).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('Optional ·')).toBeInTheDocument();
      expect(screen.getByText('Always excluded ·')).toBeInTheDocument();
      expect(screen.getByLabelText('Additional Exclude Paths')).toBeInTheDocument();
      const effectivePanel = document.getElementById(screen.getByRole('button', { name: /Effective exclude list/i }).getAttribute('aria-controls'));
      expect(within(effectivePanel).getByText(renderPath)).toBeInTheDocument();
      expect(within(effectivePanel).getByText('/custom/')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('switch', { name: `Disable default exclusion ${renderPath}` }));
      expect(within(effectivePanel).queryByText(renderPath)).not.toBeInTheDocument();
      expect(within(effectivePanel).getByText('/browser-profile/')).toBeInTheDocument();
      expect(within(effectivePanel).getByText('/custom/')).toBeInTheDocument();
      expect(getBackupSnapshots).not.toHaveBeenCalled();
    });

    it('opens the unavailable state when exclusions cannot load', async () => {
      getBackupStatus.mockRejectedValue(new Error('offline'));
      await renderTab({ openExclusions: false, openSnapshots: false });
      fireEvent.click(screen.getByRole('button', { name: 'Review backup exclusions' }));
      expect(screen.getByRole('button', { name: /^Exclusions/i })).toHaveFocus();
      expect(screen.getByText(/Backup exclusion details are unavailable/i)).toBeInTheDocument();
      expect(screen.queryByLabelText('Additional Exclude Paths')).not.toBeInTheDocument();
    });

    it('collapses the default-exclusions catalog behind a disclosure summarizing the count', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: EXCLUDES, pgBackup: null });
      await renderTab();

      const disclosure = screen.getByRole('button', { name: /Default exclusions/i });
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      expect(disclosure.textContent).toMatch(/2 enabled, 0 disabled/);
      // Collapsed: the per-path rows (and their toggles) are not in the DOM, so
      // the tab's actionable content isn't pushed below the fold.
      expect(screen.queryByRole('switch', { name: /Disable default exclusion \/models/i })).toBeNull();

      fireEvent.click(disclosure);
      expect(disclosure.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByRole('switch', { name: /Disable default exclusion \/models/i })).toBeTruthy();
    });

    it('names each custom exclusion removal button and removes the selected path', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: null, excludePaths: ['/first/', '/second/'] },
      });
      await renderTab();

      const first = screen.getByRole('button', { name: 'Remove exclude path /first/' });
      const second = screen.getByRole('button', { name: 'Remove exclude path /second/' });
      expect(first).toHaveAttribute('type', 'button');
      expect(second).toHaveAttribute('type', 'button');
      fireEvent.click(first);
      expect(screen.queryByRole('button', { name: 'Remove exclude path /first/' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove exclude path /second/' })).toBeInTheDocument();
    });

    // #7241: a bare directory name is an rsync any-depth filter, so the chip has
    // to show the anchored form the server will actually run — otherwise the user
    // discovers what `cache/` really matched at restore time.
    it('anchors a newly added exclude and shows the effective rsync filter list', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: EXCLUDES, pgBackup: null });
      await renderTab();

      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: 'cache/' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      expect(screen.getByText('/cache/')).toBeTruthy();
      expect(screen.queryByText('cache/')).toBeNull();

      // A wildcard-led pattern is the deliberate any-depth escape hatch and is
      // left exactly as typed.
      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: '**/raw/' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      expect(screen.getByText('**/raw/')).toBeTruthy();

      // The effective list is the defaults plus those two, collapsed until asked
      // for so it can't push the action bar below the fold.
      const disclosure = screen.getByRole('button', { name: /Effective exclude list/i });
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      expect(disclosure.textContent).toMatch(/4 rsync patterns/);
      fireEvent.click(disclosure);
      for (const pattern of ['/cache', '/models', '/cache/', '**/raw/']) {
        expect(screen.getAllByText(pattern).length).toBeGreaterThan(0);
      }
    });

    it('refuses an exclude pattern that would escape the data root', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
      await renderTab();

      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: '../../etc' } });
      // The server rejects this at the settings boundary; the button stays
      // disabled so the user never gets a chip that cannot be saved.
      expect(screen.getByLabelText('Add exclude path').disabled).toBe(true);
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      expect(screen.queryByText('../../etc')).toBeNull();
    });

    // Regression: wildcard rules must survive edits and reload without the UI
    // promising that disabling a default includes the matching files.
    it('preserves independent custom rules through default toggles, save, and reload', async () => {
      const checkpointPath = '/training-runs/**/checkpoints/';
      const custom = ['*.safetensors', '/lo*/', 'loras/'];
      const backup = { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: null, excludePaths: custom, disabledDefaultExcludes: [checkpointPath, '/cache'] };
      getSettings.mockResolvedValue({ backup });
      getBackupStatus.mockResolvedValue({ defaultExcludes: [EXCLUDES[0], { path: checkpointPath, reason: 'Intermediate LoRA checkpoints', overridable: true }] });
      patchSettingsSlice.mockImplementation(async (_slice, partial) => { getSettings.mockResolvedValue({ backup: partial }); return {}; });
      await renderTab();

      expect(screen.getByText(/Additional rules still apply/)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Default exclusions/ }).textContent).toMatch(/1 enabled, 1 disabled/);
      fireEvent.click(screen.getByRole('button', { name: /Default exclusions/ }));
      const toggle = screen.getByRole('switch', { name: `Disable default exclusion ${checkpointPath}` });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByText('(Default exclusion disabled)')).toBeTruthy();
      expect(screen.queryByText(/re-included|\(included\)|paths? skipped/)).toBeNull();
      expect(screen.queryByRole('switch', { name: /default exclusion \/cache/ })).toBeNull();
      expect(screen.getByTitle('Fixed default exclusion — always enabled')).toBeTruthy();

      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      for (const pattern of custom) expect(screen.getByText(pattern)).toBeTruthy();

      // Broader patterns used to be rejected by the prefix approximation.
      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: 'loras/**' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Save$/ })); });
      // Anchored on the way in (#7241): `loras/**` is a path, not a wildcard-led
      // any-depth pattern, so it becomes `/loras/**`.
      expect(patchSettingsSlice).toHaveBeenLastCalledWith('backup', { ...backup, disabledDefaultExcludes: ['/cache', checkpointPath], excludePaths: [...custom, '/loras/**'] }, { silent: true });
      expect(toast.error).not.toHaveBeenCalled();

      cleanup();
      await renderTab();
      for (const pattern of [...custom, '/loras/**']) expect(screen.getByText(pattern)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /Default exclusions/ }));
      expect(screen.getByRole('switch', { name: `Disable default exclusion ${checkpointPath}` }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByText('(Default exclusion disabled)')).toBeTruthy();
      expect(screen.getByText(/Disabling a default does not guarantee/)).toBeTruthy();
    });
  });

  describe('last successful run', () => {
    const card = () => screen.getByRole('heading', { name: 'Backup health' }).parentElement.parentElement;

    it('shows the last complete snapshot after a later run failed', async () => {
      getBackupStatus.mockResolvedValue({ status: 'error', defaultExcludes: [], pgBackup: null,
        lastRun: new Date().toISOString(), lastSuccessfulRun: new Date(Date.now() - 26 * 3_600_000).toISOString() });
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(within(card()).getByText('Last successful run').parentElement).toHaveTextContent('1d ago');
    });

    it('says none yet when no run has succeeded', async () => {
      getBackupStatus.mockResolvedValue({ status: 'error', defaultExcludes: [], pgBackup: null, lastSuccessfulRun: null });
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(within(card()).getByText('None yet')).toBeInTheDocument();
    });

    it('does not claim there is none when the status cannot be read', async () => {
      getBackupStatus.mockRejectedValue(new Error('offline'));
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(within(card()).getByText('Unavailable')).toBeInTheDocument();
    });
  });

  describe('pgBackup conditional rendering', () => {
    it('shows legacy conversion guidance while preserving the successful dump status', async () => {
      const message = 'Historical file metadata for universes cannot restore database-primary records. Convert this backup in a disposable offline upgrade install.';
      getBackupStatus.mockResolvedValue({ status: 'degraded', defaultExcludes: [],
        pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 },
        restoreWarning: { domains: ['universes'], message },
      });
      await renderTab();
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.getByText(/Last backup degraded/)).toBeInTheDocument();
      expect(screen.queryByText(/Files were saved but the database dump failed/)).not.toBeInTheDocument();
    });
    it('shows "No backup run yet" when pgBackup is null', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
      await renderTab();
      expect(screen.getByText(/No backup run yet/i)).toBeTruthy();
    });

    it('shows size + table count when the last dump succeeded', async () => {
      getBackupStatus.mockResolvedValue({
        status: 'ok',
        defaultExcludes: [],
        pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 },
      });
      await renderTab();
      expect(screen.getByText(/7 tables/i)).toBeTruthy();
    });

    it('surfaces the degraded banner when the last dump failed', async () => {
      getBackupStatus.mockResolvedValue({
        status: 'degraded',
        defaultExcludes: [],
        pgBackup: { status: 'failed', reason: 'version_mismatch' },
      });
      await renderTab();
      expect(screen.getByText(/Last backup degraded/i)).toBeTruthy();
      expect(screen.getByText(/Dump failed: version_mismatch/i)).toBeTruthy();
    });
  });

  describe('failed and never-run states (#28206)', () => {
    const FAILED_AT = '2026-12-31T02:00:00.000Z';
    const FAILURE = 'Backup destination not found (ENOENT)';
    const failedStatus = { status: 'error', error: FAILURE, lastRun: FAILED_AT, defaultExcludes: [], pgBackup: null };

    it('shows the failure reason and attempt time instead of "No backup run yet"', async () => {
      getBackupStatus.mockResolvedValue(failedStatus);
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(screen.getByText('Last backup failed')).toBeInTheDocument();
      expect(screen.getByText(FAILURE)).toBeInTheDocument();
      expect(screen.getByText(`Attempted ${formatDateTime(FAILED_AT)}`)).toBeInTheDocument();
      expect(screen.queryByText(/No backup run yet/i)).not.toBeInTheDocument();
      expect(screen.getByText('The last run saved no database dump')).toBeInTheDocument();
    });

    it('keeps "No backup run yet" and no error banner when the status is never', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(screen.getByText('No backup run yet')).toBeInTheDocument();
      expect(screen.queryByText('Last backup failed')).not.toBeInTheDocument();
    });

    it('turns into the failure banner on backup:changed without a reload', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(screen.queryByText('Last backup failed')).not.toBeInTheDocument();

      getBackupStatus.mockResolvedValue(failedStatus);
      await act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });

      expect(await screen.findByText('Last backup failed')).toBeInTheDocument();
      expect(screen.getByText(FAILURE)).toBeInTheDocument();
      expect(screen.queryByText(/No backup run yet/i)).not.toBeInTheDocument();
    });

    it('clears the failure banner after a successful run from Run Backup Now', async () => {
      getBackupStatus.mockResolvedValue(failedStatus);
      const okAt = '2027-01-01T02:00:00.000Z';
      triggerBackup.mockResolvedValue({ status: 'ok', lastRun: okAt, lastSuccessfulRun: okAt, filesChanged: 0, error: null, pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(screen.getByText('Last backup failed')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));

      await waitFor(() => expect(screen.queryByText('Last backup failed')).not.toBeInTheDocument());
      expect(screen.queryByText(FAILURE)).not.toBeInTheDocument();
      expect(screen.getByText(/7 tables/i)).toBeInTheDocument();
    });
  });

  describe('resolved schedule from the API (#6632)', () => {
    // The regression: editing something unrelated and saving used to write the
    // screen's own defaults over the schedule, cancelling it.
    it('preserves the resolved schedule when only an exclusion is edited and saved', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/example-backups', enabled: true, cronExpression: '0 0 * * *', retentionCount: null, excludePaths: [], disabledDefaultExcludes: [] }
      });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      fireEvent.change(screen.getByPlaceholderText('/repos/'), { target: { value: 'scratch/' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Save$/i })); });

      // Anchored on the way in (#7241): an unanchored `scratch/` would match every
      // scratch/ at any depth under data/, not the one the user meant.
      expect(patchSettingsSlice).toHaveBeenCalledWith(
        'backup',
        expect.objectContaining({ enabled: true, cronExpression: '0 0 * * *', excludePaths: ['/scratch/'] }),
        { silent: true }
      );
    });

    // An unresolved response is not 'the defaults': the form must not render, so
    // nothing can be saved over a live schedule.
    it('refuses to render the form when the response carries no resolved schedule', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/example-backups' } });
      render(<BackupTab />, { wrapper: MemoryRouter });
      await waitFor(() => expect(screen.getByText(/Could not load backup settings/i)).toBeTruthy());
      expect(screen.queryByRole('button', { name: /^Save$/i })).toBeNull();
    });

    it('refuses to render the form when cron is not a string', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/example-backups', enabled: true, cronExpression: 2 },
      });
      render(<BackupTab />, { wrapper: MemoryRouter });
      await waitFor(() => expect(screen.getByText(/Could not load backup settings/i)).toBeTruthy());
      expect(screen.queryByRole('button', { name: /^Save$/i })).toBeNull();
    });
  });
});
