import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLocation } from '../lib/router/index.js';
import { clearSettled, retypeSettled, typeSettled } from '../test/settledInput';
import { findEnabledByRole } from '../test/enabledBarrier.js';
import { formatDateTime } from '../lib/formatters';

const api = {
  getStackerNewsAccounts: vi.fn(),
  getStackerNewsTerritories: vi.fn(),
  getStackerNewsItems: vi.fn(),
  getStackerNewsActions: vi.fn(),
  updateStackerNewsAccount: vi.fn(),
  createStackerNewsAccount: vi.fn(),
  createStackerNewsTerritory: vi.fn(),
  updateStackerNewsTerritory: vi.fn(),
  deleteStackerNewsTerritory: vi.fn(),
  verifyStackerNewsAccount: vi.fn(),
  getStackerNewsBrowserIdentity: vi.fn(),
  syncStackerNewsAccount: vi.fn(),
  analyzeStackerNewsItem: vi.fn(),
  addStackerNewsAnalysisFeedback: vi.fn(),
  deleteStackerNewsAccount: vi.fn(),
  createStackerNewsAction: vi.fn(),
  reviewStackerNewsAction: vi.fn(),
  executeStackerNewsAction: vi.fn(),
};
vi.mock('../services/apiStackerNews.js', () => ({
  getStackerNewsAccounts: api.getStackerNewsAccounts,
  getStackerNewsTerritories: api.getStackerNewsTerritories,
  getStackerNewsItems: api.getStackerNewsItems,
  getStackerNewsActions: api.getStackerNewsActions,
  updateStackerNewsAccount: api.updateStackerNewsAccount,
  createStackerNewsAccount: api.createStackerNewsAccount,
  createStackerNewsTerritory: api.createStackerNewsTerritory,
  updateStackerNewsTerritory: api.updateStackerNewsTerritory,
  deleteStackerNewsTerritory: api.deleteStackerNewsTerritory,
  verifyStackerNewsAccount: api.verifyStackerNewsAccount,
  getStackerNewsBrowserIdentity: api.getStackerNewsBrowserIdentity,
  syncStackerNewsAccount: api.syncStackerNewsAccount,
  analyzeStackerNewsItem: api.analyzeStackerNewsItem,
  addStackerNewsAnalysisFeedback: api.addStackerNewsAnalysisFeedback,
  deleteStackerNewsAccount: api.deleteStackerNewsAccount,
  createStackerNewsAction: api.createStackerNewsAction,
  reviewStackerNewsAction: api.reviewStackerNewsAction,
  executeStackerNewsAction: api.executeStackerNewsAction,
}));
// Mutable so a test can pose a still-loading capability fetch or a backend with
// no VLM installed. `futuremodel:9b` is deliberately unrecognizable to the
// `isVisionModel` id regex — only the server map can vouch for it.
const local = vi.hoisted(() => ({
  models: { ollama: ['example-text', 'example-embed', 'example-vision', 'futuremodel:9b'], loading: false },
  vision: { idsByProvider: { ollama: new Set(['futuremodel:9b']) }, loaded: true },
}));
vi.mock('../hooks/useLocalModels', () => ({ default: () => local.models }));
vi.mock('../hooks/useVisionModelIds', () => ({ default: () => local.vision }));
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn() }));
vi.mock('../services/socket', () => ({ default: socket }));
const { default: StackerNews } = await import('./StackerNews.jsx');

const optionsOf = (select) => within(select).getAllByRole('option').map((option) => option.textContent);
const modelSelects = () => ({
  text: screen.getByLabelText('Ollama text model', { selector: '#new-account-text-model' }),
  vision: screen.getByLabelText('Ollama vision model', { selector: '#new-account-vision-model' }),
});

const accounts = [
  { id: 'a1', label: 'Art steward', username: 'art_steward', enabled: true, monitoringEnabled: true, monitoringIntervalMinutes: 15, analysisEnabled: true, textModel: 'example-text', visionModel: '', rules: { guidance: 'Curate visual work' }, apiKeyConfigured: true, readTransport: 'api' },
  { id: 'a2', label: 'Personal', username: 'personal_stacker', enabled: true, monitoringEnabled: false, monitoringIntervalMinutes: 60, analysisEnabled: false, textModel: '', visionModel: '', rules: { guidance: 'Personal rules' }, apiKeyConfigured: false, readTransport: 'browser' },
];

// Surfaces the URL so tests can assert the deep-linkable bits — the selected
// account/tab path and the drawer's `snAccount` / `snAccountTab` search params.
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderPage(path) {
  return render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/stacker-news" element={<StackerNews />} /><Route path="/stacker-news/:accountId/:tab" element={<StackerNews />} /></Routes><LocationProbe /></MemoryRouter>);
}

const currentUrl = () => screen.getByTestId('location').textContent;
const accountSwitcher = () => screen.getByLabelText('Stacker News account in scope');
const drawerTab = (name) => screen.getByRole('tab', { name });
const intervalField = (prefix = 'edit') => screen.getByLabelText('Monitoring interval (minutes)', { selector: `#${prefix}-account-interval` });

// A drawer field mounts BEFORE the account fetch settles (the panel remounts per
// tab via `key={currentTab}`), so the stored value can land *after* a clear or a
// type and silently restore what the test just removed — `clearSettled` then
// waits out its timeout on a field that reads 15 again. Find the field and pin
// its seeded value before editing, so the edit starts from a settled input.
// Without this the interval tests flake on a loaded CI runner (the failure reads
// `expect(element).toHaveValue(null)` / `Received: 15`).
const findSeededField = async (label, selector, seeded) => {
  const field = await screen.findByLabelText(label, { selector });
  await waitFor(() => expect(field).toHaveValue(seeded));
  return field;
};

