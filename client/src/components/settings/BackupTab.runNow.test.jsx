import { installTestHooks, renderTab } from './BackupTab.testFixtures.jsx';
import { describe, it, expect } from 'vitest';
import { screen, fireEvent, waitFor, act } from '@testing-library/react';
import { getSettings, patchSettingsSlice, getBackupStatus, triggerBackup, getBackupSnapshots } from '../../services/apiSystem.js';
import toast from '../ui/Toast';

installTestHooks();

describe('BackupTab', () => {
  describe('Run Now gating (saved state)', () => {
    // The AGENTS.md invariant: "Run Now must gate on saved state, not the form
    // input." `canRun` keys off `savedDestPath` + `dirty`, never the live input.
    it('disables Run Backup Now when no destination is saved', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      await renderTab();

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Configure and save a destination path first/i);
      const reason = screen.getByText(/Configure and save a destination path first/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);
    });

    it('disables Run Backup Now while the destination is edited-but-unsaved (dirty)', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      await renderTab();

      // Enabled at rest with a saved destination.
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);

      // Editing the field makes it dirty — the action must lock until saved,
      // because the server reads the saved value, not this in-memory one.
      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Save your changes before running/i);
      const reason = screen.getByText(/Run Backup Now uses saved settings/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);
    });

    it('re-enables Run Backup Now once the edited destination is saved', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(true);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      // Save advances savedDestPath to the new value, clearing dirty → enabled.
      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(false);
      expect(runBtn.hasAttribute('aria-describedby')).toBe(false);
      expect(screen.queryByText(/Run Backup Now uses saved settings/i)).toBeNull();
    });

    it('disables Run Backup Now while a save is in flight (not just when dirty)', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      // Hold the save pending so we can observe the in-flight window. The
      // invariant is "disable while dirty *or* a save is in flight" — the
      // pending save (not dirtiness) is what must keep the action locked here.
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((res) => { resolveSave = res; }));
      await renderTab();

      // Clean + saved → enabled at rest.
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);

      // Fire Save without awaiting — it stays pending.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Waiting for save to finish/i);
      const reason = screen.getByText(/Waiting for save to finish/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);

      // Let the save settle → unlock.
      await act(async () => { resolveSave({}); });
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);
      expect(screen.queryByText(/Waiting for save to finish/i)).toBeNull();
    });

    it('explains that a first destination save is in flight', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      const reason = screen.getByText(/Waiting for save to finish/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);

      await act(async () => { resolveSave({}); });
    });

    it('explains that clearing a saved destination is in flight', async () => {
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      expect(screen.getByText(/Waiting for save to finish/i)).toBeTruthy();

      await act(async () => { resolveSave({}); });
    });

    // `enabled` and `cronExpression` are saved by the same PATCH as destPath, so
    // they belong in the dirty check too — otherwise a user flips the schedule
    // and Run Backup Now stays live against the stale saved value.
    it('disables Run Backup Now while the Enabled toggle is edited-but-unsaved', async () => {
      await renderTab();
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);

      fireEvent.click(screen.getByRole('switch', { name: /Scheduled backups/i }));

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Save your changes before running/i);
    });

    it('disables Run Backup Now while the cron schedule is edited-but-unsaved', async () => {
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Schedule \(cron\)/i), { target: { value: '30 3 * * *' } });
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(true);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);
    });
  });

  describe('Run Now — backup-already-running skip path', () => {
    it('uses Running… alone while a backup is in flight', async () => {
      let resolveRun;
      triggerBackup.mockReturnValue(new Promise((resolve) => { resolveRun = resolve; }));
      await renderTab();

      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));

      const runBtn = await screen.findByRole('button', { name: /Running…/i });
      expect(runBtn.hasAttribute('aria-describedby')).toBe(false);
      expect(document.getElementById('backup-run-disabled-reason').textContent).toBe('');

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });
      expect(screen.getByText('Unsaved changes')).toBeTruthy();

      await act(async () => { resolveRun({ skipped: true }); });
    });

    it('keeps the configure-first reason during an empty no-op save', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
      await renderTab();

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      expect(screen.getByText(/Configure and save a destination path first/i)).toBeTruthy();
      expect(screen.queryByText(/Waiting for save to finish/i)).toBeNull();

      await act(async () => { resolveSave({}); });
    });

    it('toasts "Backup already running" and leaves rendered status/snapshots untouched when skipped', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      // Seed real prior state so the test catches a regression that mutates the
      // VISIBLE status/snapshots (not just one that triggers a refetch): a healthy
      // last-dump line and one existing snapshot must both survive the skip.
      getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-existing' }]);
      triggerBackup.mockResolvedValue({ skipped: true });
      await renderTab();

      // Baseline: existing status + snapshot are on screen, fetched once on opening history.
      expect(screen.getByText(/7 tables/i)).toBeTruthy();
      expect(screen.getByText('snap-existing')).toBeTruthy();
      expect(getBackupStatus).toHaveBeenCalledTimes(1);
      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      });

      expect(triggerBackup).toHaveBeenCalledTimes(1);
      // Bare-callable toast (not .success/.error) announces the skip.
      expect(toast).toHaveBeenCalledWith('Backup already running');
      expect(toast.success).not.toHaveBeenCalled();
      // The skip is a pure no-op: no refetch AND the rendered state is unchanged.
      expect(getBackupStatus).toHaveBeenCalledTimes(1);
      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/7 tables/i)).toBeTruthy();
      expect(screen.getByText('snap-existing')).toBeTruthy();
    });

    it('refreshes snapshots and toasts success on a non-skipped run', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      // Empty on opening history, a named snapshot on the post-run refetch — so the test
      // proves the returned snapshots are actually applied to state and rendered,
      // not merely that a second fetch happened.
      getBackupSnapshots.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'snap-fresh' }]);
      triggerBackup.mockResolvedValue({ status: 'ok', filesChanged: 3, pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      await renderTab();

      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('snap-fresh')).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      });

      expect(toast).not.toHaveBeenCalledWith('Backup already running');
      expect(toast.success).toHaveBeenCalledWith('Backup complete — 3 files changed', { icon: '💾' });
      expect(screen.getByText(/7 tables/i)).toBeInTheDocument();
      // A real run refetches AND applies the result — the new snapshot renders.
      expect(getBackupSnapshots).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(screen.getByText('snap-fresh')).toBeTruthy());
    });
  });

  describe('manual backup failures', () => {
    it('updates the rendered degraded status and snapshots without an extra error toast', async () => {
      getBackupSnapshots.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'snap-degraded' }]);
      triggerBackup.mockResolvedValue({
        status: 'degraded', filesChanged: 3, pgBackup: { status: 'failed', reason: 'version_mismatch' },
      });
      await renderTab();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      });

      expect(toast).toHaveBeenCalledWith('Backup complete — 3 files changed; database dump failed', { icon: '⚠️' });
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByText(/Last backup degraded/i)).toBeInTheDocument();
      expect(screen.getByText(/Dump failed: version_mismatch/i)).toBeInTheDocument();
      expect(await screen.findByText('snap-degraded')).toBeInTheDocument();
    });

    it('clears pending state with one error and preserves prior status on rejection', async () => {
      getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-existing' }]);
      let rejectRun;
      triggerBackup.mockReturnValue(new Promise((_, reject) => { rejectRun = reject; }));
      await renderTab();
      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      expect(screen.getByRole('button', { name: /Running…/i })).toBeDisabled();

      await act(async () => { rejectRun(new Error('Connection lost')); });

      expect(triggerBackup).toHaveBeenCalledWith({ silent: true });
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Connection lost');
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /Run Backup Now/i })).toBeEnabled();
      expect(screen.getByText(/7 tables/i)).toBeInTheDocument();
      expect(screen.getByText('snap-existing')).toBeInTheDocument();
      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
    });
  });
});
