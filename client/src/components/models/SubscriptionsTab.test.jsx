import socket from '../../services/socket';
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('events');
  return { default: new EventEmitter() };
});
afterEach(() => vi.useRealTimers());
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getSubscriptions: vi.fn(),
  getUsage: vi.fn(),
  getProviderUsage: vi.fn(),
  updateSubscriptions: vi.fn(),
  setSubscriptionEnabled: vi.fn(),
}));
vi.mock('../../services/apiSystem.js', () => ({
  getSubscriptions: api.getSubscriptions,
  getSettings: async () => ({}),
  getUsage: api.getUsage,
  getProviderUsage: api.getProviderUsage,
  updateSubscriptions: api.updateSubscriptions,
  setSubscriptionEnabled: api.setSubscriptionEnabled,
}));

const { default: SubscriptionsTab, buildRowPatch, parseCostInput, resolvePlanTier } = await import('./SubscriptionsTab');

describe('parseCostInput', () => {
  it('reads a price, tolerating a typed dollar sign', () => {
    expect(parseCostInput('200')).toBe(200);
    expect(parseCostInput('$19.99')).toBe(19.99);
  });

  // Empty and 0 must be SENT as a clear, not omitted — omitting them would
  // leave the cancelled plan's old price in place.
  it('maps an emptied or zeroed field to an explicit clear', () => {
    expect(parseCostInput('')).toBeNull();
    expect(parseCostInput('0')).toBeNull();
  });

  it('skips unparseable input rather than clearing a fat-fingered price', () => {
    expect(parseCostInput('abc')).toBeUndefined();
    expect(parseCostInput('-5')).toBeUndefined();
  });
});

const claudeRow = {
  family: 'claude',
  label: 'Claude Code',
  enabled: true,
  monthlyCost: 200,
  planTier: 'Max 5x',
  providers: [{ id: 'claude-code', name: 'Claude Code', enabled: true }],
};

const codexRow = {
  family: 'codex',
  label: 'Codex',
  enabled: false,
  monthlyCost: 20,
  planTier: null,
  providers: [{ id: 'codex-cli', name: 'Codex', enabled: false }],
};

const renderTab = () => render(<MemoryRouter><SubscriptionsTab /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  api.getSubscriptions.mockResolvedValue({ families: [claudeRow, codexRow], costs: {}, tiers: {} });
  api.getUsage.mockResolvedValue({
    subscriptionSavings: {
      families: [
        { family: 'claude', configured: true, periodCost: 46, apiCost: 812.44, savings: 766.44 },
        { family: 'codex', configured: true, periodCost: 4.6, apiCost: 2, savings: -2.6 },
      ],
    },
  });
  api.getProviderUsage.mockResolvedValue({
    providers: [{
      family: 'claude', label: 'Claude Code', supported: true, pending: false, plan: 'max_5x',
      limits: [{ key: 'week', label: 'Weekly', percentUsed: 40, percentRemaining: 60 }],
    }],
  });
  api.updateSubscriptions.mockResolvedValue({ families: [claudeRow, codexRow] });
  api.setSubscriptionEnabled.mockResolvedValue({
    family: 'codex', enabled: true, applied: true, changed: ['codex-cli'],
    families: [claudeRow, { ...codexRow, enabled: true }],
  });
});

describe('resolvePlanTier', () => {
  it('prefers what the user recorded over what the CLI scraped', () => {
    expect(resolvePlanTier(claudeRow, { plan: 'max_20x' })).toBe('Max 5x');
  });

  // Without this fallback the user would be asked to type a plan name PortOS
  // already reports, and the two pages could pill different answers for it.
  it('falls back to the scraped plan name when nothing was recorded', () => {
    expect(resolvePlanTier(codexRow, { plan: 'pro' })).toBe('pro');
  });

  // 'unknown' is the scrape saying it could not read a plan — which is exactly
  // the case the manual field exists for, so it must not be pilled as one.
  it('shows nothing when neither side knows the plan', () => {
    expect(resolvePlanTier(codexRow, { plan: 'unknown' })).toBeNull();
    expect(resolvePlanTier(codexRow, undefined)).toBeNull();
  });
});

describe('buildRowPatch', () => {
  it('returns null when nothing the user typed differs from what is stored', () => {
    expect(buildRowPatch(claudeRow, undefined)).toBeNull();
    expect(buildRowPatch(claudeRow, { cost: '200', tier: 'Max 5x' })).toBeNull();
  });

  it('patches only the field that changed', () => {
    expect(buildRowPatch(claudeRow, { cost: '200', tier: 'Max 20x' })).toEqual({ tier: 'Max 20x' });
    expect(buildRowPatch(claudeRow, { cost: '100' })).toEqual({ cost: 100 });
  });

  it('carries an emptied field through as a clear', () => {
    expect(buildRowPatch(claudeRow, { cost: '', tier: '' })).toEqual({ cost: null, tier: null });
  });

  it('skips an unparseable price rather than clearing a fat-fingered one', () => {
    expect(buildRowPatch(claudeRow, { cost: 'abc' })).toBeNull();
  });
});

