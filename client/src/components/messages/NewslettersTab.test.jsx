import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { buildIndex } from '../../services/domIndex.js';

vi.mock('../../services/apiMessages.js', () => ({
  getNewsletters: vi.fn(), scanNewsletters: vi.fn(), requestUnsubscribe: vi.fn(), clearNewsletterMail: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
const socket = vi.hoisted(() => ({ handlers: new Map() }));
vi.mock('../../services/socket', () => ({ default: {
  on: (event, fn) => socket.handlers.set(event, fn), off: (event) => socket.handlers.delete(event),
} }));

import toast from '../ui/Toast';
import { clearNewsletterMail, getNewsletters, requestUnsubscribe, scanNewsletters } from '../../services/apiMessages.js';
import NewslettersTab from './NewslettersTab.jsx';

const gmail = { id: 'acc', name: 'Example mailbox', type: 'gmail', supported: true, unscanned: 0 };
const outlook = { id: 'out', name: 'Example Outlook', type: 'outlook', supported: false, unscanned: 0 };
const row = (fields) => ({
  accountId: 'acc', key: 'list:news.example.com', name: 'Example News', sender: 'news@example.com', messageIds: ['a', 'b'],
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
});
