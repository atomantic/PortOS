import socket from '../services/socket';
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('events');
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

describe('UsagePage native usage history', () => {
  it('is the single standard report: no native/legacy tabs, names native coverage, and refetches on a native update', async () => {
    api.getUsage.mockResolvedValue({ ...usage, coverage: { instanceCount: 1 }, nativeSources: [
      { family: 'codex', label: 'Codex', coverageStart: '2026-07-01', updatedAt: '2026-07-20T12:00:00.000Z', hasHistory: true },
      { family: 'grok', label: 'Grok', coverageStart: null, updatedAt: null, hasHistory: false },
    ] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const note = await screen.findByText(/come from each app/);
    expect(note).toHaveTextContent('Codex (from 2026-07-01)');
    expect(note).not.toHaveTextContent('Grok');
    expect(screen.queryByRole('tab', { name: /legacy/i })).toBeNull();
    expect(screen.queryByRole('tab', { name: /native history/i })).toBeNull();
    const calls = api.getUsage.mock.calls.length;
    await act(async () => { socket.emit('usage:native-history-updated', {}); });
    await waitFor(() => expect(api.getUsage.mock.calls.length).toBeGreaterThan(calls));
  });
});

describe('UsagePage quota billing selection', () => {
  const local = { family: 'grok', label: 'Grok', supported: true, fetchedAt: '2026-01-01T00:00:00.000Z',
    limits: [{ key: 'week', label: 'Weekly', percentUsed: 20, percentRemaining: 80 }], origin: { self: true } };
  const peer = { family: 'grok', label: 'Grok', supported: true, fetchedAt: '2026-01-02T00:00:00.000Z',
    limits: [{ key: 'week', label: 'Weekly', percentUsed: 80, percentRemaining: 20 }],
    origin: { self: false, instanceId: 'synthetic-peer', name: 'Synthetic peer', capturedAt: '2026-01-02T00:00:00.000Z' } };
  const totals = { sessions: 2, messages: 3, tokensIn: 100, tokensOut: 200, estimatedCost: 1 };

  beforeEach(() => {
    api.getUsage.mockResolvedValue({ ...usage, fleet: { instances: [
      { instanceId: 'self', name: 'Local', self: true, usesSubscriptions: true, totals },
      { instanceId: 'synthetic-peer', name: 'Synthetic peer', usesSubscriptions: true, totals },
    ] } });
    api.getProviderUsage.mockResolvedValue({ providers: [local, peer] });
  });

  it('updates quota cards when billing is switched off and back on using saved peer readings', async () => {
    let included = true;
    api.updateUsageFleetBilling.mockImplementation(async ({ usesSubscriptions }) => { included = usesSubscriptions; return {}; });
    api.getProviderUsage.mockImplementation(async ({ scope }) => ({ providers: scope === 'peers'
      ? (included ? [peer] : []) : [local, ...(included ? [peer] : [])] }));
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    api.getProviderUsage.mockClear();
    fireEvent.click((await screen.findAllByRole('switch', { name: 'Count Synthetic peer toward subscription totals' }))[0]);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
    await waitFor(() => expect(api.getProviderUsage).toHaveBeenCalledWith({ scope: 'peers', silent: true }));
    expect(api.getProviderUsage.mock.calls.every(([args]) => args.scope === 'peers')).toBe(true);
    fireEvent.click(screen.getAllByRole('switch', { name: 'Exclude Synthetic peer from subscription totals (pays API rates)' })[0]);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    expect(api.getUsage).toHaveBeenCalled();
  });

  it('keeps the existing quota selection when the billing save fails', async () => {
    api.updateUsageFleetBilling.mockRejectedValueOnce(new Error('synthetic save failure'));
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    api.getProviderUsage.mockClear();
    fireEvent.click((await screen.findAllByRole('switch', { name: 'Count Synthetic peer toward subscription totals' }))[0]);
    await waitFor(() => expect(api.updateUsageFleetBilling).toHaveBeenCalled());
    expect(screen.getByText('80% used')).toBeInTheDocument();
    expect(api.getProviderUsage).not.toHaveBeenCalled();
  });

  it('keeps the initial loading state when billing changes before the local read completes', async () => {
    let finishInitial;
    api.getProviderUsage.mockImplementation(({ scope }) => scope === 'peers'
      ? Promise.resolve({ providers: [] }) : new Promise((resolve) => { finishInitial = resolve; }));
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await waitFor(() => expect(finishInitial).toBeTypeOf('function'));
    await act(async () => { socket.emit('usage:fleet-billing-updated', {}); });
    expect(screen.getByLabelText('Reading provider usage')).toBeInTheDocument();
    expect(screen.queryByText('No enabled providers report subscription usage.')).not.toBeInTheDocument();
    await act(async () => finishInitial({ providers: [local, peer] }));
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
  });

  it('does not restore excluded peer cards from delayed full or family reads', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    let finishFull, finishFamily;
    let fullReads = 0;
    api.getProviderUsage.mockImplementation(({ scope, family }) => {
      if (scope === 'peers') return Promise.resolve({ providers: [] });
      if (family) return new Promise((resolve) => { finishFamily = resolve; });
      return ++fullReads === 1 ? new Promise((resolve) => { finishFull = resolve; }) : Promise.resolve({ providers: [local] });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage' }); });
    await waitFor(() => expect(finishFull).toBeTypeOf('function'));
    await act(async () => { socket.emit('usage:fleet-billing-updated', {}); });
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    await act(async () => finishFamily({ providers: [local, peer] }));
    await act(async () => finishFull({ providers: [local, peer] }));
    expect(screen.getByText('20% used')).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
  });

  it('describes an empty cache-only response as having no saved quota readings', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [], cacheOnly: true });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('No saved provider quota readings.')).toBeInTheDocument();
  });

  it('preserves a newer local provider removal across a billing change and older family response', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    let finishFamily;
    api.getProviderUsage.mockImplementation(({ scope, family }) => {
      if (family) return new Promise((resolve) => { finishFamily = resolve; });
      return Promise.resolve({ providers: [], ...(scope === 'instances' ? { imageQuotaComplete: true } : {}) });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Grok usage' }));
    await waitFor(() => expect(finishFamily).toBeTypeOf('function'));
    await act(async () => { socket.emit('usage:fleet-billing-updated', {}); });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage' }); });
    expect(await screen.findByText('No enabled providers report subscription usage.')).toBeInTheDocument();
    await act(async () => finishFamily({ providers: [local, peer] }));
    expect(screen.getByText('No enabled providers report subscription usage.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Grok' })).not.toBeInTheDocument();
  });

  it('retains the last local reading and its failure warning when peer eligibility is unknown', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    const failedLocal = { ...local, limits: [], fetchedAt: '2026-01-03T00:00:00.000Z', error: 'Synthetic local quota failure' };
    api.getProviderUsage.mockResolvedValue({ providers: [failedLocal], federationUnavailable: true, excludedInstanceIds: null });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage' }); });
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    expect(screen.getByText('Synthetic local quota failure')).toBeInTheDocument();
    expect(screen.getByText(/Some peer quota readings are unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
  });

  it('clears unverified peers and reports an unavailable peer-only read', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    api.getProviderUsage.mockImplementation(async ({ scope }) => scope === 'peers'
      ? { providers: [], federationUnavailable: true } : { providers: [local, peer] });
    await act(async () => { socket.emit('usage:fleet-billing-updated', {}); });
    expect(await screen.findByText(/Couldn’t update peer quota readings/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
  });

  it('does not retain peer quotas when a full read cannot verify billing settings', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValue({ providers: [local], federationUnavailable: true, excludedInstanceIds: null });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage' }); });
    expect(await screen.findByText(/Some peer quota readings are unavailable/)).toBeInTheDocument();
    expect(screen.getByText('20% used')).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
  });

  it('keeps verified eligible peers but drops newly billed peers when the peer store is unavailable', async () => {
    const allowed = { ...peer, fetchedAt: '2026-01-01T12:00:00.000Z',
      limits: [{ key: 'week', label: 'Weekly', percentUsed: 50, percentRemaining: 50 }],
      origin: { self: false, instanceId: 'allowed-peer', name: 'Allowed peer' } };
    api.getProviderUsage.mockResolvedValue({ providers: [local, peer, allowed] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    api.getProviderUsage.mockResolvedValue({ providers: [local], federationUnavailable: true, excludedInstanceIds: ['synthetic-peer'] });
    await act(async () => { socket.emit('sync:progress', { phase: 'applied', category: 'usage' }); });
    expect(await screen.findByText('50% used')).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
    expect(screen.getByText(/Some peer quota readings are unavailable/)).toBeInTheDocument();
  });

  it('ignores an older peer-only response after a second billing invalidation', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('80% used')).toBeInTheDocument();
    let finishOld;
    let reads = 0;
    api.getProviderUsage.mockImplementation(({ scope }) => {
      if (scope !== 'peers') return Promise.resolve({ providers: [local, peer] });
      return ++reads === 1 ? new Promise((resolve) => { finishOld = resolve; }) : Promise.resolve({ providers: [] });
    });
    await act(async () => { socket.emit('usage:fleet-billing-updated', {}); });
    await waitFor(() => expect(finishOld).toBeTypeOf('function'));
    await act(async () => { socket.emit('usage:fleet-billing-updated', {}); });
    await act(async () => finishOld({ providers: [peer] }));
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    expect(screen.queryByText('80% used')).not.toBeInTheDocument();
  });
});

