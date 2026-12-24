import socket from '../services/socket';
vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { renderAndTypeOnMount } from '../test/typeOnMount.jsx';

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
const { arrangeQuotaCells } = UsagePageModule;
const { RangeDateInput } = await import('../components/usage/CostReportSection.jsx');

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

describe('UsagePage federated quota readings', () => {
  const fleetCard = {
    family: 'claude',
    label: 'Claude Code',
    supported: true,
    limits: [{ key: 'week', label: 'Weekly', percentUsed: 65, percentRemaining: 35 }],
    activity: [],
    approximate: true,
    fetchedAt: '2026-09-03T11:00:00.000Z',
    note: 'Across 2 federated instances (this machine, Example Box) — meters show the freshest reading across them.',
    fleet: {
      count: 2,
      instances: [
        { instanceId: 'inst-self', name: null, self: true, fetchedAt: '2026-09-03T10:00:00.000Z' },
        { instanceId: 'inst-peer', name: 'Example Box', self: false, fetchedAt: '2026-09-03T11:00:00.000Z' },
      ],
    },
  };

  it('shows the subscription plan name on the quota card when the reading named a tier', async () => {
    api.getProviderUsage.mockResolvedValue({
      providers: [{
        family: 'grok',
        label: 'Grok',
        supported: true,
        plan: 'SuperGrok',
        limits: [{ key: 'week', label: 'Weekly', percentUsed: 8, percentRemaining: 92 }],
        activity: [],
        approximate: true,
        fetchedAt: '2026-09-03T11:00:00.000Z',
      }],
    });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('SuperGrok')).toBeInTheDocument();
  });

  it('shows unified quota without source names or instance counts', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [fleetCard] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    expect(await screen.findByText('65% used')).toBeInTheDocument();
    expect(screen.queryByText('2 instances')).not.toBeInTheDocument();
    expect(screen.queryByText(/Example Box/)).not.toBeInTheDocument();
    expect(screen.queryByText(fleetCard.note)).not.toBeInTheDocument();
  });

  it('shows no fleet pill on a single-machine install', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [{ ...fleetCard, fleet: undefined, note: 'This machine only — other federated instances have not reported a reading yet.' }] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    await screen.findByText('Claude Code');
    expect(screen.queryByText(/^\d+ instances$/)).not.toBeInTheDocument();
  });

  it('uses a current quota without displaying a superseded expired peer', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [
      { family: 'grok', label: 'Grok', supported: true, fetchedAt: '2026-11-02T00:00:00.000Z',
        limits: [{ key: 'week', label: 'Weekly', percentUsed: 20, percentRemaining: 80 }], origin: { self: true, name: 'Local Box' } },
      { family: 'grok', label: 'Grok', supported: true, fetchedAt: '2026-10-20T00:00:00.000Z', limits: [],
        quotaStatus: 'expired', error: 'Every window in this reading has since reset — refresh for a current one.',
        origin: { self: false, instanceId: 'old', name: 'synthetic-offline-peer' } },
    ] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    const grid = screen.getByLabelText('Subscription provider usage');
    expect(grid).not.toHaveTextContent('synthetic-offline-peer');
    expect(grid).not.toHaveTextContent('Local Box');
    expect(grid).not.toHaveTextContent('since reset');
    expect(within(grid).queryByText(/^\d+ instances$/)).not.toBeInTheDocument();
  });

  it('shows one provider-level expired state when only activity and expired windows remain', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [
      { family: 'grok', label: 'Grok', supported: true, fetchedAt: '2026-11-02T00:00:00.000Z', limits: [],
        activity: [{ period: 'week', requests: 8, sessions: 2 }], origin: { self: true, name: 'Local Box' } },
      { family: 'grok', label: 'Grok', supported: true, fetchedAt: '2026-10-20T00:00:00.000Z', limits: [],
        quotaStatus: 'expired', error: 'Window reset', origin: { self: false, instanceId: 'old', name: 'synthetic-offline-peer' } },
    ] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('The last available quota reading has expired. Refresh for a current reading.')).toBeInTheDocument();
    const grid = screen.getByLabelText('Subscription provider usage');
    expect(grid).not.toHaveTextContent('synthetic-offline-peer');
    expect(grid).not.toHaveTextContent('Local Box');
    expect(within(grid).queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('keeps one observed image refusal alongside available render counts without inventing a quota', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [
      { family: 'imagegen', label: 'Image Gen', supported: true, limits: [],
        metrics: [{ key: 'imagegen-grok', label: 'Grok images', value: 'No renders' }],
        fetchedAt: '2026-01-03T00:00:00.000Z', origin: { self: true, name: 'This instance' } },
      { family: 'imagegen', label: 'Image Gen', supported: true,
        limits: [{ key: 'imagegen-grok', label: 'Grok images', percentUsed: 100, percentRemaining: 0 }],
        fetchedAt: '2026-01-02T00:00:00.000Z', origin: { self: false, instanceId: 'peer', name: 'Peer' } },
      { family: 'imagegen', label: 'Image Gen', supported: true,
        limits: [{ key: 'imagegen-grok', label: 'Grok images', percentUsed: 100, percentRemaining: 0 }],
        fetchedAt: '2026-01-01T00:00:00.000Z', origin: { self: false, instanceId: 'peer-two', name: 'Other Peer' } },
    ] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText(/Grok images: refusal observed/)).toBeInTheDocument();
    expect(screen.getAllByText(/Grok images: refusal observed/)).toHaveLength(1);
    expect(screen.getByText(/Grok images: refusal observed/)).toHaveTextContent(/reported .* ago/);
    expect(screen.getByText('No renders')).toBeInTheDocument();
    expect(within(screen.getByLabelText('Subscription provider usage')).queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getAllByRole('heading', { name: 'Image Gen' })).toHaveLength(1);
    expect(screen.getByText('Image providers do not report a quota meter.')).toBeInTheDocument();
    expect(screen.queryByText(/^Peer/)).not.toBeInTheDocument();
  });

  it('shows a newer diagnostic alongside an older meter', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [
      { family: 'codex', label: 'Codex', supported: true, limits: [], error: 'Weekly limit reached', quotaStatus: 'limit_reached',
        fetchedAt: '2026-01-03T00:00:00.000Z', origin: { self: true, name: 'This instance' } },
      { family: 'codex', label: 'Codex', supported: true,
        limits: [{ key: 'week', label: 'Weekly', percentUsed: 20, percentRemaining: 80 }],
        fetchedAt: '2026-01-02T00:00:00.000Z', origin: { self: false, instanceId: 'peer', name: 'Peer' } },
    ] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    expect(screen.getByText('Weekly limit reached')).toBeInTheDocument();
    expect(screen.queryByText(/^This instance/)).not.toBeInTheDocument();
  });

  it('retains local advisories when a peer supplies the newest quota', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [
      { family: 'codex', label: 'Codex', supported: true, routingOverridden: true,
        limits: [{ key: 'week', label: 'Weekly', percentUsed: 10, percentRemaining: 90 }],
        fetchedAt: '2026-01-01T00:00:00.000Z', origin: { self: true, name: 'This instance' } },
      { family: 'codex', label: 'Codex', supported: true,
        limits: [{ key: 'week', label: 'Weekly', percentUsed: 20, percentRemaining: 80 }],
        fetchedAt: '2026-01-02T00:00:00.000Z', origin: { self: false, instanceId: 'peer', name: 'Peer' } },
    ] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('20% used')).toBeInTheDocument();
    expect(screen.getByText('Model routing may bypass this quota.')).toBeInTheDocument();
  });

  // A federated card can be filled by a peer while this machine's own scrape is
  // still running. The meters are worth showing meanwhile, but the card must
  // keep saying it is still reading — that flag is what keeps the page polling
  // until the local reading lands, instead of settling on a stand-in.
  it('shows a peer reading while this machine is still scraping, without hiding that it is still reading', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [{ ...fleetCard, pending: true }] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    // Both, not either: the meters are the best number available right now, and
    // the spinner is what says a better one is coming (and what the page's
    // pending poll keys on, so the local reading actually swaps in).
    expect(await screen.findByText('65% used')).toBeInTheDocument();
    expect(screen.getByText('Reading quota…')).toBeInTheDocument();
  });

  it('shows an older reading age without a machine attribution', async () => {
    const hoursAgo = (h) => new Date(Date.now() - h * 60 * 60 * 1000).toISOString();
    // `stale` is now a server-computed verdict (period-relative, see
    // server/lib/quota/quotaWindows.js) — this fixture stands in for what the API
    // would have stamped: the 50h-old weekly reading is well past its window's
    // threshold, the moment-old session reading is not.
    api.getProviderUsage.mockResolvedValue({ providers: [{
      ...fleetCard,
      limits: [
        { key: 'week', label: 'Weekly', percentUsed: 12, percentRemaining: 88, readAt: hoursAgo(50), readBy: 'inst-peer', readByName: 'Example Box', stale: true },
        { key: 'session', label: 'Session', percentUsed: 30, percentRemaining: 70, readAt: hoursAgo(0), readBy: null, readByName: null, stale: false },
      ],
    }] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    // The stand-in says whose reading it is and how old — a 12% weekly figure
    // read two days ago must not read as this moment's.
    expect(await screen.findByText(/read 2d ago/)).toBeInTheDocument();
    expect(screen.queryByText(/on Example Box/)).not.toBeInTheDocument();
    // This machine's own reading carries no such caption.
    expect(screen.getByText('30% used')).toBeInTheDocument();
  });
});

