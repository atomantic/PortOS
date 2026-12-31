import { beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from './apiCore.js';
import { deleteStitchBrowserLoop, discoverStitchBrowserRoster, discoverStitchBrowserLoops, getStitchBrowser, runStitchBrowserLoop, saveStitchBrowserLoop, saveStitchEvaluationMode } from './apiStitchBrowser.js';

vi.mock('./apiCore.js', () => ({ request: vi.fn() }));
const state = { featureEnabled: false, browser: { connected: false }, entries: [], running: [] };

describe('Stitch browser API', () => {
  beforeEach(() => { vi.resetAllMocks(); request.mockResolvedValue(state); });
  it('does not guess routes from unencoded ids, and defaults to dry run', async () => {
    await runStitchBrowserLoop('app/a', 'loop?b');
    expect(request).toHaveBeenCalledWith('/stitch-browser/apps/app%2Fa/loops/loop%3Fb/run', { method: 'POST', body: '{"dryRun":true}' });
    await runStitchBrowserLoop('app/a', 'loop?b', false);
    expect(request).toHaveBeenLastCalledWith('/stitch-browser/apps/app%2Fa/loops/loop%3Fb/run', { method: 'POST', body: '{"dryRun":false}' });
    await saveStitchBrowserLoop('app/a', 'loop?b', { enabled: false });
    expect(request).toHaveBeenLastCalledWith('/stitch-browser/apps/app%2Fa/loops/loop%3Fb', { method: 'PUT', body: '{"enabled":false}' });
    await deleteStitchBrowserLoop('app/a', 'loop?b');
    expect(request).toHaveBeenLastCalledWith('/stitch-browser/apps/app%2Fa/loops/loop%3Fb', { method: 'DELETE' });
  });
  it('saves only the explicit app-level mode endpoint', async () => {
    const body = { mode: 'evaluate', dryRun: true, bindings: [] };
    await saveStitchEvaluationMode('app/a', body);
    expect(request).toHaveBeenCalledExactlyOnceWith('/stitch-browser/apps/app%2Fa/evaluation', { method: 'PUT', body: JSON.stringify(body) });
  });
  it('requests explicit read-only discovery scoped to an app', async () => {
    request.mockResolvedValue({ workspaces: [{ loops: [] }] });
    expect(await discoverStitchBrowserLoops('app/a')).toEqual([{ loops: [] }]);
    expect(request).toHaveBeenCalledWith('/stitch-browser/apps/app%2Fa/discover', { method: 'POST', body: '{}' });
  });
  it('requests the full read-only roster without an app id', async () => {
    request.mockResolvedValue({ workspaces: [{ loops: [] }] });
    expect(await discoverStitchBrowserRoster()).toEqual({ workspaces: [{ loops: [] }], unavailableApps: [] });
    expect(request).toHaveBeenCalledWith('/stitch-browser/discover', { method: 'POST', body: '{}' });
  });
  it('preserves partial local checkout failures and validates their shape', async () => {
    const result = { workspaces: [{ loops: [] }], unavailableApps: [{ appId: 'moved', appName: 'Moved app' }] };
    request.mockResolvedValue(result);
    expect(await discoverStitchBrowserRoster()).toEqual(result);
    request.mockResolvedValue({ ...result, unavailableApps: null });
    await expect(discoverStitchBrowserRoster()).rejects.toThrow('incomplete app discovery');
  });
  it('rejects invalid status and discovery instead of treating them as empty', async () => {
    request.mockResolvedValue({ entries: [] });
    await expect(getStitchBrowser()).rejects.toThrow('incomplete status');
    await expect(deleteStitchBrowserLoop('app', 'loop')).rejects.toThrow('incomplete status');
    request.mockResolvedValue({ ...state, evaluationApps: [{ appId: 'app', mode: 'unknown' }] });
    await expect(getStitchBrowser()).rejects.toThrow('incomplete status');
    request.mockResolvedValue({ workspaces: [{}] });
    await expect(discoverStitchBrowserLoops('app')).rejects.toThrow('incomplete loop discovery');
  });
});