const findSeededInterval = (seeded = 15) =>
  findSeededField('Monitoring interval (minutes)', '#edit-account-interval', seeded);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe('StackerNews', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    local.models = { ollama: ['example-text', 'example-embed', 'example-vision', 'futuremodel:9b'], loading: false };
    local.vision = { idsByProvider: { ollama: new Set(['futuremodel:9b']) }, loaded: true };
    api.getStackerNewsAccounts.mockResolvedValue({ accounts });
    api.getStackerNewsTerritories.mockResolvedValue({ territories: [] });
    api.getStackerNewsItems.mockResolvedValue({ items: [] });
    api.getStackerNewsActions.mockResolvedValue({ actions: [] });
  });

  it('refreshes the account list and scopes socket-driven resource reads to the selected account', async () => {
    const { unmount } = renderPage('/stacker-news/a1/review');
    expect(await screen.findByText(/No stored content/)).toBeInTheDocument();
    const event = 'stacker-news:changed';
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === event);
    const resources = [api.getStackerNewsTerritories, api.getStackerNewsItems, api.getStackerNewsActions];

    await act(async () => onChanged({ accountId: 'a2' }));
    expect(api.getStackerNewsAccounts).toHaveBeenCalledTimes(2);
    for (const read of resources) expect(read).toHaveBeenCalledTimes(1);

    api.getStackerNewsItems.mockResolvedValueOnce({
      items: [{ id: 'i1', kind: 'post', title: 'New from scheduled sync' }],
    });
    await act(async () => onChanged({ accountId: 'a1' }));
    expect(screen.getByText('New from scheduled sync')).toBeInTheDocument();
    expect(api.getStackerNewsAccounts).toHaveBeenCalledTimes(3);
    for (const read of resources) {
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith('a1', { silent: true });
    }

    await act(async () => onChanged());
    expect(screen.getByText(/No stored content/)).toBeInTheDocument();
    expect(api.getStackerNewsAccounts).toHaveBeenCalledTimes(4);
    for (const read of resources) expect(read).toHaveBeenCalledTimes(3);

    unmount();
    expect(socket.off).toHaveBeenCalledWith(event, onChanged);
  });

  it.each([
    [{ skipped: true, reason: 'monitoring_disabled' }, 'Sync skipped because monitoring is disabled.'],
    [{ skipped: false, transport: 'api', ingested: 1, analyzed: 0, newestItemLimit: 30 }, /Sync complete via the API key: 1 newest item\(s\) checked, 0 analyzed/],
  ])('reports the manual sync result across a scheduled refresh (%j)', async (result, notice) => {
    const user = userEvent.setup();
    const manual = deferred();
    api.syncStackerNewsAccount.mockReturnValueOnce(manual.promise);
    renderPage('/stacker-news/a1/review');
    expect(await screen.findByText(/No stored content/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sync newest' }));
    expect(api.syncStackerNewsAccount).toHaveBeenCalledWith('a1', { silent: true });

    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'stacker-news:changed');
    await act(async () => onChanged({ accountId: 'a1' }));
    await act(async () => manual.resolve(result));

    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(screen.queryByText(/undefined (newest|analyzed)/)).not.toBeInTheDocument();
  });

  it('retries an account read without claiming the deep-linked account is missing', async () => {
    const user = userEvent.setup();
    api.getStackerNewsAccounts.mockRejectedValueOnce(new Error('Account read failed'));
    renderPage('/stacker-news/a1/accounts');
    expect(await screen.findByText(/Could not load accounts/)).toBeInTheDocument();
    expect(screen.queryByText(/account was not found/i)).not.toBeInTheDocument();
    expect(screen.queryByText('No accounts configured.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry accounts' }));
    expect(await screen.findByRole('heading', { name: 'Settings and safety for @art_steward' })).toBeInTheDocument();
  });

  it('keeps independent read failures visible across an unrelated action and retries only the failed list', async () => {
    const user = userEvent.setup();
    api.getStackerNewsItems.mockRejectedValueOnce(new Error('Content read failed'));
    api.getStackerNewsActions.mockRejectedValueOnce(new Error('Action read failed'));
    api.getStackerNewsBrowserIdentity.mockResolvedValue({ username: 'art_steward', matchesConfigured: true });
    renderPage('/stacker-news/a1/review');
    expect(await screen.findByText(/Could not load stored content/)).toBeInTheDocument();
    expect(screen.getByText(/Could not load actions/)).toBeInTheDocument();
    expect(screen.queryByText(/No stored content/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No actions are waiting/)).not.toBeInTheDocument();
    expect(screen.getAllByText('—')).toHaveLength(3);
    await user.click(screen.getByRole('tab', { name: 'Automation & accounts' }));
    await user.click(screen.getByRole('button', { name: 'Check browser identity' }));
    expect(await screen.findByText(/Pinned browser identity/)).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Triage queue' }));
    expect(screen.getByText(/Could not load stored content/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry stored content' }));
    expect(await screen.findByText(/No stored content/)).toBeInTheDocument();
    expect(screen.getByText(/Could not load actions/)).toBeInTheDocument();
    expect(api.getStackerNewsActions).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Retry actions' }));
    expect(await screen.findByText(/No actions are waiting/)).toBeInTheDocument();
    expect(api.syncStackerNewsAccount).not.toHaveBeenCalled();
  });

  it('gates failed community and item pickers until their local retries succeed', async () => {
    const user = userEvent.setup();
    api.getStackerNewsTerritories.mockRejectedValueOnce(new Error('Community read failed'));
    api.getStackerNewsItems.mockRejectedValueOnce(new Error('Item read failed'));
    renderPage('/stacker-news/a1/territory');
    expect(await screen.findByText(/Could not load communities/)).toBeInTheDocument();
    expect(screen.queryByText(/Add communities @art_steward/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add community' })).toBeDisabled();
    await user.click(screen.getByRole('tab', { name: 'Compose' }));
    expect(screen.getByLabelText('Source item')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send to approval queue' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Retry stored content' }));
    await waitFor(() => expect(screen.getByLabelText('Source item')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Action', { selector: '#action-kind' }), 'draft_post');
    expect(screen.getByLabelText('Territory')).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Retry communities' }));
    await waitFor(() => expect(screen.getByLabelText('Territory')).toBeEnabled());
  });

  describe('Compose action targets', () => {
    const accountId = '10000000-0000-4000-8000-000000000001';
    const territoryId = '10000000-0000-4000-8000-000000000002';
    const itemId = '10000000-0000-4000-8000-000000000003';
    const kindField = () => screen.getByLabelText('Action', { selector: '#action-kind' });
    const submitButton = () => screen.getByRole('button', { name: 'Send to approval queue' });

    beforeEach(() => {
      api.getStackerNewsAccounts.mockResolvedValue({ accounts: [{ ...accounts[0], id: accountId }] });
      api.getStackerNewsTerritories.mockResolvedValue({ territories: [{ id: territoryId, label: 'Art' }] });
      api.getStackerNewsItems.mockResolvedValue({
        items: [{ id: itemId, accountId, territoryId, kind: 'post', title: 'Source post' }],
      });
      api.createStackerNewsAction.mockImplementation(async (data) => ({
        ...data, id: 'queued-action', state: 'pending_review',
      }));
    });

    it.each([
      ['draft_post', false],
      ['publish_post', false],
      ['draft_post', true],
      ['publish_post', true],
    ])('queues %s with only a territory (Prepare reply used: %s)', async (kind, fromReply) => {
      const user = userEvent.setup();
      renderPage(`/stacker-news/${accountId}/${fromReply ? 'review' : 'drafts'}`);
      if (fromReply) {
        await user.click(await screen.findByRole('button', { name: 'Prepare reply' }));
        expect(screen.getByLabelText('Source item')).toHaveValue(itemId);
      }
      await screen.findByRole('option', { name: 'Source post' });
      await user.selectOptions(kindField(), kind);
      await screen.findByRole('option', { name: 'Art' });
      await user.selectOptions(screen.getByLabelText('Territory'), territoryId);
      await user.type(screen.getByLabelText('Title'), 'New post');
      await user.type(screen.getByLabelText('Draft text'), 'Post body');
      await user.click(submitButton());
      expect(api.createStackerNewsAction).toHaveBeenCalledExactlyOnceWith({
        accountId, kind, territoryId, payload: { title: 'New post', body: 'Post body' },
      }, { silent: true });
      await waitFor(() => expect(currentUrl()).toBe(`/stacker-news/${accountId}/review`));
    });

    it.each(['draft_comment', 'publish_comment'])('queues %s after switching from territory settings', async (kind) => {
      const user = userEvent.setup();
      renderPage(`/stacker-news/${accountId}/drafts`);
      await user.selectOptions(await screen.findByLabelText('Action', { selector: '#action-kind' }), 'open_browser');
      await user.selectOptions(screen.getByLabelText('Handoff'), 'territory_settings');
      await screen.findByRole('option', { name: 'Art' });
      await user.selectOptions(screen.getByLabelText('Territory'), territoryId);
      await user.selectOptions(kindField(), kind);
      await screen.findByRole('option', { name: 'Source post' });
      await user.selectOptions(screen.getByLabelText('Source item'), itemId);
      await user.type(screen.getByLabelText('Draft text'), 'Comment body');
      await user.click(submitButton());
      expect(api.createStackerNewsAction).toHaveBeenCalledExactlyOnceWith({
        accountId, kind, itemId, payload: { body: 'Comment body' },
      }, { silent: true });
      await waitFor(() => expect(currentUrl()).toBe(`/stacker-news/${accountId}/review`));
    });
  });

  it('drops a retry response after the selected account changes', async () => {
    const user = userEvent.setup();
    const retry = deferred();
    api.getStackerNewsTerritories.mockRejectedValueOnce(new Error('Community read failed')).mockReturnValueOnce(retry.promise);
    renderPage('/stacker-news/a1/territory');
    await user.click(await screen.findByRole('button', { name: 'Retry communities' }));
    await user.selectOptions(accountSwitcher(), 'a2');
    expect(await screen.findByText(/Add communities @personal_stacker/)).toBeInTheDocument();
    await act(async () => retry.resolve({ territories: [{ id: 'old', label: 'Superseded community', rules: {} }] }));
    expect(screen.queryByText('Superseded community')).not.toBeInTheDocument();
    expect(screen.getByText(/Add communities @personal_stacker/)).toBeInTheDocument();
  });

  it('deep-links to one account and shows its independent schedule and rules', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/accounts');
    expect(await screen.findByText('@art_steward · every 15m · newest 30/community')).toBeInTheDocument();
    expect(screen.getByText('@personal_stacker · monitoring off')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit account settings' }));
    await user.click(drawerTab('Monitoring & models'));
    // The drawer remounts its panel per tab (`key={currentTab}`), so the field
    // is briefly present with no value before the account's stored one lands.
    // Assert on the settled value, as the retired-vision-model case below does.
    await waitFor(() => expect(intervalField()).toHaveValue(15));
    await user.click(drawerTab('Stewardship'));
    expect(screen.getByDisplayValue('Curate visual work')).toBeInTheDocument();
  });

  it('opens account setup on the bare route so a first-time install is usable', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news');
    await user.click(await screen.findByRole('button', { name: 'Add account' }));
    expect(await screen.findByRole('dialog', { name: 'Add account' })).toBeInTheDocument();
    expect(currentUrl()).toContain('snAccount=new');
  });

  it('saves only the selected account configuration', async () => {
    const user = userEvent.setup();
    api.updateStackerNewsAccount.mockResolvedValue({ ...accounts[0], monitoringIntervalMinutes: 20 });
    renderPage('/stacker-news/a1/accounts?snAccount=edit&snAccountTab=monitoring');
    const interval = await findSeededInterval();
    await retypeSettled(user, interval, '20');
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    await waitFor(() => expect(api.updateStackerNewsAccount).toHaveBeenCalledWith('a1', expect.objectContaining({ monitoringIntervalMinutes: 20 }), { silent: true }));
    // A successful save closes the drawer and clears its search params.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(currentUrl()).not.toContain('snAccount');
  });

  it('switches the account in scope from a non-account tab without leaving it', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/territory');
    expect(await screen.findByRole('heading', { name: 'Communities for @art_steward' })).toBeInTheDocument();
    await user.selectOptions(accountSwitcher(), 'a2');
    expect(await screen.findByRole('heading', { name: 'Communities for @personal_stacker' })).toBeInTheDocument();
    expect(currentUrl()).toBe('/stacker-news/a2/territory');
    expect(screen.getByRole('tab', { name: 'Communities' })).toHaveAttribute('aria-selected', 'true');
  });

  it('names the account in scope on every scoped section', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/review');
    expect(await screen.findByRole('heading', { name: 'Approval queue for @art_steward' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Monitored content for @art_steward' })).toBeInTheDocument();
    expect(screen.getByText(/No actions are waiting for @art_steward/)).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Communities' }));
    expect(await screen.findByRole('heading', { name: 'Add community to @art_steward' })).toBeInTheDocument();
    expect(screen.getByText(/Add communities @art_steward monitors or owns/)).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(await screen.findByRole('heading', { name: 'Action ledger for @art_steward' })).toBeInTheDocument();
  });

  it('turns each newest item into explicit reply, zap, moderation, and image-analysis tasks', async () => {
    const user = userEvent.setup();
    const item = {
      id: 'item-new', remoteId: '42', accountId: 'a1', territoryId: 't1', kind: 'post', authorName: 'artist', title: 'Fresh artwork',
      body: 'A new visual post', imageUrls: ['https://cdn.example.com/artwork.png'], remoteCreatedAt: '2026-08-06T10:00:00.000Z',
    };
    api.getStackerNewsItems.mockResolvedValue({ items: [item] });
    api.createStackerNewsAction.mockResolvedValue({ id: 'zap-action', accountId: 'a1', itemId: 'item-new', territoryId: 't1', kind: 'open_browser', state: 'pending_review', destination: 'item', payload: { intent: 'zap' }, reviewedTarget: { username: 'art_steward' }, policyVersion: 'v1' });
    renderPage('/stacker-news/a1/review');
    expect(await screen.findByRole('heading', { name: 'Fresh artwork' })).toBeInTheDocument();
    expect(screen.getByText(/1 image/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Analyze image with Ollama' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open item' })).toHaveAttribute('href', 'https://stacker.news/items/42');
    await user.click(screen.getByRole('button', { name: 'Queue zap' }));
    await waitFor(() => expect(api.createStackerNewsAction).toHaveBeenCalledWith({
      accountId: 'a1', itemId: 'item-new', territoryId: 't1', kind: 'open_browser', destination: 'item', payload: { intent: 'zap' },
    }, { silent: true }));
    expect(await screen.findByText(/Zap handoff queued for human review/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Prepare reply' }));
    expect(currentUrl()).toBe('/stacker-news/a1/drafts');
  });

  it('replaces an existing action when Compose returns the same ID', async () => {
    const user = userEvent.setup();
    const item = { id: 'i1', accountId: 'a1', kind: 'post', title: 'Example item' };
    const action = { id: 'action', accountId: 'a1', itemId: item.id, kind: 'draft_comment', state: 'pending_review', payload: { body: 'Example reply' } };
    api.getStackerNewsItems.mockResolvedValue({ items: [item] });
    api.getStackerNewsActions.mockResolvedValue({ actions: [action] });
    api.createStackerNewsAction.mockResolvedValueOnce({ ...action, policyVersion: 'review-v2' });

    renderPage('/stacker-news/a1/drafts');
    const source = await screen.findByLabelText('Source item');
    await screen.findByRole('option', { name: 'Example item' });
    await user.selectOptions(source, item.id);
    await user.type(screen.getByLabelText('Draft text'), action.payload.body);
    await user.click(screen.getByRole('button', { name: 'Send to approval queue' }));

    expect(await screen.findByText(/review-v2/)).toBeInTheDocument();
    expect(screen.getAllByText('Example reply')).toHaveLength(1);
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(screen.getAllByText('draft comment · pending_review')).toHaveLength(1);
  });

  it('keeps one handoff when a socket refresh includes it before submission returns', async () => {
    const user = userEvent.setup();
    const pending = deferred();
    const item = { id: 'i1', accountId: 'a1', kind: 'post', title: 'Example item' };
    const action = { id: 'action', accountId: 'a1', itemId: item.id, kind: 'open_browser', state: 'pending_review', destination: 'item', payload: { intent: 'zap' } };
    api.getStackerNewsItems.mockResolvedValue({ items: [item] });
    api.createStackerNewsAction.mockReturnValueOnce(pending.promise);

    renderPage('/stacker-news/a1/review');
    await user.click(await findEnabledByRole('button', { name: 'Queue zap' }));
    expect(api.createStackerNewsAction).toHaveBeenCalledTimes(1);

    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'stacker-news:changed');
    api.getStackerNewsActions.mockResolvedValueOnce({ actions: [action] });
    await act(async () => onChanged({ accountId: 'a1' }));
    expect(screen.getByText('zap handoff')).toBeInTheDocument();

    await act(async () => pending.resolve(action));
    expect(screen.getByText(/Zap handoff queued for human review/)).toBeInTheDocument();
    expect(screen.getAllByText('zap handoff')).toHaveLength(1);
  });

  it('keeps entered account values across drawer tab switches and deep-links the open tab', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/accounts?snAccount=edit&snAccountTab=stewardship');
    // Seeded empty for this account, but a late-landing seed would clobber the
    // typed value the same way — pin it before typing.
    const tone = await findSeededField('Tone', '#edit-account-tone', '');
    await typeSettled(user, tone, 'measured');
    await user.click(drawerTab('Budgets'));
    expect(currentUrl()).toContain('snAccountTab=budgets');
    expect(screen.getByLabelText('Max/hour', { selector: '#edit-account-hour-budget' })).toBeInTheDocument();
    await user.click(drawerTab('Stewardship'));
    expect(screen.getByLabelText('Tone', { selector: '#edit-account-tone' })).toHaveValue('measured');
  });

  it('reports an invalid field from an unmounted drawer tab and switches to it', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/accounts?snAccount=edit&snAccountTab=monitoring');
    const interval = await findSeededInterval();
    await clearSettled(user, interval);
    await user.click(drawerTab('Budgets'));
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    expect(await screen.findByText(/Monitoring interval \(minutes\) must be a whole number from 5 to 1440/)).toBeInTheDocument();
    expect(intervalField()).toBeInTheDocument();
    expect(api.updateStackerNewsAccount).not.toHaveBeenCalled();
  });

  it('renders a recovery path for a stale account URL', async () => {
    renderPage('/stacker-news/missing/review');
    expect(await screen.findByText(/account was not found/i)).toBeInTheDocument();
  });

  it('discards resource responses for an account that is no longer selected', async () => {
    const user = userEvent.setup();
    const oldTerritories = deferred();
    api.getStackerNewsTerritories.mockImplementation((id) => id === 'a1'
      ? oldTerritories.promise
      : Promise.resolve({ territories: [{ id: 't2', accountId: 'a2', slug: 'current-community', label: 'Current community', rules: {} }] }));
    renderPage('/stacker-news/a1/accounts');
    await screen.findByRole('button', { name: /Personal/ });
    await user.click(screen.getByRole('button', { name: /Personal/ }));
    await user.click(screen.getByRole('tab', { name: 'Communities' }));
    expect(await screen.findByText('Current community')).toBeInTheDocument();
    await act(async () => oldTerritories.resolve({ territories: [{ id: 't1', accountId: 'a1', slug: 'old-community', label: 'Old community', rules: {} }] }));
    expect(screen.queryByText('Old community')).not.toBeInTheDocument();
    expect(screen.getByText('Current community')).toBeInTheDocument();
  });

  it('keeps the selected account loaded when another account finishes its sync', async () => {
    const user = userEvent.setup();
    const sync = deferred();
    api.syncStackerNewsAccount.mockReturnValue(sync.promise);
    api.getStackerNewsTerritories.mockImplementation((id) => Promise.resolve({
      territories: [{ id: `t-${id}`, accountId: id, slug: `community-${id}`, label: `Community ${id}`, rules: {} }],
    }));
    renderPage('/stacker-news/a1/accounts');
    await user.click(await findEnabledByRole('button', { name: 'Sync now' }));
    await user.selectOptions(accountSwitcher(), 'a2');
    await user.click(screen.getByRole('tab', { name: 'Communities' }));
    expect(await screen.findByText('Community a2')).toBeInTheDocument();
    await act(async () => sync.resolve({ transport: 'api', ingested: 1, analyzed: 0, newestItemLimit: 30 }));
    expect(screen.getByText('Community a2')).toBeInTheDocument();
    expect(screen.queryByText('Loading communities…')).not.toBeInTheDocument();
  });

  it('keeps the loaded lists visible while a sync completes', async () => {
    const user = userEvent.setup();
    api.getStackerNewsItems.mockResolvedValue({ items: [{ id: 'i1', kind: 'post', title: 'Already loaded item' }] });
    api.syncStackerNewsAccount.mockResolvedValue({ transport: 'api', ingested: 1, analyzed: 0, newestItemLimit: 30 });
    renderPage('/stacker-news/a1/review');
    expect(await screen.findByText('Already loaded item')).toBeInTheDocument();
    const accountReads = api.getStackerNewsAccounts.mock.calls.length;
    const itemReads = api.getStackerNewsItems.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Sync newest' }));
    expect(await screen.findByText(/Sync complete via the API key/)).toBeInTheDocument();
    expect(screen.getByText('Already loaded item')).toBeInTheDocument();
    expect(screen.queryByText(/Loading/)).not.toBeInTheDocument();
    // The change event, not the sync handler, owns the re-read.
    expect(api.getStackerNewsAccounts).toHaveBeenCalledTimes(accountReads);
    expect(api.getStackerNewsItems).toHaveBeenCalledTimes(itemReads);
  });

  it('removes an account after an inline confirm and returns to the index', async () => {
    const user = userEvent.setup();
    api.deleteStackerNewsAccount.mockResolvedValue(undefined);
    renderPage('/stacker-news/a1/accounts');
    await user.click(await screen.findByRole('button', { name: 'Remove account' }));
    expect(api.deleteStackerNewsAccount).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('group')).getByRole('button', { name: 'Remove account' }));
    expect(api.deleteStackerNewsAccount).toHaveBeenCalledWith('a1', { silent: true });
    await waitFor(() => expect(currentUrl()).toBe('/stacker-news'));
    expect(await screen.findByText('Account removed.')).toBeInTheDocument();
    expect(within(accountSwitcher()).queryByText(/Art steward/)).not.toBeInTheDocument();
  });

  it('keeps the account when the inline remove confirm is cancelled', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/accounts');
    await user.click(await screen.findByRole('button', { name: 'Remove account' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.deleteStackerNewsAccount).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Remove account' })).toBeInTheDocument();
  });

  it('shows saved feedback from a scheduled analysis and records new feedback against it', async () => {
    const user = userEvent.setup();
    const analysis = { id: 'an1', stage: 'policy', result: { decision: 'review', reasons: [] }, moderatorFeedback: 'Earlier note' };
    api.getStackerNewsItems.mockResolvedValue({ items: [{ id: 'i1', kind: 'post', title: 'Scheduled item', latestAnalysis: analysis }] });
    api.addStackerNewsAnalysisFeedback.mockResolvedValue({ id: 'an1', moderatorFeedback: 'Updated note' });
    renderPage('/stacker-news/a1/review');
    expect(await screen.findByText(/Saved feedback: Earlier note/)).toBeInTheDocument();
    await typeSettled(user, screen.getByLabelText('Feedback for Scheduled item'), 'Updated note');
    await user.click(screen.getByRole('button', { name: 'Save feedback' }));
    expect(api.addStackerNewsAnalysisFeedback).toHaveBeenCalledWith('an1', 'Updated note', { silent: true });
    expect(await screen.findByText(/Saved feedback: Updated note/)).toBeInTheDocument();
  });

  it('reads feedback from the list so a change saved elsewhere replaces this tab\'s own earlier save', async () => {
    const user = userEvent.setup();
    const listed = (moderatorFeedback) => ({ items: [{ id: 'i1', kind: 'post', title: 'Scheduled item', latestAnalysis: { id: 'an1', stage: 'policy', result: { decision: 'review', reasons: [] }, moderatorFeedback } }] });
    api.getStackerNewsItems.mockResolvedValue(listed('Earlier note'));
    api.addStackerNewsAnalysisFeedback.mockResolvedValue({ id: 'an1', moderatorFeedback: 'Mine' });
    renderPage('/stacker-news/a1/review');
    await typeSettled(user, await screen.findByLabelText('Feedback for Scheduled item'), 'Mine');
    await user.click(screen.getByRole('button', { name: 'Save feedback' }));
    expect(await screen.findByText(/Saved feedback: Mine/)).toBeInTheDocument();
    api.getStackerNewsItems.mockResolvedValue(listed('Edited in another tab'));
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'stacker-news:changed');
    await act(async () => onChanged({ accountId: 'a1' }));
    expect(await screen.findByText(/Saved feedback: Edited in another tab/)).toBeInTheDocument();
  });

  it('hides executable actions immediately when account selection changes', async () => {
    const user = userEvent.setup();
    const nextActions = deferred();
    api.getStackerNewsActions.mockImplementation((id) => id === 'a1'
      ? Promise.resolve({ actions: [{ id: 'old-action', kind: 'publish_comment', state: 'approved', approvedAt: new Date().toISOString(), payload: { body: 'Old account action' }, reviewedTarget: { username: 'art_steward' }, policyVersion: 'v1' }] })
      : nextActions.promise);
    renderPage('/stacker-news/a1/review');
    expect(await screen.findByRole('button', { name: 'Open verified handoff' })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Automation & accounts' }));
    await user.click(await screen.findByRole('button', { name: /Personal/ }));
    expect(screen.queryByRole('button', { name: 'Open verified handoff' })).not.toBeInTheDocument();
    await act(async () => nextActions.resolve({ actions: [] }));
  });

  const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();

  it('offers re-submit instead of the handoff for an expired approval, then asks for a new approval', async () => {
    const user = userEvent.setup();
    const action = (id, approvedAt) => ({ id, accountId: 'a1', kind: 'publish_comment', state: 'approved', approvedAt, payload: { body: `${id} body` } });
    api.getStackerNewsActions.mockResolvedValue({ actions: [action('stale', hoursAgo(25)), action('fresh', hoursAgo(1))] });
    api.reviewStackerNewsAction.mockResolvedValue({ ...action('stale', null), state: 'pending_review' });
    renderPage('/stacker-news/a1/review');
    await screen.findByText('stale body');

    expect(screen.getAllByRole('button', { name: 'Open verified handoff' })).toHaveLength(1);
    expect(screen.getByText('Approval expired')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Re-submit for review' }));

    expect(api.reviewStackerNewsAction).toHaveBeenCalledExactlyOnceWith('stale', { state: 'pending_review' }, { silent: true });
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.queryByText('Approval expired')).not.toBeInTheDocument();
    expect(api.executeStackerNewsAction).not.toHaveBeenCalled();
  });

  it('keeps the queue buttons available past an expired or interrupted action, not a running one', async () => {
    const handoff = (id, itemId, intent, fields) => ({ id, accountId: 'a1', itemId, kind: 'open_browser', destination: 'item', payload: { intent }, ...fields });
    api.getStackerNewsItems.mockResolvedValue({ items: [{ id: 'i1', kind: 'post', title: 'Stuck item' }, { id: 'i2', kind: 'post', title: 'Busy item' }] });
    api.getStackerNewsActions.mockResolvedValue({ actions: [
      handoff('expired', 'i1', 'zap', { state: 'approved', approvedAt: hoursAgo(25) }),
      handoff('interrupted', 'i1', 'moderate', { state: 'executing', updatedAt: hoursAgo(2) }),
      handoff('approved', 'i2', 'zap', { state: 'approved', approvedAt: hoursAgo(1) }),
      handoff('running', 'i2', 'moderate', { state: 'executing', updatedAt: hoursAgo(0) }),
    ] });
    renderPage('/stacker-news/a1/review');
    const card = async (name) => within((await screen.findByRole('heading', { name })).closest('article'));

    const stuck = await card('Stuck item');
    await waitFor(() => expect(stuck.getByRole('button', { name: 'Queue zap' })).toBeEnabled());
    expect(stuck.getByRole('button', { name: 'Queue moderation' })).toBeEnabled();
    const busy = await card('Busy item');
    expect(busy.getByRole('button', { name: 'Zap queued' })).toBeDisabled();
    expect(busy.getByRole('button', { name: 'Moderation queued' })).toBeDisabled();
  });

  it('shows a failed scheduled sync and its time without a manual sync', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/review');
    await screen.findByText(/No stored content/);
    expect(screen.getByText('Last sync: never')).toBeInTheDocument();
    expect(screen.queryByText(/Sync failed/)).not.toBeInTheDocument();

    const lastErrorAt = '2026-08-06T10:00:00.000Z';
    api.getStackerNewsAccounts.mockResolvedValue({ accounts: [{ ...accounts[0], lastError: 'Signed out', lastErrorAt }, accounts[1]] });
    const [, onChanged] = socket.on.mock.calls.find(([name]) => name === 'stacker-news:changed');
    await act(async () => onChanged({ accountId: 'a1' }));

    const failure = `Sync failed ${formatDateTime(lastErrorAt)}: Signed out`;
    expect(screen.getByText(failure)).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Automation & accounts' }));
    expect(within(screen.getByRole('button', { name: /Art steward/ })).getByText(failure)).toBeInTheDocument();
    expect(api.syncStackerNewsAccount).not.toHaveBeenCalled();
  });

  it('reports a partly failed manual sync as a failure', async () => {
    const user = userEvent.setup();
    api.syncStackerNewsAccount.mockResolvedValue({ transport: 'browser', ingested: 2, analyzed: 0, error: '1 of 3 communities failed: ~music (Timed out)' });
    renderPage('/stacker-news/a1/review');
    await screen.findByText(/No stored content/);
    await user.click(screen.getByRole('button', { name: 'Sync newest' }));
    expect(await screen.findByText(/Sync finished with failures \(2 item\(s\) checked, 0 analyzed\)\. 1 of 3 communities failed: ~music/)).toBeInTheDocument();
    expect(screen.queryByText(/Sync complete/)).not.toBeInTheDocument();
  });

  it('gates server-side account actions on saved settings and the in-flight save', async () => {
    const user = userEvent.setup();
    const save = deferred();
    api.updateStackerNewsAccount.mockReturnValue(save.promise);
    renderPage('/stacker-news/a1/accounts?snAccount=edit&snAccountTab=monitoring');
    const interval = await findSeededInterval();
    await retypeSettled(user, interval, '20');
    expect(screen.getByText(/Unsaved changes to @art_steward/)).toBeInTheDocument();
    const action = name => screen.getByText(name).closest('button');
    const sync = action('Sync now');
    expect(sync.closest('[inert]')).toHaveAttribute('aria-hidden', 'true');
    expect(action('Check API identity')).toBeDisabled();
    expect(action('Check browser identity')).toBeDisabled();
    expect(sync).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    expect(sync).toBeDisabled();
    await act(async () => save.resolve({ ...accounts[0], monitoringIntervalMinutes: 20 }));
    await findEnabledByRole('button', { name: 'Sync now' });
  });

  it('discards an unsaved account draft left behind by closing the drawer', async () => {
    const user = userEvent.setup();
    renderPage('/stacker-news/a1/accounts?snAccount=edit&snAccountTab=monitoring');
    const interval = await findSeededInterval();
    await retypeSettled(user, interval, '20');
    // Closing keeps the draft (a 19-field edit should survive a detour), so the
    // dependent actions stay disabled until the draft is saved or discarded.
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByText(/Unsaved changes to @art_steward/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Edit account settings' }));
    await user.click(drawerTab('Monitoring & models'));
    await waitFor(() => expect(intervalField()).toHaveValue(15));
  });

  // Stacker News grants API keys on request only, so a keyless account is the
  // normal case: the browser-backed actions stay usable and only the API check
  // is disabled — with a reason, not a bare failure.
  it('disables only the API identity check when no key is stored, and explains why', async () => {
    renderPage('/stacker-news/a2/accounts');
    const apiCheck = await screen.findByRole('button', { name: 'Check API identity' });
    expect(apiCheck).toBeDisabled();
    expect(apiCheck).toHaveAttribute('title', expect.stringContaining('pinned browser'));
    expect(screen.getByRole('button', { name: 'Check browser identity' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeEnabled();
    expect(screen.getByText(/reads via pinned browser/)).toBeInTheDocument();
  });

  it('forces the API transport from the API identity check', async () => {
    const user = userEvent.setup();
    api.verifyStackerNewsAccount.mockResolvedValue({ configured: true, connected: true, transport: 'api', username: 'art_steward', matchesConfigured: true });
    renderPage('/stacker-news/a1/accounts');
    await user.click(await screen.findByRole('button', { name: 'Check API identity' }));
    await waitFor(() => expect(api.verifyStackerNewsAccount).toHaveBeenCalledWith('a1', 'api', { silent: true }));
  });

  it('saves the chosen read transport with the account', async () => {
    const user = userEvent.setup();
    api.updateStackerNewsAccount.mockResolvedValue({ ...accounts[0], readTransport: 'browser' });
    renderPage('/stacker-news/a1/accounts?snAccount=edit');
    await user.selectOptions(await screen.findByLabelText('Read transport', { selector: '#edit-account-read-transport' }), 'browser');
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    await waitFor(() => expect(api.updateStackerNewsAccount).toHaveBeenCalledWith('a1', expect.objectContaining({ readTransport: 'browser' }), { silent: true }));
  });

  it('can explicitly remove a stored API key', async () => {
    const user = userEvent.setup();
    api.updateStackerNewsAccount.mockResolvedValue({ ...accounts[0], apiKeyConfigured: false });
    renderPage('/stacker-news/a1/accounts?snAccount=edit');
    await user.click(await screen.findByRole('checkbox', { name: 'Remove stored API key when saving' }));
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    await waitFor(() => expect(api.updateStackerNewsAccount).toHaveBeenCalledWith('a1', expect.objectContaining({ apiKey: '' }), { silent: true }));
  });

  it('ignores an old account save completion after navigation', async () => {
    const user = userEvent.setup();
    const save = deferred();
    api.updateStackerNewsAccount.mockReturnValue(save.promise);
    const router = createMemoryRouter([{ path: '/stacker-news/:accountId/:tab', element: <StackerNews /> }], {
      initialEntries: ['/stacker-news/a1/accounts?snAccount=edit&snAccountTab=monitoring'],
    });
    render(<RouterProvider router={router} />);
    const interval = await findSeededInterval();
    await retypeSettled(user, interval, '20');
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    await act(async () => router.navigate('/stacker-news/a2/accounts'));
    expect(await screen.findByRole('heading', { name: 'Settings and safety for @personal_stacker' })).toBeInTheDocument();
    await act(async () => save.resolve({ ...accounts[0], monitoringIntervalMinutes: 20 }));
    expect(screen.getByRole('heading', { name: 'Settings and safety for @personal_stacker' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit account settings' }));
    await user.click(drawerTab('Monitoring & models'));
    await waitFor(() => expect(intervalField()).toHaveValue(60));
  });

  it('offers only vision-capable models for the vision stage and every model for text', async () => {
    renderPage('/stacker-news?snAccount=new&snAccountTab=monitoring');
    await screen.findByRole('dialog', { name: 'Add account' });
    const { text, vision } = modelSelects();
    expect(optionsOf(text)).toEqual(['Disabled', 'example-text', 'example-embed', 'example-vision', 'futuremodel:9b']);
    // Subset of the text list, with the text-only and embedding ids dropped.
    expect(optionsOf(vision)).toEqual(['Disabled', 'example-vision', 'futuremodel:9b']);
    for (const option of optionsOf(vision)) expect(optionsOf(text)).toContain(option);
    expect(optionsOf(vision)).not.toContain('example-text');
    expect(optionsOf(vision)).not.toContain('example-embed');
  });

  it('offers a server-classified vision model the id regex does not recognize', async () => {
    local.vision = { idsByProvider: { ollama: new Set() }, loaded: true };
    renderPage('/stacker-news?snAccount=new&snAccountTab=monitoring');
    await screen.findByRole('dialog', { name: 'Add account' });
    // Without the server map only the regex-recognizable id survives.
    expect(optionsOf(modelSelects().vision)).toEqual(['Disabled', 'example-vision']);
  });

  it('keeps a stored vision model that is no longer offered and saves it unchanged', async () => {
    const user = userEvent.setup();
    const retired = { ...accounts[0], visionModel: 'retired-multimodal:7b' };
    api.getStackerNewsAccounts.mockResolvedValue({ accounts: [retired, accounts[1]] });
    api.updateStackerNewsAccount.mockResolvedValue(retired);
    renderPage('/stacker-news/a1/accounts?snAccount=edit&snAccountTab=monitoring');
    const vision = await screen.findByLabelText('Ollama vision model', { selector: '#edit-account-vision-model' });
    await waitFor(() => expect(vision).toHaveValue('retired-multimodal:7b'));
    expect(optionsOf(vision)).toContain('retired-multimodal:7b (configured)');
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    await waitFor(() => expect(api.updateStackerNewsAccount).toHaveBeenCalledWith('a1', expect.objectContaining({ visionModel: 'retired-multimodal:7b' }), { silent: true }));
  });

  it('does not claim there is no vision model while the capability fetch is in flight', async () => {
    local.models = { ollama: ['example-text'], loading: false };
    local.vision = { idsByProvider: null, loaded: false };
    renderPage('/stacker-news?snAccount=new&snAccountTab=monitoring');
    await screen.findByRole('dialog', { name: 'Add account' });
    expect(screen.getByText(/Checking which installed Ollama models can read an image/)).toBeInTheDocument();
    expect(screen.queryByText(/No vision-capable Ollama model installed/)).not.toBeInTheDocument();
  });

  it('says so explicitly once the capability fetch settles with no vision model installed', async () => {
    local.models = { ollama: ['example-text'], loading: false };
    local.vision = { idsByProvider: { ollama: new Set() }, loaded: true };
    renderPage('/stacker-news?snAccount=new&snAccountTab=monitoring');
    await screen.findByRole('dialog', { name: 'Add account' });
    expect(screen.getByText(/No vision-capable Ollama model installed/)).toBeInTheDocument();
    expect(optionsOf(modelSelects().vision)).toEqual(['Disabled']);
  });

  it('edits and deletes configured communities through inline controls', async () => {
    const user = userEvent.setup();
    const territory = { id: 't1', accountId: 'a1', slug: 'art', label: 'Art', isOwned: false, monitoringEnabled: null, inheritAccountRules: true, rules: {} };
    api.getStackerNewsTerritories.mockResolvedValue({ territories: [territory] });
    api.updateStackerNewsTerritory.mockResolvedValue({ ...territory, isOwned: true });
    api.deleteStackerNewsTerritory.mockResolvedValue(null);
    renderPage('/stacker-news/a1/territory');
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const editForm = screen.getByRole('heading', { name: 'Edit Art' }).closest('form');
    await user.click(within(editForm).getByRole('checkbox', { name: 'This account owns this community' }));
    await user.click(within(editForm).getByRole('button', { name: 'Save community' }));
    await waitFor(() => expect(api.updateStackerNewsTerritory).toHaveBeenCalledWith('t1', expect.objectContaining({ isOwned: true }), { silent: true }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(api.deleteStackerNewsTerritory).toHaveBeenCalledWith('t1', { silent: true }));
    expect(screen.queryByText('Art')).not.toBeInTheDocument();
  });
});