describe('SubscriptionsTab', () => {
  it('replaces the skeleton with a retryable error when the plans read fails', async () => {
    api.getSubscriptions.mockRejectedValueOnce(new Error('Plans unavailable'));
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load subscriptions');
    expect(screen.queryByLabelText('Loading subscriptions')).not.toBeInTheDocument();
    expect(screen.queryByText(/No subscriptions to manage/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByLabelText('Enable the Codex subscription')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('updates quota cards on completion without recurring fetches', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderTab();
    await screen.findByText('Weekly');
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(api.getProviderUsage).toHaveBeenCalledTimes(1);
    api.getProviderUsage.mockResolvedValue({ providers: [{
      family: 'claude', label: 'Claude Code', supported: true,
      limits: [{ key: 'week', label: 'Updated window', percentUsed: 73, percentRemaining: 27 }],
    }] });
    await act(async () => { socket.emit('provider-quota:updated', {}); });
    expect(await screen.findByText('Updated window')).toBeInTheDocument();
    expect(api.getProviderUsage).toHaveBeenCalledTimes(2);
    expect(api.getProviderUsage).toHaveBeenLastCalledWith({ refresh: false });
  });

  it('shows that a quota refresh runs, and keeps the meters when it fails', async () => {
    renderTab();
    await screen.findByText('Weekly');
    const { promise, reject } = Promise.withResolvers();
    api.getProviderUsage.mockReturnValueOnce(promise);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh quota' }));
    expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeDisabled();
    await act(async () => reject(new Error('offline')));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not refresh quota');
    expect(screen.getByText('Weekly')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('renders one row per plan with its tier, price, spend and quota', async () => {
    renderTab();
    expect(await screen.findByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByText('Codex')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Max 5x')).toBeInTheDocument();
    expect(screen.getByDisplayValue('200')).toBeInTheDocument();
    // Spend figures come from the savings block, quota meters from the scrape.
    expect(screen.getByText('$812.44')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Weekly')).toBeInTheDocument());
  });

  // The whole point of the page: it manages PortOS-side tracking, not billing.
  it('states that it never touches provider billing', async () => {
    renderTab();
    await screen.findByText('Claude Code');
    expect(screen.getByText(/does not change, pause or cancel anything with the provider/i)).toBeInTheDocument();
  });

  it('toggles a subscription through the family endpoint and re-reads the rows', async () => {
    renderTab();
    await screen.findByText('Codex');
    fireEvent.click(screen.getByLabelText('Enable the Codex subscription'));
    await waitFor(() => expect(api.setSubscriptionEnabled).toHaveBeenCalledWith(
      { family: 'codex', enabled: true },
    ));
    // The handler's own rows are applied, so no follow-up GET is needed to
    // learn the state it just computed.
    await waitFor(() => expect(screen.getByLabelText('Disable the Codex subscription')).toBeInTheDocument());
    expect(api.getSubscriptions).toHaveBeenCalledTimes(1);
  });

  // A disabled plan keeps its price: the row and its stored cost must survive a
  // toggle, or cancelling a plan for a week would silently lose what it costs.
  it('keeps a disabled plan listed with its price intact', async () => {
    api.getSubscriptions.mockResolvedValue({
      families: [{ ...claudeRow, enabled: false, providers: [{ id: 'claude-code', name: 'Claude Code', enabled: false }] }],
      costs: { claude: 200 },
      tiers: { claude: 'Max 5x' },
    });
    renderTab();
    expect(await screen.findByText('Claude Code')).toBeInTheDocument();
    expect(screen.getByDisplayValue('200')).toBeInTheDocument();
    expect(screen.getByLabelText('Enable the Claude Code subscription')).toHaveAttribute('aria-checked', 'false');
  });

  it('saves a changed tier and price in one request', async () => {
    renderTab();
    await screen.findByText('Claude Code');
    fireEvent.change(screen.getByLabelText('Plan tier for Claude Code'), { target: { value: 'Max 20x' } });
    fireEvent.change(screen.getByLabelText('Monthly cost for Claude Code'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the Claude Code plan' }));
    await waitFor(() => expect(api.updateSubscriptions).toHaveBeenCalledWith(
      { costs: { claude: 100 }, tiers: { claude: 'Max 20x' } },
    ));
    expect(api.updateSubscriptions).toHaveBeenCalledTimes(1);
  });

  // Only a PRICE moves the savings figures, so a tier edit must not trigger a
  // full cost-report + fleet rebuild.
  it('does not rebuild the usage report for a tier-only edit', async () => {
    renderTab();
    await screen.findByText('Claude Code');
    await waitFor(() => expect(api.getUsage).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('Plan tier for Claude Code'), { target: { value: 'Max 20x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the Claude Code plan' }));
    await waitFor(() => expect(api.updateSubscriptions).toHaveBeenCalled());
    expect(api.getUsage).toHaveBeenCalledTimes(1);
  });

  // A quota read is a multi-second CLI scrape per family; the window it is
  // being compared against has nothing to do with it.
  it('refetches only the spend figures when the period changes', async () => {
    renderTab();
    await screen.findByText('Claude Code');
    await waitFor(() => expect(api.getProviderUsage).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '90 days' }));
    await waitFor(() => expect(api.getUsage).toHaveBeenCalledTimes(2));
    expect(api.getProviderUsage).toHaveBeenCalledTimes(1);
    expect(api.getSubscriptions).toHaveBeenCalledTimes(1);
  });

  it('offers no toggle for a priced plan with no provider configured', async () => {
    api.getSubscriptions.mockResolvedValue({
      families: [{ family: 'grok', label: 'Grok', enabled: false, monthlyCost: 30, planTier: null, providers: [] }],
      costs: { grok: 30 },
      tiers: {},
    });
    renderTab();
    expect(await screen.findByText(/No provider configured/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Enable the Grok subscription')).toBeDisabled();
  });

  // A failed save must keep the typed price on screen so the user can retry;
  // clearing the draft unconditionally is what made the value silently revert.
  it('keeps the typed price when the save is rejected', async () => {
    api.updateSubscriptions.mockRejectedValue(new Error('server error'));
    renderTab();
    await screen.findByText('Claude Code');
    fireEvent.change(screen.getByLabelText('Monthly cost for Claude Code'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the Claude Code plan' }));
    await waitFor(() => expect(api.updateSubscriptions).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByLabelText('Monthly cost for Claude Code')).toHaveValue(100);
  });

  // The switch is controlled by the server's rows, so a rejected toggle must
  // leave it on the stored state rather than flipping it optimistically.
  it('leaves the switch on the server state when the toggle is rejected', async () => {
    api.setSubscriptionEnabled.mockRejectedValue(new Error('server error'));
    renderTab();
    await screen.findByText('Codex');
    fireEvent.click(screen.getByLabelText('Enable the Codex subscription'));
    await waitFor(() => expect(api.setSubscriptionEnabled).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByLabelText('Enable the Codex subscription')).toHaveAttribute('aria-checked', 'false');
  });

  it('says so when there is nothing to manage', async () => {
    api.getSubscriptions.mockResolvedValue({ families: [], costs: {}, tiers: {} });
    renderTab();
    expect(await screen.findByText(/No subscriptions to manage/i)).toBeInTheDocument();
  });
});

describe('leaving with unsaved plan edits', () => {
  const renderInApp = () => render(
    <MemoryRouter initialEntries={['/models/subscriptions']}>
      <Link to="/models/status">Status</Link>
      <Routes>
        <Route path="/models/subscriptions" element={<SubscriptionsTab />} />
        <Route path="*" element={<p>Status page</p>} />
      </Routes>
    </MemoryRouter>,
  );

  it('keeps the draft through a period change, then asks before leaving and saves nothing on Discard', async () => {
    renderInApp();
    const tier = await screen.findByLabelText('Plan tier for Codex');
    fireEvent.change(tier, { target: { value: 'Pro' } });
    fireEvent.click(screen.getByRole('button', { name: '30 days' }));
    await waitFor(() => expect(api.getUsage).toHaveBeenLastCalledWith({ period: '30d' }, { silent: true }));
    expect(tier).toHaveValue('Pro');
    expect(screen.queryByRole('button', { name: 'Keep editing' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Status' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Status page')).toBeInTheDocument();
    expect(api.updateSubscriptions).not.toHaveBeenCalled();
  });

  it('keeps what was typed while the save ran', async () => {
    renderInApp();
    const tier = await screen.findByLabelText('Plan tier for Codex');
    const { promise, resolve } = Promise.withResolvers();
    api.updateSubscriptions.mockReturnValueOnce(promise);
    fireEvent.change(tier, { target: { value: 'Pro' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save the Codex plan' }));
    fireEvent.change(tier, { target: { value: 'Pro Plus' } });
    const { families } = await api.getSubscriptions.mock.results[0].value;
    await act(async () => resolve({ families: families.map((row) => (row.label === 'Codex' ? { ...row, planTier: 'Pro' } : row)) }));
    expect(tier).toHaveValue('Pro Plus');
    expect(screen.getByRole('button', { name: 'Save the Codex plan' })).toBeEnabled();
  });

  it('explains a price it cannot save and counts it as unsaved', async () => {
    renderInApp();
    const cost = await screen.findByLabelText('Monthly cost for Codex');
    fireEvent.change(cost, { target: { value: '-5' } });
    expect(cost).toHaveAccessibleDescription('Enter a price of 0 or more.');
    fireEvent.click(screen.getByRole('link', { name: 'Status' }));
    expect(await screen.findByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
  });
});
