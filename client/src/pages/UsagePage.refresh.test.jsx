import socket from '../services/socket';
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getClaudeCodeModelUsage: vi.fn(() => Promise.resolve({ filesScanned: 0, models: [], totals: {} })),
  getProviderUsage: vi.fn(),
  getSettings: vi.fn(async () => ({})),
  getUsage: vi.fn(),
  getUsageBackfillStatus: vi.fn(),
  getUsageTips: vi.fn(() => Promise.resolve({ tips: [] })),
  getUsageRollingCost: vi.fn(() => Promise.resolve({ windowDays: 30, instanceCount: 1, series: [], points: [] })),
  startUsageBackfill: vi.fn(),
  updateUsageFleetBilling: vi.fn(),
}));

vi.mock('../services/apiSystem.js', () => ({
  getClaudeCodeModelUsage: api.getClaudeCodeModelUsage,
  getProviderUsage: api.getProviderUsage,
  getSettings: api.getSettings,
  getUsage: api.getUsage,
  getUsageBackfillStatus: api.getUsageBackfillStatus,
  getUsageTips: api.getUsageTips,
  getUsageRollingCost: api.getUsageRollingCost,
  startUsageBackfill: api.startUsageBackfill,
  updateUsageFleetBilling: api.updateUsageFleetBilling,
}));

const UsagePageModule = await import('./UsagePage');
const UsagePage = UsagePageModule.UsagePage;

const usage = {
  totalSessions: 1,
  totalMessages: 1,
  totalTokens: { input: 10, output: 5 },
  last7Days: [],
  hourlyActivity: Array(24).fill(0),
  topProviders: [],
  topModels: [],
  report: {
    pricingAsOf: '2026-07-01',
    providers: [],
    totals: { estimatedCost: 0, source: 'estimate' }
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getProviderUsage.mockResolvedValue({ providers: [] });
  api.getUsage.mockResolvedValue(usage);
  api.getUsageBackfillStatus.mockResolvedValue({ status: 'idle' });
  api.startUsageBackfill.mockResolvedValue({ status: 'complete', corrected: 2 });
  api.updateUsageFleetBilling.mockResolvedValue({});
});