describe('UsagePage subscription savings', () => {
  it('describes retained opted-out history without showing a missing-data warning', async () => {
    api.getUsage.mockResolvedValue({ ...usage,
      coverage: { instanceCount: 2, missingInstances: [], notSyncingInstances: ['Saved peer'], incompleteMonths: [],
        classificationUnreported: [], transcriptUnreported: [], hourlyIncomplete: false },
      imageRenders: { incomplete: false, codexSessions: 0, savedOutputs: 0 },
      freeTier: { providers: [], blocks: [], blocksIncomplete: false },
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const note = await screen.findByText('Usage sync is off for Saved peer. Their saved history remains included.');
    expect(note).not.toHaveClass('text-port-warning');
    expect(screen.queryByText(/No usage snapshot from/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Partial chart: some instance history/)).not.toBeInTheDocument();
    expect(screen.queryByText(/some instances did not report complete image receipts/)).not.toBeInTheDocument();
    expect(screen.queryByText(/have not reported their observed block history/)).not.toBeInTheDocument();
  });

  it('updates fleet counts with the selected period and identifies unavailable data', async () => {
    const report = (sessions, tokens, cost) => ({
      providers: [{ id: 'example', name: 'Example', sessions, messages: sessions, tokensIn: tokens, tokensOut: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCost: cost, models: [] }],
      totals: { sessions, messages: sessions, tokensIn: tokens, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCost: cost },
    });
    api.getUsage.mockImplementation(({ period }) => Promise.resolve({
      ...usage,
      report: period === '30d' ? report(300, 900, 30) : report(7, 21, 7),
      activity: [{ date: '2026-01-01', label: '2026-01-01', sessions: period === '30d' ? 300 : 7 }],
      hourlyActivity: Array(24).fill(0),
      imageRenders: { incomplete: true, codexSessions: 0, savedOutputs: 0 },
      coverage: { instanceCount: 2, missingInstances: ['Offline'], notSyncingInstances: [], incompleteMonths: ['2025-01'], hourlyIncomplete: true },
    }));
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('Usage from 2 reported instances; peer data reflects the last sync.')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Monthly estimated API cost and tokens' })).getByText(/No usage snapshot from Offline/)).toBeInTheDocument();
    expect(screen.getByText(/Partial months 2025-01 are excluded/)).toBeInTheDocument();
    expect(screen.getByText(/some instances did not report complete image receipts/)).toBeInTheDocument();
    expect(screen.getByText(/older sessions or unavailable instances/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    await waitFor(() => expect(api.getUsage).toHaveBeenLastCalledWith({ period: '30d' }, { silent: true }));
    expect(await screen.findByText('Showing usage for 30 days.')).toBeInTheDocument();
    expect(screen.getAllByText('300').length).toBeGreaterThan(0);
  });

  it('updates quota cards on completion without recurring fetches', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await waitFor(() => expect(api.getProviderUsage).toHaveBeenCalledTimes(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(api.getProviderUsage).toHaveBeenCalledTimes(1);
    api.getProviderUsage.mockResolvedValue({ providers: [{
      family: 'claude', label: 'Claude Code', supported: true,
      limits: [{ key: 'week', label: 'Updated window', percentUsed: 73, percentRemaining: 27 }],
    }] });
    await act(async () => { socket.emit('provider-quota:updated', {}); });
    expect(await screen.findByText('Updated window')).toBeInTheDocument();
    expect(api.getProviderUsage).toHaveBeenCalledTimes(2);
    expect(api.getProviderUsage).toHaveBeenLastCalledWith({ refresh: false, scope: 'instances' });
  });

  const savings = {
    range: { start: '2026-02-01', end: '2026-02-07', days: 7 },
    configured: false,
    unmatchedApiCost: 0,
    families: [{
      family: 'claude', label: 'Claude Code', enabled: true, monthlyCost: 0, configured: false,
      periodCost: 0, apiCost: 30, savings: 0, multiplier: null
    }],
    totals: { monthlyCost: 0, periodCost: 0, apiCost: 0, savings: 0, savingsPercent: null, multiplier: null }
  };

  it('does not label complete subscription savings partial because fleet pricing is incomplete', async () => {
    api.getUsage.mockResolvedValue({ ...usage, subscriptionSavings: { ...savings, costIncomplete: false },
      coverage: { instanceCount: 2, pricingIncomplete: true, missingInstances: [], notSyncingInstances: [], incompleteMonths: [] } });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText(/Fleet API cost includes only classified usage and is incomplete/)).toBeInTheDocument();
    expect(screen.queryByText(/API costs and savings are incomplete/)).not.toBeInTheDocument();
  });

  it('renders the read-only savings card from the report payload', async () => {
    api.getUsage.mockResolvedValue({ ...usage, subscriptionSavings: savings });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(screen.getByRole('tab', { name: 'Usage' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Subscription vs. API Cost')).toBeInTheDocument();
    // Plan prices are edited on Subscriptions, never inline on the Usage report.
    expect(screen.queryByLabelText('Monthly cost for Claude Code')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save costs/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Manage plans' })).toHaveAttribute('href', '/models/subscriptions');
  });
});

describe('UsagePage historical reconciliation', () => {
  it('renders backfill events without polling and reconciles missed updates', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.getUsageBackfillStatus.mockResolvedValue({ status: 'running', processed: 1, total: 5 });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('Processing 1 of 5 runs…')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(api.getUsageBackfillStatus).toHaveBeenCalledTimes(1);
    api.getUsageBackfillStatus.mockResolvedValue({ status: 'running', processed: 3, total: 5 });
    await act(async () => { socket.emit('usage-backfill:updated', {}); });
    expect(await screen.findByText('Processing 3 of 5 runs…')).toBeInTheDocument();
    expect(api.getUsageBackfillStatus).toHaveBeenCalledTimes(2);
    const usageReads = api.getUsage.mock.calls.length;
    api.getUsageBackfillStatus.mockResolvedValue({ status: 'complete', corrected: 4 });
    await act(async () => { socket.emit('usage-backfill:updated', {}); });
    expect(await screen.findByText('Corrected 4 runs.')).toBeInTheDocument();
    expect(api.getUsage.mock.calls.length).toBe(usageReads + 1);
    await act(async () => { socket.emit('connect'); });
    expect(api.getUsageBackfillStatus).toHaveBeenCalledTimes(4);
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    api.getUsageBackfillStatus.mockResolvedValue({ status: 'error', error: 'Example scan failed' });
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(api.getUsageBackfillStatus).toHaveBeenCalledTimes(5);
    expect(await screen.findByText('Example scan failed')).toBeInTheDocument();
  });

  it('runs local repair from the warning and refreshes both charts after partial failure', async () => {
    api.getUsage.mockResolvedValue({ ...usage, coverage: { pricingIncomplete: true, classificationGaps: [] } });
    let finish;
    api.startUsageBackfill.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('What’s missing and how to fix it'));
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile local history' }));
    expect(screen.getByRole('button', { name: 'Reconciling local history…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Reconcile now/ })).toBeDisabled();
    const rollingReads = api.getUsageRollingCost.mock.calls.length;
    const usageReads = api.getUsage.mock.calls.length;
    await act(async () => finish({ status: 'error', corrected: 1, error: 'One saved transcript was unreadable' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('One saved transcript was unreadable');
    expect(api.startUsageBackfill).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.getUsageRollingCost.mock.calls.length).toBeGreaterThan(rollingReads));
    expect(api.getUsage.mock.calls.length).toBeGreaterThan(usageReads);
  });

  it('reconciles a completion that beats the start response', async () => {
    api.startUsageBackfill.mockResolvedValue({ status: 'running' });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const button = await screen.findByRole('button', { name: 'Reconcile now' });
    api.getUsageBackfillStatus.mockResolvedValue({ status: 'complete', corrected: 3 });
    fireEvent.click(button);
    expect(await screen.findByText('Corrected 3 runs.')).toBeInTheDocument();
    expect(api.startUsageBackfill).toHaveBeenCalledTimes(1);
  });

  it('shows the Grok rows reconcile added', async () => {
    api.startUsageBackfill.mockResolvedValue({
      status: 'complete',
      corrected: 2,
      grok: {
        added: 3,
        turns: 1,
        images: 2,
        videos: 0,
        backedUp: true,
        note: 'Long-context premiums were not added because no Grok usage scan has run yet.',
      },
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile now' }));
    expect(await screen.findByText('Corrected 2 runs.')).toBeInTheDocument();
    expect(await screen.findByText('Added 1 long-context turn and 2 images. Long-context premiums were not added because no Grok usage scan has run yet.')).toBeInTheDocument();
  });

  it('shows the Codex speed rows reconcile added', async () => {
    api.startUsageBackfill.mockResolvedValue({
      status: 'complete',
      corrected: 0,
      codex: { added: 2, sessions: 2, backedUp: true, note: null },
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile now' }));
    expect(await screen.findByText('Added fast-mode premiums for 2 Codex sessions.')).toBeInTheDocument();
  });

  it('says when reconcile found the Grok ledger already repaired', async () => {
    api.startUsageBackfill.mockResolvedValue({
      status: 'complete',
      corrected: 0,
      grok: { added: 0, turns: 0, images: 0, videos: 0, backedUp: false, note: null },
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile now' }));
    expect(await screen.findByText('Grok usage was already recorded.')).toBeInTheDocument();
  });

  it('shows the Antigravity rows reconcile added', async () => {
    api.startUsageBackfill.mockResolvedValue({
      status: 'complete',
      corrected: 1,
      agy: {
        added: 4,
        images: 4,
        backedUp: true,
        note: null,
      },
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile now' }));
    expect(await screen.findByText('Corrected 1 run.')).toBeInTheDocument();
    expect(await screen.findByText('Added 4 images.')).toBeInTheDocument();
  });

  it('starts only from the explicit user action and reports completion', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    const button = await screen.findByRole('button', { name: 'Reconcile now' });
    expect(api.startUsageBackfill).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => expect(api.startUsageBackfill).toHaveBeenCalledWith({ silent: true }));
    expect(await screen.findByText('Corrected 2 runs.')).toBeInTheDocument();
  });
});

describe('UsagePage breakdown visualization and responsiveness', () => {
  it('renders top providers and top models with visual percentage badges and cost metrics', async () => {
    const richUsage = {
      ...usage,
      topProviders: [
        { id: 'claude', name: 'Claude Code', sessions: 10, tokens: 8000 }
      ],
      topModels: [
        { model: 'claude-3-7-sonnet', sessions: 10, tokens: 8000 }
      ],
      report: {
        pricingAsOf: '2026-07-01',
        providers: [
          {
            id: 'claude',
            name: 'Claude Code',
            sessions: 10,
            tokensIn: 5000,
            tokensOut: 3000,
            cacheReadTokens: 1000,
            cacheWriteTokens: 200,
            estimatedCost: 1.5,
            source: 'measured',
            models: [
              {
                model: 'claude-3-7-sonnet',
                sessions: 10,
                tokensIn: 5000,
                tokensOut: 3000,
                cacheReadTokens: 1000,
                cacheWriteTokens: 200,
                images: 2,
                videoSeconds: 6,
                estimatedCost: 1.5
              }
            ]
          }
        ],
        totals: { estimatedCost: 1.5, source: 'measured' }
      }
    };
    api.getUsage.mockResolvedValue(richUsage);

    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    expect(await screen.findByText('Top Providers')).toBeInTheDocument();
    expect(screen.getByText('Top Models')).toBeInTheDocument();

    // Check percentage share badges and cost
    const percentBadges = screen.getAllByText('100%');
    expect(percentBadges.length).toBeGreaterThan(0);

    const costDisplays = screen.getAllByText('$1.50');
    expect(costDisplays.length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2 images/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/6s video/).length).toBeGreaterThan(0);
  });
});