describe('UsagePage mobile provider-card layout', () => {
  const metricsCard = {
    family: 'imagegen',
    label: 'Image Gen',
    supported: true,
    plan: 'pro',
    limits: [],
    activity: [],
    metrics: [
      { key: 'codex', label: 'Codex · image_gen', value: 'No renders · 24h', detail: 'quota not reported by this CLI' },
      { key: 'grok', label: 'Grok · image_gen', value: 'No renders · 24h', detail: 'quota not reported by this CLI' },
    ],
    fleet: {
      count: 2,
      instances: [
        { instanceId: 'inst-self', name: null, self: true, fetchedAt: '2026-09-03T10:00:00.000Z' },
        { instanceId: 'inst-peer', name: 'Example Box', self: false, fetchedAt: '2026-09-03T11:00:00.000Z' },
      ],
    },
  };

  it('hides the plan badge at phone width while retaining image render tiles', async () => {
    api.getProviderUsage.mockResolvedValue({ providers: [metricsCard] });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    await screen.findByRole('heading', { name: 'Image Gen' });
    const tokens = screen.getByText('pro').className.split(/\s+/);
    expect(tokens).toContain('hidden');
    expect(tokens).not.toContain('inline-flex');
    expect(screen.queryByText('2 instances')).not.toBeInTheDocument();
    expect(screen.getAllByText('No renders · 24h')).toHaveLength(2);
    expect(screen.getByText('Image providers do not report a quota meter.')).toBeInTheDocument();
  });

  it('restores image period controls and keeps peer observations separate across refresh', async () => {
    const cardWithPeriods = {
      family: 'imagegen',
      label: 'Image Gen',
      supported: true,
      limits: [],
      activity: [],
      period: '24h',
      fetchedAt: '2026-11-01T12:00:00.000Z',
      origin: { self: true, instanceId: 'self', name: 'This instance' },
      metrics: [
        {
          key: 'imagegen-agy',
          label: 'Agy · generate_image',
          value: '2 renders · 24h',
          detail: 'quota not reported by this CLI',
          periods: {
            '24h': { key: '24h', label: '24h', count: 2, failed: 0, value: '2 renders · 24h', detail: 'quota not reported by this CLI' },
            '7d': { key: '7d', label: 'Week', count: 7, failed: 1, value: '7 renders · week', detail: '1 failed' },
            '30d': { key: '30d', label: 'Month', count: 25, failed: 1, value: '25 renders · month', detail: '1 failed' },
            reset: { key: 'reset', label: 'Reset', count: 1, failed: 0, value: '1 render · reset', detail: 'since last reset' },
          },
        },
      ],
    };

    const peer = { ...cardWithPeriods, fetchedAt: '2026-11-01T11:00:00.000Z',
      origin: { self: false, instanceId: 'peer', name: 'Example Box' },
      metrics: [{ key: 'imagegen-codex', label: 'Codex · image_gen', value: '5 renders · 24h' }] };
    api.getProviderUsage.mockResolvedValue({ providers: [cardWithPeriods, peer] });
    // The report mounts other cards whose fetches settle after the quota heading.
    await act(async () => { render(<MemoryRouter><UsagePage /></MemoryRouter>); });

    await screen.findByRole('heading', { name: 'Image Gen' });
    const localActivity = screen.getByRole('region', { name: 'Image activity reported by This instance' });
    const peerActivity = screen.getByRole('region', { name: 'Image activity reported by Example Box' });
    expect(within(localActivity).getByText('2 renders · 24h')).toBeInTheDocument();
    expect(within(peerActivity).getByText('5 renders · 24h')).toBeInTheDocument();
    expect(screen.queryByText('7 renders · 24h')).not.toBeInTheDocument();
    expect(screen.getByText('Render counts are observations from each instance, not account-wide totals.')).toBeInTheDocument();
    const periods = within(localActivity).getByRole('group', { name: 'Usage period' });
    fireEvent.click(within(periods).getByRole('button', { name: 'Week' }));
    expect(within(localActivity).getByText('7 renders · week')).toBeInTheDocument();
    expect(within(localActivity).getByText('1 failed')).toBeInTheDocument();
    expect(within(peerActivity).getByText('5 renders · 24h')).toBeInTheDocument();
    fireEvent.click(within(periods).getByRole('button', { name: 'Month' }));
    expect(within(localActivity).getByText('25 renders · month')).toBeInTheDocument();
    fireEvent.click(within(periods).getByRole('button', { name: 'Reset' }));
    expect(within(localActivity).getByText('1 render · reset')).toBeInTheDocument();
    fireEvent.click(within(periods).getByRole('button', { name: '24h' }));
    expect(within(localActivity).getByText('2 renders · 24h')).toBeInTheDocument();
    fireEvent.click(within(periods).getByRole('button', { name: 'Week' }));
    api.getProviderUsage.mockResolvedValue({ providers: [
      { ...cardWithPeriods, fetchedAt: '2026-11-01T13:00:00.000Z', metrics: [{ ...cardWithPeriods.metrics[0],
        periods: { ...cardWithPeriods.metrics[0].periods, '7d': { value: '8 renders · week', detail: '1 failed' } } }] },
      peer,
    ] });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Image Gen usage' }));
    expect(await within(localActivity).findByText('8 renders · week')).toBeInTheDocument();
    expect(within(periods).getByRole('button', { name: 'Week' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByLabelText('Subscription provider usage')).queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('Image providers do not report a quota meter.')).toBeInTheDocument();
  });
});

describe('arrangeQuotaCells', () => {
  const q = (family) => ({ family, label: family });

  it('orders Claude, Antigravity, then a shared Codex+Grok cell, then the rest', () => {
    // Server order deliberately differs from display order.
    const cells = arrangeQuotaCells(['claude', 'codex', 'agy', 'grok', 'imagegen'].map(q));
    expect(cells.map((c) => c.cards.map((card) => card.family))).toEqual([
      ['claude'], ['agy'], ['codex', 'grok'], ['imagegen']
    ]);
  });

  it('collapses a shared cell to the one family of the pair that is enabled', () => {
    const cells = arrangeQuotaCells([q('grok'), q('claude')]);
    expect(cells.map((c) => c.key)).toEqual(['claude', 'grok']);
  });

  it('renders a family it has no display preference for exactly once, in server order', () => {
    const cells = arrangeQuotaCells([q('imagegen'), q('newthing')]);
    expect(cells.map((c) => c.cards.map((card) => card.family))).toEqual([['imagegen'], ['newthing']]);
  });
});

describe('UsagePage provider reset times', () => {
  it('localizes an ISO reset and adds the relative countdown', async () => {
    // A minute past the 3h mark, so the floor in `timeUntil` can't round to 2h.
    const resetsAt = new Date(Date.now() + 3 * 60 * 60 * 1000 + 60_000).toISOString();
    api.getProviderUsage.mockResolvedValue({
      providers: [{
        family: 'claude',
        label: 'Claude',
        supported: true,
        limits: [{ key: 'week', label: 'Weekly', percentUsed: 40, percentRemaining: 60, resetsAt, timezone: 'UTC' }],
        activity: [],
        approximate: true,
        fetchedAt: new Date().toISOString()
      }]
    });

    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    // Every adapter emits ISO now, so the card must never show a CLI's own
    // wording — it shows a localized instant plus "in 3h".
    const reset = await screen.findByText(/resets .*\(in 3h\)/);
    expect(reset).toBeInTheDocument();
    expect(reset.className.split(/\s+/)).not.toContain('hidden');
    expect(reset.textContent).not.toContain(resetsAt);
  });

  it('uses the configured reset zone when the browser defaults to UTC', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-15T18:53:00Z'));
    const originalFormat = Date.prototype.toLocaleString;
    vi.spyOn(Date.prototype, 'toLocaleString').mockImplementation(function (_locales, options) {
      return originalFormat.call(this, 'en-US', { timeZone: 'UTC', ...options });
    });
    api.getSettings.mockResolvedValueOnce({ timezone: 'America/Los_Angeles' });
    api.getProviderUsage.mockResolvedValue({
      providers: [{
        family: 'claude', label: 'Claude', supported: true, activity: [],
        fetchedAt: '2026-12-15T18:53:00Z',
        limits: [{ key: 'week', label: 'Weekly', percentUsed: 100, percentRemaining: 0,
          resetsAt: '2026-12-15T21:00:00.000Z', timezone: 'UTC' }]
      }]
    });

    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    expect(await screen.findByText(/resets Dec 15, 1:00 PM PST \(in 2h\)/)).toBeInTheDocument();
  });

  it('gives the Grok weekly reset its own full-width row on the cramped mobile card', async () => {
    // Grok shares a mobile grid cell with Codex, so its card is the narrowest —
    // the reset row must stack under "% used" (flex-col) rather than squeeze
    // onto the same line (flex-row), which was clipping/overlapping it.
    const resetsAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000 + 60_000).toISOString();
    api.getProviderUsage.mockResolvedValue({
      providers: [{
        family: 'grok',
        label: 'Grok',
        supported: true,
        limits: [{ key: 'weekly', label: 'Weekly', percentUsed: 8, percentRemaining: 92, resetsAt }],
        activity: [],
        approximate: true,
        fetchedAt: new Date().toISOString()
      }]
    });

    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    const reset = await screen.findByText(/resets .*\(in 2d\)/);
    expect(reset.className.split(/\s+/)).not.toContain('hidden');
    const row = reset.parentElement;
    expect(row.className.split(/\s+/)).toEqual(expect.arrayContaining(['flex-col', 'sm:flex-row']));
  });
});

