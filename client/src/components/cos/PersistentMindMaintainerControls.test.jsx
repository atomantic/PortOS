import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
const socket = vi.hoisted(() => ({ handlers: new Map(), on: vi.fn(), off: vi.fn() }));
vi.mock('../../services/socket', () => ({ default: socket }));
import PersistentMindMaintainerControls from './PersistentMindMaintainerControls';
const api = vi.hoisted(() => ({ getCosConfig: vi.fn(), getPersistentMindMaintainer: vi.fn(), updateCosConfig: vi.fn(), previewPersistentMindMaintenance: vi.fn() }));
vi.mock('../../services/apiAgents.js', () => ({
  getCosConfig: api.getCosConfig,
  getPersistentMindMaintainer: api.getPersistentMindMaintainer,
  updateCosConfig: api.updateCosConfig,
  previewPersistentMindMaintenance: api.previewPersistentMindMaintenance,
}));
const initial = {
  role: { schemaVersion: 1, enabled: false, appIds: [], intervalMinutes: 60 },
  availableApps: [{ id: 'example', name: 'Example app', repository: 'example/project', granted: false, available: true }],
  apps: [], prerequisites: ['Grant createTasks separately in Persistent Mind Tools.'], instructions: 'Use deterministic checks first.',
};
beforeEach(() => {
  vi.clearAllMocks();
  socket.handlers.clear();
  socket.on.mockImplementation((event, handler) => socket.handlers.set(event, handler));
  socket.off.mockImplementation(event => socket.handlers.delete(event));   api.getPersistentMindMaintainer.mockResolvedValue(initial);
});
describe('PersistentMindMaintainerControls', () => {
  it('stages available repositories and merges only the remaining new grants on save', async () => {
    const role = { ...initial.role, appIds: ['old'] };
    const roster = [
      ...initial.availableApps,
      { id: 'second', name: 'Second', available: true, granted: false },
      { id: 'existing', name: 'Existing', available: true, granted: true },
      { id: 'local', name: 'Local', available: false, granted: true },
    ];
    api.getPersistentMindMaintainer.mockResolvedValueOnce({ ...initial, role, availableApps: roster, apps: [{ id: 'old', name: 'Removed', available: false }] });
    api.getCosConfig.mockResolvedValue({ persistentMindCapabilities: { allowedAppIds: ['existing', 'local', 'unlisted'] } });
    const nextRole = { ...role, appIds: ['example', 'existing'] };
    const grants = { allowedAppIds: ['existing', 'local', 'unlisted', 'example'] };
    api.updateCosConfig.mockResolvedValue({ persistentMindMaintainer: nextRole, persistentMindCapabilities: grants });
    api.getPersistentMindMaintainer.mockResolvedValue({ ...initial, role: nextRole, availableApps: roster.map(app => ({ ...app, granted: grants.allowedAppIds.includes(app.id) })) });
    const onAccessSaved = vi.fn();
    render(<PersistentMindMaintainerControls onAccessSaved={onAccessSaved} />);
    const selectAll = await screen.findByRole('button', { name: 'Select and allow all' });
    fireEvent.click(selectAll);
    expect(screen.getByText('3 of 3 available repositories selected')).toBeVisible();
    expect(screen.getByLabelText(/Removed/)).not.toBeChecked();
    expect(screen.getByLabelText(/Local/)).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Rehearse maintenance' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset changes' }));
    expect(screen.getByLabelText(/Removed/)).toBeChecked();
    expect(screen.getByRole('button', { name: 'Save maintainer settings' })).toBeDisabled();
    fireEvent.click(selectAll);
    fireEvent.click(screen.getByLabelText(/Second/));
    expect(screen.getByRole('status')).toHaveTextContent('1 additional app');
    expect(api.updateCosConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save maintainer settings' }));
    await screen.findByText('Maintainer settings saved.');
    expect(api.updateCosConfig).toHaveBeenCalledExactlyOnceWith({ persistentMindMaintainer: nextRole, persistentMindCapabilities: grants }, { silent: true });
    expect(onAccessSaved).toHaveBeenCalledWith(grants);
    expect(screen.getByLabelText(/Example app/)).toBeChecked();
    expect(screen.queryByText(/Access on save/)).toBeNull();
  });

  it('can grant a fully selected scope and retains the draft when the permission read fails', async () => {
    api.getPersistentMindMaintainer.mockResolvedValueOnce({ ...initial, role: { ...initial.role, appIds: ['example'] } });
    api.getCosConfig.mockRejectedValueOnce(new Error('Permissions unavailable'));
    render(<PersistentMindMaintainerControls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select and allow all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save maintainer settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Permissions unavailable');
    expect(screen.getByRole('button', { name: 'Save maintainer settings' })).toBeEnabled();
    expect(screen.getByLabelText(/Access on save/)).toBeChecked();
    expect(api.updateCosConfig).not.toHaveBeenCalled();
  });

  it('keeps the implicit all-app grant when only scope needs to change', async () => {
    const setup = { ...initial, availableApps: [{ ...initial.availableApps[0], granted: true }] };
    const role = { ...initial.role, appIds: ['example'] };
    api.getPersistentMindMaintainer.mockResolvedValueOnce(setup).mockResolvedValue({ ...setup, role });
    api.updateCosConfig.mockResolvedValue({ persistentMindMaintainer: role });
    render(<PersistentMindMaintainerControls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select and allow all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save maintainer settings' }));
    await screen.findByText('Maintainer settings saved.');
    expect(api.getCosConfig).not.toHaveBeenCalled();
    expect(api.updateCosConfig).toHaveBeenCalledExactlyOnceWith({ persistentMindMaintainer: role }, { silent: true });
    expect(screen.getByRole('button', { name: 'Select and allow all' })).toBeDisabled();
  });

  it('saves only explicit role intent and gates edits until persistence completes', async () => {
    let finish;
    api.updateCosConfig.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<PersistentMindMaintainerControls />);
    fireEvent.click(await screen.findByLabelText('Enable maintainer role on this instance'));
    fireEvent.click(screen.getByLabelText(/Example app/));
    fireEvent.change(screen.getByLabelText('Check interval (minutes)'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save maintainer settings' }));
    expect(screen.getByRole('button', { name: 'Saving…' }).disabled).toBe(true);
    expect(screen.queryByText('Maintainer settings saved.')).toBeNull();
    const role = { schemaVersion: 1, enabled: true, appIds: ['example'], intervalMinutes: 120 };
    expect(api.updateCosConfig).toHaveBeenCalledWith({ persistentMindMaintainer: role }, { silent: true });
    api.getPersistentMindMaintainer.mockResolvedValue({ ...initial, role });
    finish({ persistentMindMaintainer: role });
    await screen.findByText('Maintainer settings saved.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save maintainer settings' }).disabled).toBe(true));
    expect(screen.getByText(/Saved role: Enabled/)).toBeTruthy();
  });
  it('rehearses the saved app scope without enabling the role or saving config', async () => {
    api.getPersistentMindMaintainer.mockResolvedValue({ ...initial, role: { ...initial.role, appIds: ['example'] } });
    api.previewPersistentMindMaintenance.mockResolvedValue({
      complete: false, blockers: [{ source: 'peer-ownership', reason: 'peer-registry-unavailable' }],
      apps: [{ appId: 'example', complete: true, issues: [{}, {}], eligibleCount: 1, pullRequests: [{}] }],
    });
    render(<PersistentMindMaintainerControls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rehearse maintenance' }));
    expect(await screen.findByText('Example app: 2 issues, 1 ready to claim · 1 PR')).toBeVisible();
    expect(screen.getByText('peer registry unavailable')).toBeVisible();
    expect(api.previewPersistentMindMaintenance).toHaveBeenCalledWith({ silent: true });
    expect(api.updateCosConfig).not.toHaveBeenCalled();
    expect(screen.getByText(/Saved role: Disabled/)).toBeVisible();
  });

  it('retains failed edits and displays the actual saved state', async () => {
    api.updateCosConfig.mockRejectedValue(new Error('Save unavailable'));
    render(<PersistentMindMaintainerControls />);
    fireEvent.click(await screen.findByLabelText('Enable maintainer role on this instance'));
    fireEvent.click(screen.getByRole('button', { name: 'Save maintainer settings' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Save unavailable');
    expect(screen.getByLabelText('Enable maintainer role on this instance').checked).toBe(true);
    expect(screen.getByText(/Saved role: Disabled/)).toBeTruthy();
    expect(screen.queryByText('Maintainer settings saved.')).toBeNull();
  });

  it('shows saved grants and only a refresh warning when the post-save re-read fails', async () => {
    const role = { ...initial.role, appIds: ['example'] };
    api.getCosConfig.mockResolvedValue({ persistentMindCapabilities: { allowedAppIds: [] } });
    api.updateCosConfig.mockResolvedValue({ persistentMindMaintainer: role, persistentMindCapabilities: { allowedAppIds: ['example'] } });
    render(<PersistentMindMaintainerControls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select and allow all' }));
    api.getPersistentMindMaintainer.mockRejectedValueOnce(new Error('Refresh unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Save maintainer settings' }));
    await screen.findByText('Maintainer settings saved.');
    await screen.findByText(/could not be refreshed: Refresh unavailable/);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Permission required/)).toBeNull();
  });

  it('adopts a cos:config:changed value while clean and keeps an unsaved edit when the server moves under it', async () => {
    render(<PersistentMindMaintainerControls />);
    await screen.findByText(/Saved role: Disabled/);
    api.getPersistentMindMaintainer.mockResolvedValue({ ...initial, role: { ...initial.role, enabled: true } });
    socket.handlers.get('cos:config:changed')();
    await screen.findByText(/Saved role: Enabled/);
    await waitFor(() => expect(screen.getByLabelText('Enable maintainer role on this instance').checked).toBe(true));
    expect(screen.queryByText(/changed elsewhere/)).toBeNull();

    fireEvent.click(screen.getByLabelText('Enable maintainer role on this instance'));
    expect(screen.getByLabelText('Enable maintainer role on this instance').checked).toBe(false);
    api.getPersistentMindMaintainer.mockResolvedValue({ ...initial, role: { ...initial.role, enabled: true, intervalMinutes: 15 } });
    socket.handlers.get('cos:config:changed')();
    await screen.findByText(/changed elsewhere/);
    expect(screen.getByLabelText('Enable maintainer role on this instance').checked).toBe(false);
    expect(screen.getByLabelText('Check interval (minutes)').value).toBe('60');

    fireEvent.click(screen.getByRole('button', { name: /Discard my edits and use the latest/ }));
    await waitFor(() => expect(screen.getByLabelText('Check interval (minutes)').value).toBe('15'));
    expect(screen.queryByText(/changed elsewhere/)).toBeNull();
  });
});