describe('UsagePage per-provider refresh', () => {
  const card = (family, label, percentUsed) => ({
    family,
    label,
    supported: true,
    limits: [{ key: 'week', label: 'Weekly', percentUsed, percentRemaining: 100 - percentUsed }],
    activity: [],
    approximate: true,
    fetchedAt: new Date().toISOString()
  });

  beforeEach(() => {
    api.getProviderUsage.mockResolvedValue({ providers: [card('claude', 'Claude Code', 10), card('grok', 'Grok', 20)] });
  });

  it('shows one shared-account card using the newest reading and refreshes the local source', async () => {
    const peerName = 'an-unbroken-peer-name-'.repeat(5);
    const timestamp = (offset) => new Date(Date.now() + offset).toISOString();
    api.getProviderUsage.mockResolvedValue({ providers: [
      { ...card('grok', 'Grok', 20), fetchedAt: timestamp(-10_000), origin: { self: true, name: 'This instance' } },
      { ...card('grok', 'Grok', 40), fetchedAt: timestamp(-5_000), origin: { self: false, instanceId: 'peer-a', name: peerName } },
      { ...card('codex', 'Codex', 60), origin: { self: false, instanceId: 'peer-b', name: 'Peer B' } },
    ], unreportedInstances: ['Offline'] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('40% used')).toBeInTheDocument();
    expect(screen.queryByText((text) => text.includes(peerName))).not.toBeInTheDocument();
    expect(screen.queryByText(/Quota reporting is unavailable from Offline/)).not.toBeInTheDocument();
    expect(screen.getByText(/readings from the same provider are assumed to share an account/i)).toBeInTheDocument();
    expect(screen.queryByText('20% used')).not.toBeInTheDocument();
    expect(screen.getAllByRole('heading', { name: 'Grok' })).toHaveLength(1);
    expect(screen.getByText('60% used')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Refresh Grok usage' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Refresh Codex usage' })).not.toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...card('grok', 'Grok', 77), origin: { self: true, name: 'This instance' } }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    expect(await screen.findByText('77% used')).toBeInTheDocument();
    expect(screen.queryByText('40% used')).not.toBeInTheDocument();
  });

  it('reconciles fleet charts and quota cards when usage sync applies', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('Grok');
    await waitFor(() => expect(api.getUsageRollingCost).toHaveBeenCalled());
    api.getProviderUsage.mockClear(); api.getUsage.mockClear(); api.getUsageRollingCost.mockClear();
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    await waitFor(() => expect(api.getProviderUsage).toHaveBeenCalledWith({ refresh: false, scope: 'instances' }));
    await waitFor(() => expect(api.getUsage).toHaveBeenCalled());
    await waitFor(() => expect(api.getUsageRollingCost).toHaveBeenCalled());
  });

  it('does not replace a newer peer quota response with an older delayed one', async () => {
    let release;
    api.getProviderUsage.mockReset().mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    api.getProviderUsage.mockResolvedValue({ providers: [card('grok', 'Grok', 77)] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await waitFor(() => expect(api.getProviderUsage).toHaveBeenCalled());
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    expect(await screen.findByText('77% used')).toBeInTheDocument();
    await act(async () => release({ providers: [card('grok', 'Grok', 20)] }));
    expect(screen.getByText('77% used')).toBeInTheDocument();
    expect(screen.queryByText('20% used')).not.toBeInTheDocument();
  });

  it('keeps the last unexpired local meter beside failed family and full refreshes', async () => {
    const local = { ...card('grok', 'Grok', 20), origin: { self: true, name: 'This instance' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');

    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Family scrape failed' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    expect(await screen.findByText(/Family scrape failed/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();

    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Full scrape failed' }] });
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    expect(await screen.findByText(/Full scrape failed/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();

    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...card('grok', 'Grok', 55), origin: local.origin }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    expect(await screen.findByText('55% used')).toBeInTheDocument();
    expect(screen.queryByText(/Full scrape failed/)).not.toBeInTheDocument();
  });

  it('keeps a passive failure visible beside the last reading until a passive recovery', async () => {
    const local = { ...card('grok', 'Grok', 20), origin: { self: true, name: 'This instance' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');

    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Passive scrape failed' }] });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    expect(await screen.findByText(/Passive scrape failed/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();

    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...card('grok', 'Grok', 55), origin: local.origin }] });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    expect(await screen.findByText('55% used')).toBeInTheDocument();
    expect(screen.queryByText(/Passive scrape failed/)).not.toBeInTheDocument();
  });

  it('shows a newer passive limit warning without hiding an explicit refresh failure', async () => {
    const local = { ...card('codex', 'Codex', 20), fetchedAt: new Date(Date.now() - 60_000).toISOString(),
      origin: { self: true, name: 'This instance' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Explicit scrape failed' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Codex usage' }));
    expect(await screen.findByText(/Explicit scrape failed/)).toBeInTheDocument();

    const blocked = { ...local, limits: [], fetchedAt: new Date().toISOString(), error: 'Weekly limit reached',
      quotaStatus: 'limit_reached', quotaScope: 'week' };
    api.getProviderUsage.mockResolvedValueOnce({ providers: [blocked] });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    expect(await screen.findByText(/Weekly limit reached/)).toBeInTheDocument();
    expect(screen.getByText(/Explicit scrape failed/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();
  });

  it('does not revive a retained quota window that reset during a failed refresh', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const local = { ...card('grok', 'Grok', 20), limits: [{ ...card('grok', 'Grok', 20).limits[0],
      resetsAt: new Date(now + 1000).toISOString() }], origin: { self: true, name: 'This instance' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');
    clock.mockReturnValue(now + 2000);
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Scrape failed' }] });
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    expect(await screen.findByText(/Scrape failed/)).toBeInTheDocument();
    expect(screen.queryByText('20% used')).not.toBeInTheDocument();
  });

  it('expires retained windows at their reset times without another server event', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const now = Date.now();
    const local = { ...card('grok', 'Grok', 20), limits: [
      { key: 'session', label: 'Session', percentUsed: 20, percentRemaining: 80, resetsAt: new Date(now + 2000).toISOString() },
      { key: 'week', label: 'Weekly', percentUsed: 80, percentRemaining: 20, resetsAt: new Date(now + 5000).toISOString() },
    ], origin: { self: true } };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Scrape failed' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    expect(await screen.findByText(/Scrape failed/)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(screen.queryByText('20% used')).not.toBeInTheDocument();
    expect(screen.getByText('80% used')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
    expect(screen.getByText(/last available quota reading has expired/i)).toBeInTheDocument();
    expect(screen.getByText(/Scrape failed/)).toBeInTheDocument();
  });

  it('cancels the old reset timer when a newer reading replaces it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const now = Date.now();
    const local = { ...card('grok', 'Grok', 20), limits: [{ ...card('grok', 'Grok', 20).limits[0],
      resetsAt: new Date(now + 2000).toISOString() }], origin: { self: true } };
    const newer = { ...card('grok', 'Grok', 80), limits: [{ ...card('grok', 'Grok', 80).limits[0],
      resetsAt: new Date(now + 10_000).toISOString() }], origin: local.origin };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    const { unmount } = render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [newer] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await screen.findByText('80% used');
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(screen.getByText('80% used')).toBeInTheDocument();
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
  });

  it('caps a distant reset timer and re-arms it until the window expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-02T00:00:00.000Z'));
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const maxDelay = 2_147_483_647;
    const resetDelay = 3_000_000_000;
    const local = { ...card('grok', 'Grok', 20), limits: [{ ...card('grok', 'Grok', 20).limits[0],
      resetsAt: new Date(Date.now() + resetDelay).toISOString() }], origin: { self: true } };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    const { unmount } = render(<MemoryRouter><UsagePage /></MemoryRouter>);
    // Wait for the resolved API calls and React's effects before inspecting the timer.
    await act(async () => {});
    expect(screen.getByText('20% used')).toBeInTheDocument();
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), maxDelay);
    await act(async () => { await vi.advanceTimersByTimeAsync(maxDelay); });
    expect(screen.getByText('20% used')).toBeInTheDocument();
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), resetDelay - maxDelay);
    await act(async () => { await vi.advanceTimersByTimeAsync(resetDelay - maxDelay - 1); });
    expect(screen.getByText('20% used')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.queryByText('20% used')).not.toBeInTheDocument();
    expect(screen.getByText(/last available quota reading has expired/i)).toBeInTheDocument();
    unmount();
  });

  it('does not let a delayed full read roll back a newer peer from a family refresh', async () => {
    const local = { ...card('grok', 'Grok', 10), fetchedAt: '2026-01-01T00:00:00.000Z', origin: { self: true, name: 'This instance' } };
    const peer = (percentUsed, capturedAt) => ({ ...card('grok', 'Grok', percentUsed), fetchedAt: capturedAt,
      origin: { self: false, instanceId: 'peer', name: 'Peer', capturedAt } });
    const oldPeer = peer(20, '2026-01-02T00:00:00.000Z');
    const newPeer = peer(80, '2026-01-03T00:00:00.000Z');
    api.getProviderUsage.mockResolvedValue({ providers: [local, oldPeer] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    let finishFamily, finishOldFull;
    let fullReads = 0;
    api.getProviderUsage.mockImplementation(({ family }) => family
      ? new Promise((resolve) => { finishFamily = resolve; })
      : ++fullReads === 1 ? new Promise((resolve) => { finishOldFull = resolve; })
        : Promise.resolve({ providers: [local, newPeer] }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    await act(async () => finishFamily({ providers: [local, newPeer] }));
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    await act(async () => finishOldFull({ providers: [local, oldPeer] }));
    expect(screen.getByText('80% used')).toBeInTheDocument();
    expect(screen.queryByText('20% used')).not.toBeInTheDocument();
  });

  it('retains a failed refresh diagnostic when a follow-up read serves an older cached card', async () => {
    const earlier = (ms) => new Date(Date.now() - ms).toISOString();
    const local = { ...card('grok', 'Grok', 20), fetchedAt: earlier(60_000), origin: { self: true, name: 'This instance' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    let finishFamily, finishOldFull;
    let fullReads = 0;
    api.getProviderUsage.mockImplementation(({ family }) => family
      ? new Promise((resolve) => { finishFamily = resolve; })
      : ++fullReads === 1 ? new Promise((resolve) => { finishOldFull = resolve; })
        : Promise.resolve({ providers: [local] }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    // A failed Codex-style fallback can carry telemetry older than even the
    // retained cache; the failed attempt itself happened after both.
    await act(async () => finishFamily({ providers: [{ ...local, limits: [], fetchedAt: earlier(120_000), error: 'Scrape failed' }] }));
    expect(await screen.findByText(/Scrape failed/)).toBeInTheDocument();
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    await act(async () => finishOldFull({ providers: [local] }));
    expect(screen.getByText(/Scrape failed/)).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], activity: [] }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh Grok usage' })).toBeEnabled());
    expect(screen.getByText(/Scrape failed/)).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, fetchedAt: new Date().toISOString() }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await waitFor(() => expect(screen.queryByText(/Scrape failed/)).not.toBeInTheDocument());
  });

  it('retains a forced refresh error even when a quota event overtakes its response', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    let finishForced;
    api.getProviderUsage.mockImplementation(({ refresh }) => refresh
      ? new Promise((resolve) => { finishForced = resolve; })
      : Promise.resolve({ providers: [card('claude', 'Claude Code', 10), card('grok', 'Grok', 20)] }));
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    await act(async () => { socket.emit('provider-quota:updated', {}); });
    await act(async () => finishForced({ providers: [card('claude', 'Claude Code', 10),
      { ...card('grok', 'Grok', 20), limits: [], error: 'Forced scrape failed' }] }));
    expect(await screen.findByText(/Forced scrape failed/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();
  });

  it('shows an unsuccessful live refresh even when fallback telemetry contains a meter', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...card('grok', 'Grok', 25), refreshUnavailable: true }] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    expect(await screen.findByText('25% used')).toBeInTheDocument();
    expect(screen.getByText('Live quota refresh was unavailable; displayed readings may be out of date.')).toBeInTheDocument();
    expect(screen.queryByText(/^This instance/)).not.toBeInTheDocument();
  });

  it('keeps a newer local meter when an unsuccessful live refresh falls back to older telemetry', async () => {
    const stamp = (ago) => new Date(Date.now() - ago).toISOString();
    const local = { ...card('codex', 'Codex', 80), fetchedAt: stamp(10_000), origin: { self: true, name: 'This instance' } };
    const fallback = { ...card('codex', 'Codex', 40), fetchedAt: stamp(20_000), origin: local.origin, refreshUnavailable: true };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('80% used');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [fallback] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Codex usage' }));
    expect(await screen.findByText(/Live quota refresh was unavailable/)).toBeInTheDocument();
    expect(screen.getByText('80% used')).toBeInTheDocument();
    expect(screen.queryByText('40% used')).not.toBeInTheDocument();
  });

  it('does not hide a newer limit-reached warning while retaining an older meter', async () => {
    const local = { ...card('codex', 'Codex', 20), fetchedAt: new Date(Date.now() - 60_000).toISOString(),
      origin: { self: true, name: 'This instance' } };
    const blocked = { ...local, limits: [], fetchedAt: new Date().toISOString(), error: 'Weekly limit reached',
      quotaStatus: 'limit_reached', quotaScope: 'week' };
    api.getProviderUsage.mockResolvedValue({ providers: [local] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('20% used');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [blocked] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Codex usage' }));
    expect(await screen.findByText(/Weekly limit reached/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();
  });

  it('shows a failed live refresh when its local fallback expired but a peer meter is current', async () => {
    const local = { ...card('grok', 'Grok', 20), fetchedAt: '2026-01-01T00:00:00.000Z', origin: { self: true, name: 'Local Box' } };
    const peer = { ...card('grok', 'Grok', 55), fetchedAt: '2026-01-03T00:00:00.000Z', origin: { self: false, instanceId: 'peer', name: 'Peer' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local, peer] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('55% used');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], quotaStatus: 'expired', error: 'Old window reset', refreshUnavailable: true }, peer] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    expect(await screen.findByText('Live quota refresh was unavailable; displayed readings may be out of date.')).toBeInTheDocument();
    expect(screen.getByText('55% used')).toBeInTheDocument();
    expect(screen.queryByText('Old window reset')).not.toBeInTheDocument();
    expect(screen.queryByText('Peer')).not.toBeInTheDocument();
  });

  it('retains a forced refresh network failure after a cached read overtakes it', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    let failForced;
    api.getProviderUsage.mockImplementation(({ refresh }) => refresh
      ? new Promise((_, reject) => { failForced = reject; })
      : Promise.resolve({ providers: [card('claude', 'Claude Code', 10), card('grok', 'Grok', 20)] }));
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    await act(async () => { socket.emit('provider-quota:updated', {}); });
    await act(async () => failForced(new Error('synthetic network error')));
    expect(await screen.findByText(/Couldn’t refresh all provider quotas/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();
  });

  it('clears a local refresh failure when Refresh all confirms the provider was disabled', async () => {
    const local = { ...card('grok', 'Grok', 20), origin: { self: true, name: 'This instance' } };
    const peer = { ...card('grok', 'Grok', 40), origin: { self: false, instanceId: 'peer', name: 'Peer' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local, peer] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByRole('button', { name: 'Refresh Grok usage' });
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Local scrape failed' }, peer] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    expect(await screen.findByText(/Local scrape failed/)).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [peer] });
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    await waitFor(() => expect(screen.queryByText(/Local scrape failed/)).not.toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Grok' })).toBeInTheDocument();
  });

  it('keeps an image failure when an incomplete read omits the local card', async () => {
    const local = { family: 'imagegen', label: 'Image Gen', supported: true,
      limits: [{ key: 'imagegen-grok', label: 'Grok images', percentUsed: 100 }], metrics: [], origin: { self: true, name: 'This instance' } };
    const peer = { ...local, limits: [], metrics: [{ key: 'imagegen-grok', label: 'Grok images', value: 'No renders' }], origin: { self: false, instanceId: 'peer', name: 'Peer' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local, peer], imageQuotaComplete: true });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByRole('button', { name: 'Refresh Image Gen usage' });
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Local image read failed' }, peer], imageQuotaComplete: false });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Image Gen usage' }));
    expect(await screen.findByText(/Local image read failed/)).toBeInTheDocument();
    expect(screen.getByText(/Grok images: refusal observed/)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Image activity reported by Peer' })).getByText('No renders')).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [{ ...local, limits: [], error: 'Local image read failed' }, peer], imageQuotaComplete: false });
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    expect(await screen.findByText('Image quota status is unavailable.')).toBeInTheDocument();
    expect(screen.getByText(/Grok images: refusal observed/)).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [peer], imageQuotaComplete: false });
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    expect(await screen.findByText('Image quota status is unavailable.')).toBeInTheDocument();
    expect(screen.getByText(/Local image read failed/)).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [peer], imageQuotaComplete: true });
    fireEvent.click(screen.getByRole('button', { name: /Refresh all/ }));
    await waitFor(() => expect(screen.queryByText(/Local image read failed/)).not.toBeInTheDocument());
    expect(screen.queryByText('Image quota status is unavailable.')).not.toBeInTheDocument();
  });

  it('shows a passive image error beside the retained observation, including without a prior card', async () => {
    const image = { family: 'imagegen', label: 'Image Gen', supported: true,
      limits: [{ key: 'imagegen-grok', label: 'Grok images', percentUsed: 100 }], metrics: [], origin: { self: true, name: 'This instance' } };
    api.getProviderUsage.mockResolvedValue({ providers: [image], imageQuotaComplete: true });
    const { unmount } = render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText(/Grok images: refusal observed/)).toBeInTheDocument();
    const failed = { ...image, limits: [], error: 'Synthetic ledger failure' };
    api.getProviderUsage.mockResolvedValueOnce({ providers: [failed], imageQuotaComplete: false });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    expect(await screen.findByText(/Synthetic ledger failure/)).toBeInTheDocument();
    expect(screen.getByText(/Grok images: refusal observed/)).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValueOnce({ providers: [], imageQuotaComplete: false });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    expect(screen.getByText(/Synthetic ledger failure/)).toBeInTheDocument();
    unmount();

    api.getProviderUsage.mockResolvedValue({ providers: [], imageQuotaComplete: true });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('No enabled providers report subscription usage.');
    api.getProviderUsage.mockResolvedValueOnce({ providers: [failed], imageQuotaComplete: false });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    expect(await screen.findByText(/Synthetic ledger failure/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Image Gen' })).toBeInTheDocument();
  });

  it('reconciles a full reading after a concurrent family refresh fails', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('Grok');
    let failFamily;
    api.getProviderUsage.mockImplementation(({ family }) => family === 'grok'
      ? new Promise((_, reject) => { failFamily = reject; })
      : Promise.resolve({ providers: [card('grok', 'Grok', 55), card('claude', 'Claude Code', 10)] }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage', applied: 1 }); });
    await act(async () => failFamily(new Error('synthetic failure')));
    expect(await screen.findByText('55% used')).toBeInTheDocument();
  });

  it('does not reload quotas when a family refresh fails after leaving Usage', async () => {
    const { unmount } = render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const refresh = await screen.findByRole('button', { name: 'Refresh Grok usage' });
    let failFamily;
    api.getProviderUsage.mockClear();
    api.getProviderUsage.mockImplementationOnce(() => new Promise((_, reject) => { failFamily = reject; }));

    fireEvent.click(refresh);
    unmount();
    await act(async () => failFamily(new Error('synthetic failure')));

    expect(api.getProviderUsage).toHaveBeenCalledTimes(1);
  });

  it('re-reads only the clicked provider and swaps that card in', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    await screen.findByText('Grok');
    expect(await screen.findByText('20% used')).toBeInTheDocument();

    api.getProviderUsage.mockResolvedValueOnce({ providers: [card('grok', 'Grok', 77)] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));

    await waitFor(() => expect(api.getProviderUsage).toHaveBeenCalledWith({ refresh: true, family: 'grok', scope: 'instances', silent: false }));
    // The refreshed card updates; the untouched Claude card keeps its reading.
    expect(await screen.findByText('77% used')).toBeInTheDocument();
    expect(screen.getByText('10% used')).toBeInTheDocument();
  });

  // The per-card control was a bare 12-14px icon (#8779): a finger that missed
  // it fell back on Refresh all, which respawns every family's scrape.
  it('gives both refresh controls a 44px touch target and blocks a duplicate per-card request', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const grokRefresh = await screen.findByRole('button', { name: 'Refresh Grok usage' });
    const refreshAll = screen.getByRole('button', { name: /Refresh all/ });
    for (const button of [grokRefresh, refreshAll]) {
      expect(button.className.split(/\s+/)).toEqual(expect.arrayContaining(['min-w-11', 'min-h-11']));
    }

    let settle;
    api.getProviderUsage.mockClear();
    api.getProviderUsage.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    fireEvent.click(grokRefresh);
    await waitFor(() => expect(grokRefresh).toBeDisabled());
    fireEvent.click(grokRefresh);
    expect(api.getProviderUsage).toHaveBeenCalledTimes(1);
    expect(api.getProviderUsage).toHaveBeenCalledWith({ refresh: true, family: 'grok', scope: 'instances', silent: false });
    // The untouched card stays tappable while Grok's scrape is in flight.
    expect(screen.getByRole('button', { name: 'Refresh Claude Code usage' })).toBeEnabled();

    settle({ providers: [card('grok', 'Grok', 50)] });
    expect(await screen.findByText('50% used')).toBeInTheDocument();
    expect(grokRefresh).toBeEnabled();
  });

  it('keeps the four provider cards in a compact mobile grid', async () => {
    api.getProviderUsage.mockResolvedValue({
      providers: ['claude', 'agy', 'codex', 'grok'].map((family) => card(family, family, 20))
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    const providerGrid = await screen.findByLabelText('Subscription provider usage');
    expect(providerGrid.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['grid-cols-2', 'sm:grid-cols-1', 'lg:grid-cols-2'])
    );
    expect(within(providerGrid).getAllByRole('heading')).toHaveLength(4);
  });

  it('drops a card whose provider is no longer enabled', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('Grok');

    api.getProviderUsage.mockResolvedValueOnce({ providers: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));

    await waitFor(() => expect(screen.queryByText('Grok')).not.toBeInTheDocument());
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
  });
});