// The provider-quota section reads every provider on mount, well after the page
// shell has painted. A centered spinner there let the whole page below it jump
// by the card grid's height once the reading landed (#4147).
describe('UsagePage provider-quota loading state (#4147)', () => {
  it('reserves the quota card grid instead of centering a spinner', async () => {
    // Never resolves — hold the section on its loading branch.
    api.getProviderUsage.mockReturnValue(new Promise(() => {}));

    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    const region = await screen.findByRole('status', { name: 'Reading provider usage' });
    expect(region).toHaveAttribute('aria-busy', 'true');
    expect(region.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
    // Mirrors the loaded grid so the cards land where the placeholders were.
    expect(region.innerHTML).toContain('lg:grid-cols-2');
  });
});

describe('UsagePage free-tier section (#7408)', () => {
  const freeTier = {
    basis: 'ledger',
    providers: [{
      id: 'opencode-zen-cli',
      name: 'OpenCode Zen CLI',
      free: true,
      sessions: 3,
      messages: 5,
      tokensIn: 1200,
      tokensOut: 3400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      source: 'mixed',
      estimatedCost: 0,
      rateMatch: 'free',
      models: [{
        model: 'opencode/big-pickle',
        sessions: 3,
        messages: 5,
        tokensIn: 1200,
        tokensOut: 3400,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        source: 'mixed',
        estimatedCost: 0,
        rateMatch: 'free'
      }]
    }],
    blocks: [{
      providerId: 'opencode-zen-cli',
      model: null,
      category: 'usage-limit',
      message: 'hit your usage limit',
      resetHint: '2 hours',
      at: Date.now() - 60_000,
      volumeSince: { sessions: 1, messages: 2, tokensIn: 100, tokensOut: 200 }
    }]
  };

  it('renders free-tier queries, tokens, and the observed block from the report payload', async () => {
    api.getUsage.mockResolvedValue({ ...usage, freeTier });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    expect(await screen.findByText('Free-tier usage')).toBeInTheDocument();
    expect(screen.getByText('OpenCode Zen CLI')).toBeInTheDocument();
    expect(screen.getByText('opencode/big-pickle')).toBeInTheDocument();
    // Observed block with its reset hint and since-volume.
    expect(screen.getByText(/provider said: 2 hours/)).toBeInTheDocument();
    expect(screen.getByText(/out since/)).toBeInTheDocument();
  });

  it('renders an empty state when no free-tier usage exists yet', async () => {
    api.getUsage.mockResolvedValue({ ...usage, freeTier: { basis: 'ledger', providers: [], blocks: [] } });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);

    expect(await screen.findByText('No free-tier usage recorded in this period.')).toBeInTheDocument();
  });
});

