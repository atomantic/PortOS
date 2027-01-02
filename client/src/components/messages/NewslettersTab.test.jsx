import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { buildIndex } from '../../services/domIndex.js';

vi.mock('../../services/apiMessages.js', () => ({
  getNewsletters: vi.fn(), getNewsletterMessages: vi.fn(), scanNewsletters: vi.fn(),
  requestUnsubscribe: vi.fn(), clearNewsletterMail: vi.fn(), dismissNewsletterRecord: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
const socket = vi.hoisted(() => ({ handlers: new Map() }));
vi.mock('../../services/socket', () => ({ default: {
  on: (event, fn) => socket.handlers.set(event, fn), off: (event) => socket.handlers.delete(event),
} }));

import toast from '../ui/Toast';
import {
  clearNewsletterMail, dismissNewsletterRecord, getNewsletterMessages, getNewsletters, requestUnsubscribe, scanNewsletters,
} from '../../services/apiMessages.js';
import NewslettersTab from './NewslettersTab.jsx';

const gmail = { id: 'acc', name: 'Example mailbox', type: 'gmail', supported: true, unscanned: 0 };
const outlook = { id: 'out', name: 'Example Outlook', type: 'outlook', supported: false, unscanned: 0 };
const row = (fields) => ({
  accountId: 'acc', key: 'list:news.example.com', groupedBy: 'list-id', name: 'Example News', sender: 'news@example.com', messageIds: ['a', 'b'],
  latestAt: '2026-01-02T12:00:00.000Z', sampleSubject: 'Example issue', sourceMessageId: 'b', request: null, stillSending: false, canRequest: true,
  method: { type: 'one-click', destination: 'news.example.com', url: 'https://news.example.com/u' }, ...fields,
});
const show = async (lists, accounts = [gmail]) => {
  getNewsletters.mockResolvedValue({ accounts, lists });
  render(<main><NewslettersTab /></main>, { wrapper: MemoryRouter });
  await screen.findByText(accounts[0].name);
};
const click = (name) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('NewslettersTab', () => {
  it('shows method and destination, and sends nothing until the click', async () => {
    await show([row()], [gmail, outlook]);
    expect(screen.getByText(/sends one web request to/)).toHaveTextContent('news.example.com');
    expect(screen.getByText('Newsletters are not available for this account.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Scan for newsletters' })).toBeNull();
    for (const call of [requestUnsubscribe, clearNewsletterMail, scanNewsletters]) expect(call).not.toHaveBeenCalled();
  });

  it('sends one request for a double click, for the message whose address is shown', async () => {
    await show([row({ request: { id: 'r1', status: 'failed', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'news.example.com' } })]);
    requestUnsubscribe.mockResolvedValue({ status: 'requested' });
    const button = screen.getByRole('button', { name: 'Unsubscribe again' });
    await act(async () => { button.click(); button.click(); });
    expect(requestUnsubscribe).toHaveBeenCalledOnce();
    expect(requestUnsubscribe.mock.calls[0][0]).toEqual({ accountId: 'acc', listKey: 'list:news.example.com', messageId: 'b', previousRequestId: 'r1' });
    expect(toast.success).toHaveBeenCalledWith('Asked Example News to stop');
  });

  it('shows the full email before the click', async () => {
    await show([row({ method: { type: 'email', destination: 'leave@example.com', to: 'leave@example.com', subject: 'stop', body: 'Example body' } })]);
    expect(screen.getByText(/sends an email as you to/)).toHaveTextContent('leave@example.com with the subject “stop”');
    expect(screen.getByText('Example body')).toBeInTheDocument();
  });

  it('opens any other address in the browser without handing over the page', async () => {
    await show([row({ method: { type: 'link', destination: 'news.example.com', url: 'https://news.example.com/u' } })]);
    const link = screen.getByRole('link', { name: 'Open unsubscribe page' });
    expect(link).toHaveAttribute('href', 'https://news.example.com/u');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('button', { name: /Unsubscribe/ })).toBeNull();
  });

  it('shows an unconfirmed email as Unknown with the way to settle it, and no second send', async () => {
    await show([row({ canRequest: false, stillSending: true,
      request: { id: 'r1', status: 'unknown', draftId: 'd1', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'leave@example.com' } })]);
    expect(screen.getByText('Unknown')).toBeInTheDocument();
    expect(screen.getByText('Still sending')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Drafts' })).toHaveAttribute('href', '/messages/drafts');
    expect(screen.queryByRole('button', { name: /Unsubscribe/ })).toBeNull();
  });

  it('clears only the messages counted when the question opened, and reports what stayed', async () => {
    await show([row()]);
    await click('Move all to Trash');
    expect(clearNewsletterMail).not.toHaveBeenCalled();
    expect(screen.getByText('Move 2 messages from Example News to Trash?')).toBeInTheDocument();
    getNewsletters.mockResolvedValue({ accounts: [gmail], lists: [row({ messageIds: ['new', 'a', 'b'] })] });
    await act(async () => { socket.handlers.get('messages:changed')({}); });
    expect(screen.getByText(/3 messages, latest/)).toBeInTheDocument();
    expect(screen.getByText('Move 2 messages from Example News to Trash?')).toBeInTheDocument();
    clearNewsletterMail.mockResolvedValue({ action: 'trash', movedIds: ['a'], failed: 1, skipped: 0 });
    await click('Move to Trash');
    expect(clearNewsletterMail.mock.calls[0][0]).toEqual({ accountId: 'acc', listKey: 'list:news.example.com', action: 'trash', messageIds: ['a', 'b'] });
    expect(toast.error).toHaveBeenCalledWith('1 message moved to Trash. 1 message failed and stayed in the list.');
    expect(screen.getByText(/2 messages, latest/)).toBeInTheDocument();
  });

  it('scans on request and keeps unscanned mail apart from "no newsletters"', async () => {
    await show([], [{ ...gmail, unscanned: 4 }]);
    expect(screen.getByText('4 messages not scanned yet')).toBeInTheDocument();
    expect(screen.getByText('No newsletters in the mail scanned so far.')).toBeInTheDocument();
    scanNewsletters.mockResolvedValue({ scanned: 4, failed: 0 });
    getNewsletters.mockResolvedValue({ accounts: [gmail], lists: [] });
    await click('Scan for newsletters');
    expect(scanNewsletters).toHaveBeenCalledWith('acc', { silent: true });
    expect(screen.getByText('No newsletters in your synced inbox.')).toBeInTheDocument();
  });

  it('gives the voice agent neither the content nor the buttons', async () => {
    // jsdom has no layout, and the index skips elements without one.
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode; } });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0 });
    await show([row()], [{ ...gmail, unscanned: 1 }]);
    const index = JSON.stringify(buildIndex());
    expect(index).toContain('Scan for newsletters');
    expect(index).not.toMatch(/Example News|Example issue|Unsubscribe|Archive all|Trash"/);
    expect(within(screen.getByRole('list')).getByRole('button', { name: 'Unsubscribe' })).toBeInTheDocument();
  });

  it('offers a retry when the list cannot be loaded', async () => {
    getNewsletters.mockRejectedValue(new Error('offline'));
    render(<NewslettersTab />, { wrapper: MemoryRouter });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load newsletters');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows Up to date on supported accounts with zero unscanned mail and Grouped by sender caution on from: rows', async () => {
    await show([row({ key: 'from:shop@example.com', groupedBy: 'sender', name: 'Example Shop' })], [gmail, outlook]);
    expect(screen.getByText('Up to date')).toBeInTheDocument();
    expect(screen.getByText('Grouped by sender')).toBeInTheDocument();
    expect(screen.getByText(/non-promotional mail from this address may be included/)).toBeInTheDocument();
  });

  it('expands to preview messages with Inbox links, lets the user uncheck one, and clears only checked messages', async () => {
    getNewsletterMessages.mockResolvedValue({
      messages: [
        { id: 'a', subject: 'Order receipt #42', date: '2026-01-01T12:00:00.000Z', from: { name: 'Shop', email: 'shop@example.com' }, preview: 'Thank you for your order' },
        { id: 'b', subject: 'Spring sale 30% off', date: '2026-01-02T12:00:00.000Z', from: { name: 'Shop', email: 'shop@example.com' }, preview: 'Limited time offer' },
      ],
    });
    await show([row({ key: 'from:shop@example.com', groupedBy: 'sender', name: 'Shop' })]);
    await click('Preview 2 messages');
    expect(getNewsletterMessages).toHaveBeenCalledWith({ accountId: 'acc', listKey: 'from:shop@example.com' }, { silent: true });
    expect(await screen.findByText('Order receipt #42')).toBeInTheDocument();
    expect(screen.getByText(/Thank you for your order/)).toBeInTheDocument();

    const inboxLinks = screen.getAllByRole('link', { name: 'Open in Inbox' });
    expect(inboxLinks[0]).toHaveAttribute('href', '/messages/inbox?message=a&account=acc');
    expect(inboxLinks[1]).toHaveAttribute('href', '/messages/inbox?message=b&account=acc');

    const receiptCheckbox = screen.getByRole('checkbox', { name: /Order receipt #42/ });
    await act(async () => { fireEvent.click(receiptCheckbox); });
    expect(screen.getByText('1 of 2 selected')).toBeInTheDocument();

    await click('Archive 1 selected');
    expect(screen.getByText('Archive 1 message from Shop?')).toBeInTheDocument();
    expect(screen.getByText(/Includes: “Spring sale 30% off”/)).toBeInTheDocument();

    clearNewsletterMail.mockResolvedValue({ action: 'archive', movedIds: ['b'], failed: 0, skipped: 0 });
    await click('Archive');
    expect(clearNewsletterMail.mock.calls[0][0]).toEqual({
      accountId: 'acc', listKey: 'from:shop@example.com', action: 'archive', messageIds: ['b'],
    });
    expect(toast.success).toHaveBeenCalledWith('1 message archived');
  });

  it('filters active lists by search and account, and manages collapsible Cleared history with Dismiss and Dismiss all', async () => {
    const gmail2 = { id: 'acc2', name: 'Work mailbox', type: 'gmail', supported: true, unscanned: 0 };
    const cleared1 = row({
      accountId: 'acc', key: 'list:old.example.com', name: 'Old Digest', messageIds: [], sampleSubject: '',
      request: { id: 'r1', status: 'requested', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'old.example.com' },
    });
    const clearedProtected = row({
      accountId: 'acc2', key: 'from:pending@example.com', groupedBy: 'sender', name: 'Pending Mail', messageIds: [], sampleSubject: '',
      request: { id: 'r2', status: 'unknown', draftId: 'd1', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'pending@example.com' },
    });
    getNewsletters.mockResolvedValue({ accounts: [gmail, gmail2], lists: [row(), cleared1, clearedProtected] });
    render(<main><NewslettersTab /></main>, { wrapper: MemoryRouter });
    await screen.findByText('Example News');

    // Cleared history starts collapsed
    expect(screen.getByRole('button', { name: 'Cleared history (2)' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Old Digest')).toBeNull();

    // Filter by search
    fireEvent.change(screen.getByLabelText('Filter newsletters'), { target: { value: 'Old Digest' } });
    expect(screen.queryByText('Example News')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cleared history (1)' })).toBeInTheDocument();

    // Clear search and filter by account
    fireEvent.change(screen.getByLabelText('Filter newsletters'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Filter by account'), { target: { value: 'acc' } });
    expect(screen.getByText('Example News')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cleared history (1)' })).toBeInTheDocument();

    // Reset account filter and expand Cleared history
    fireEvent.change(screen.getByLabelText('Filter by account'), { target: { value: '' } });
    await click('Cleared history (2)');
    expect(screen.getByText('Old Digest')).toBeInTheDocument();
    expect(screen.getByText('Pending Mail')).toBeInTheDocument();

    // Unsettled unknown draft record cannot be dismissed
    const dismissButtons = screen.getAllByRole('button', { name: 'Dismiss' });
    expect(dismissButtons[0]).not.toBeDisabled();
    expect(dismissButtons[1]).toBeDisabled();

    // Dismiss individual cleared record
    dismissNewsletterRecord.mockResolvedValueOnce({
      dismissed: 1,
      skipped: 0,
      dismissedRecords: [{ accountId: 'acc', listKey: 'list:old.example.com', requestId: 'r1' }],
    });
    await act(async () => { fireEvent.click(dismissButtons[0]); });
    expect(dismissNewsletterRecord).toHaveBeenCalledWith(
      { accountId: 'acc', listKey: 'list:old.example.com', requestId: 'r1' },
      { silent: true },
    );
    expect(screen.queryByText('Old Digest')).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Dismissed Old Digest');
  });

  it('dismisses only the exact visible cleared records when filtered and keeps hidden records intact', async () => {
    const cleared1 = row({
      accountId: 'acc', key: 'list:old.example.com', name: 'Old Digest', messageIds: [], sampleSubject: '',
      request: { id: 'r1', status: 'requested', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'old.example.com' },
    });
    const cleared2 = row({
      accountId: 'acc', key: 'list:other.example.com', name: 'Other Weekly', messageIds: [], sampleSubject: '',
      request: { id: 'r2', status: 'requested', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'other.example.com' },
    });
    await show([row(), cleared1, cleared2]);

    // Filter Cleared history to only Old Digest
    fireEvent.change(screen.getByLabelText('Filter newsletters'), { target: { value: 'Old Digest' } });
    expect(screen.getByRole('button', { name: 'Cleared history (1)' })).toBeInTheDocument();

    dismissNewsletterRecord.mockResolvedValueOnce({
      dismissed: 1,
      skipped: 0,
      dismissedRecords: [{ accountId: 'acc', listKey: 'list:old.example.com', requestId: 'r1' }],
    });
    await click('Dismiss matching');
    expect(dismissNewsletterRecord).toHaveBeenCalledWith({
      records: [{ accountId: 'acc', listKey: 'list:old.example.com', requestId: 'r1' }],
    }, { silent: true });
    expect(toast.success).toHaveBeenCalledWith('Dismissed 1 cleared record');

    // Clearing the filter shows Other Weekly was NOT dismissed
    fireEvent.change(screen.getByLabelText('Filter newsletters'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Cleared history (1)' })).toBeInTheDocument();
    await click('Cleared history (1)');
    expect(screen.getByText('Other Weekly')).toBeInTheDocument();
    expect(screen.queryByText('Old Digest')).toBeNull();
  });

  it('dismisses all cleared records from the Cleared history header when unfiltered', async () => {
    const cleared1 = row({
      accountId: 'acc', key: 'list:old.example.com', name: 'Old Digest', messageIds: [], sampleSubject: '',
      request: { id: 'r1', status: 'requested', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'old.example.com' },
    });
    await show([row(), cleared1]);
    dismissNewsletterRecord.mockResolvedValueOnce({
      dismissed: 1,
      skipped: 0,
      dismissedRecords: [{ accountId: 'acc', listKey: 'list:old.example.com', requestId: 'r1' }],
    });
    await click('Dismiss all');
    expect(dismissNewsletterRecord).toHaveBeenCalledWith({
      records: [{ accountId: 'acc', listKey: 'list:old.example.com', requestId: 'r1' }],
    }, { silent: true });
    expect(screen.queryByRole('button', { name: /Cleared history/ })).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Dismissed 1 cleared record');
  });

  it('does not silently select newly synced unpreviewed mail during or after a preview reload in selective mode', async () => {
    let resolveReload;
    getNewsletterMessages
      .mockResolvedValueOnce({
        messages: [
          { id: 'a', subject: 'Order receipt #42', date: '2026-01-01T12:00:00.000Z', from: { name: 'Shop', email: 'shop@example.com' }, preview: 'Thank you for your order' },
          { id: 'b', subject: 'Spring sale 30% off', date: '2026-01-02T12:00:00.000Z', from: { name: 'Shop', email: 'shop@example.com' }, preview: 'Limited time offer' },
        ],
      })
      .mockImplementationOnce(() => new Promise(resolve => { resolveReload = resolve; }));

    const shopRow = row({ key: 'from:shop@example.com', groupedBy: 'sender', name: 'Shop', messageIds: ['b', 'a'] });
    await show([shopRow]);
    await click('Preview 2 messages');
    expect(await screen.findByText('Order receipt #42')).toBeInTheDocument();

    // Exclude the receipt
    await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: /Order receipt #42/ })); });
    expect(screen.getByRole('button', { name: 'Archive 1 selected' })).toBeInTheDocument();

    // Simulate a socket refresh adding a newly synced unseen message while preview reload is still pending
    getNewsletters.mockResolvedValue({
      accounts: [gmail],
      lists: [{ ...shopRow, messageIds: ['c', 'b', 'a'] }],
    });
    await act(async () => { socket.handlers.get('messages:changed')({}); });

    // Unseen message 'c' must NOT be selected during the pending preview reload
    expect(screen.getByRole('button', { name: 'Archive 1 selected' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Archive 2 selected' })).toBeNull();

    // Opening confirmation names only the 1 inspected sale and confirms 1 message
    await click('Archive 1 selected');
    expect(screen.getByText('Archive 1 message from Shop?')).toBeInTheDocument();
    expect(screen.getByText(/Includes: “Spring sale 30% off”/)).toBeInTheDocument();
    await click('Cancel');

    // Once preview reload completes, the new message appears UNCHECKED
    await act(async () => {
      resolveReload({
        messages: [
          { id: 'c', subject: 'Warranty notice', date: '2026-01-03T12:00:00.000Z', from: { name: 'Shop', email: 'shop@example.com' }, preview: 'Important warranty' },
          { id: 'b', subject: 'Spring sale 30% off', date: '2026-01-02T12:00:00.000Z', from: { name: 'Shop', email: 'shop@example.com' }, preview: 'Limited time offer' },
          { id: 'a', subject: 'Order receipt #42', date: '2026-01-01T12:00:00.000Z', from: { name: 'Shop', email: 'shop@example.com' }, preview: 'Thank you for your order' },
        ],
      });
    });
    expect(await screen.findByText('Warranty notice')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Warranty notice/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Spring sale 30% off/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Order receipt #42/ })).not.toBeChecked();
    expect(screen.getByText('1 of 3 selected')).toBeInTheDocument();
  });

  it('reconciles dismissals strictly from verified server results and refetches when records are skipped', async () => {
    const cleared1 = row({
      accountId: 'acc', key: 'list:old.example.com', name: 'Old Digest', messageIds: [], sampleSubject: '',
      request: { id: 'r1', status: 'requested', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'old.example.com' },
    });
    const cleared2 = row({
      accountId: 'acc', key: 'list:other.example.com', name: 'Other Weekly', messageIds: [], sampleSubject: '',
      request: { id: 'r2', status: 'requested', requestedAt: '2026-01-01T00:00:00.000Z', destination: 'other.example.com' },
    });
    await show([cleared1, cleared2]);
    await click('Cleared history (2)');

    // Server verifies only r1 was dismissed; r2 was skipped (e.g. new mail arrived or record changed)
    dismissNewsletterRecord.mockResolvedValueOnce({
      dismissed: 1,
      skipped: 1,
      dismissedRecords: [{ accountId: 'acc', listKey: 'list:old.example.com', requestId: 'r1' }],
    });
    getNewsletters.mockResolvedValueOnce({ accounts: [gmail], lists: [cleared2] });

    await click('Dismiss all');
    expect(screen.queryByText('Old Digest')).toBeNull();
    expect(screen.getByText('Other Weekly')).toBeInTheDocument();
    expect(getNewsletters).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalledWith('Dismissed 1 cleared record. 1 record stayed because it changed or is still pending.');
  });
});