describe('UsagePage custom date range inputs', () => {
  it('keeps a half-typed date instead of resetting it, and commits once complete', async () => {
    api.getUsage.mockResolvedValue(usage);
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    // Settle mount-time fetches before interacting with the form. ClaudeCodeModelTokensCard
    // calls getClaudeCodeModelUsage on mount; waiting here ensures all mount effects complete
    // before we read the input value, avoiding act warnings from deferred state updates.
    await act(async () => {});
    const from = await screen.findByLabelText('From date');
    const periodGroup = within(screen.getByRole('group', { name: 'Usage report period' }));
    expect(periodGroup.getByRole('button', { name: '7 days', pressed: true })).toBeInTheDocument();
    await act(async () => { fireEvent.click(periodGroup.getByRole('button', { name: '30 days' })); });
    expect(periodGroup.getByRole('button', { name: '30 days', pressed: true })).toBeInTheDocument();
    expect(periodGroup.getByRole('button', { name: '7 days', pressed: false })).toBeInTheDocument();
    const callsBefore = api.getUsage.mock.calls.length;

    // Partially typed segments surface as value "" (happy-dom lacks badInput, so
    // assert the complete-date path plus that a stray year-0002 date never commits).
    fireEvent.change(from, { target: { value: '0002-09-29' } });
    expect(from.value).toBe('0002-09-29');
    expect(api.getUsage.mock.calls.length).toBe(callsBefore);

    // The commit has no debounce: it updates the URL param, and an effect then refetches.
    // Awaiting act flushes that whole chain, so the assertion never races a wall-clock timeout.
    await act(async () => { fireEvent.change(from, { target: { value: '2026-09-29' } }); });
    expect(api.getUsage.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(from.value).toBe('2026-09-29');
    const presets = periodGroup.getAllByRole('button', { pressed: false });
    expect(presets).toHaveLength(4);
    for (const button of presets) expect(button).toHaveAttribute('type', 'button');
  });
});

describe('RangeDateInput', () => {
  it('keeps a date typed as the field appears', () => {
    const onCommit = vi.fn();
    const from = renderAndTypeOnMount(<RangeDateInput id="from" label="From date" value="2026-09-01" onCommit={onCommit} />, 'From date', '0002-09-29');
    expect(from).toHaveValue('0002-09-29');
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.blur(from); // left half-typed: the date in use shows again
    expect(from).toHaveValue('2026-09-01');
  });
});

describe('UsagePage report range freshness (#10687)', () => {
  const pricedUsage = (estimatedCost) => ({ ...usage, report: { ...usage.report, totals: { estimatedCost } } });

  it('labels retained figures during a pending and failed replacement, then clears the error on retry', async () => {
    api.getUsage.mockResolvedValueOnce(pricedUsage(123.45));
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    expect(await screen.findByText('$123.45')).toBeInTheDocument();
    let rejectRange;
    api.getUsage.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectRange = reject; }));
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    expect(await screen.findByText('Loading selected usage range…')).toBeInTheDocument();
    expect(screen.getByText('Showing usage for 7 days. Retained figures may be stale.')).toBeInTheDocument();
    expect(screen.getByText('$123.45')).toBeInTheDocument();
    await act(async () => rejectRange(new Error('Example unavailable')));
    expect(screen.getByRole('alert')).toHaveTextContent('Usage unavailable for the selected range.');
    expect(screen.getByText('Showing usage for 7 days. Retained figures may be stale.')).toBeInTheDocument();
    api.getUsage.mockResolvedValueOnce(pricedUsage(456.78));
    fireEvent.click(screen.getByRole('button', { name: 'Retry usage' }));
    expect(await screen.findByText('$456.78')).toBeInTheDocument();
    expect(screen.getByText('Showing usage for 30 days.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.getUsage).toHaveBeenLastCalledWith({ period: '30d' }, { silent: true });
  });

  it('keeps controls and retry available after an initial invalid custom-range failure', async () => {
    api.getUsage.mockRejectedValueOnce(new Error('Example invalid range'));
    render(<MemoryRouter initialEntries={['/?from=2026-09-30&to=2026-09-01']}><UsagePage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Usage unavailable');
    expect(screen.queryByText('No usage data available')).not.toBeInTheDocument();
    const from = screen.getByLabelText('From date');
    expect(from).toHaveValue('2026-09-30');
    expect(screen.getByRole('button', { name: 'Retry usage' })).toBeEnabled();
    api.getUsage.mockResolvedValueOnce(pricedUsage(12.34));
    fireEvent.change(from, { target: { value: '2026-08-01' } });
    expect(await screen.findByText('$12.34')).toBeInTheDocument();
    expect(screen.getByText('Showing usage for 2026-08-01 to 2026-09-01.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores a superseded failure without clearing the latest pending request or successful report', async () => {
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    await screen.findByText('Showing usage for 7 days.');
    let rejectOlder;
    let resolveLatest;
    api.getUsage.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOlder = reject; }));
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    api.getUsage.mockReturnValueOnce(new Promise((resolve) => { resolveLatest = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: '90 days' }));
    await act(async () => rejectOlder(new Error('Example stale failure')));
    expect(screen.getByText('Loading selected usage range…')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => resolveLatest(pricedUsage(90)));
    expect(screen.getByText('Showing usage for 90 days.')).toBeInTheDocument();
    expect(screen.getByText('$90.00')).toBeInTheDocument();
    expect(screen.queryByText('Loading selected usage range…')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});


describe('UsagePage image accounting', () => {
  it('shows image accounting as unavailable without hiding the text report or inventing zero usage', async () => {
    api.getUsage.mockResolvedValue({ ...usage, report: { ...usage.report, totals: { estimatedCost: 12 } }, imageRenders: { error: 'Image render usage is unavailable.' } });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const card = await screen.findByRole('region', { name: 'Codex image usage' });
    expect(within(card).getByRole('status')).toHaveTextContent('Image render usage is unavailable. Text usage remains available.');
    expect(within(card).queryByText(/saved outputs|\$0/)).not.toBeInTheDocument();
    expect(screen.getAllByText('$12.00').length).toBeGreaterThan(0);
  });

  it('shows saved render activity separately from unknown image cost and allowance', async () => {
    api.getUsage.mockResolvedValue({ ...usage, imageRenders: { renderGroups: 8, codexSessions: 6, savedOutputs: 10, jobIdentityGroups: 2, imageCostUsd: null } });
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const card = await screen.findByRole('region', { name: 'Codex image usage' });
    expect(within(card).getByText(/6 Codex sessions · 10 saved outputs/)).toBeInTheDocument();
    expect(within(card).getByText(/Image tokens, image cost and subscription allowance attribution: unknown/)).toBeInTheDocument();
    expect(within(card).queryByText(/\$0/)).not.toBeInTheDocument();
    expect(within(card).getByText(/2 additional render groups use saved job IDs/)).toBeInTheDocument();
    const reads = api.getUsage.mock.calls.length;
    await act(async () => { socket.emit('image-gen:completed', { mode: 'codex' }); });
    await waitFor(() => expect(api.getUsage.mock.calls.length).toBe(reads + 1));
  });

  it('renders PageHeader with the BarChart3 icon', async () => {
    api.getUsage.mockResolvedValue(usage);
    render(<MemoryRouter><UsagePage /></MemoryRouter>);
    const heading = screen.getByRole('heading', { level: 1, name: 'Subscription Usage' });
    expect(heading).toBeInTheDocument();
    const icon = heading.parentElement?.parentElement?.querySelector('svg');
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveClass('lucide-chart-column');
    await act(async () => {});
  });
});
