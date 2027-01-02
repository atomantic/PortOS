import { render as renderWithoutRouter, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import DraftsTab from './DraftsTab.jsx';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { buildIndex } from '../../services/domIndex.js';

vi.mock('../../services/apiMessages.js', () => ({
  getMessageDetail: vi.fn(),
  getMessageDrafts: vi.fn(),
  sendMessageDraft: vi.fn(),
  scheduleMessageDraft: vi.fn(),
  cancelMessageDraftSchedule: vi.fn(),
  reconcileMessageDraft: vi.fn(),
  approveMessageDraft: vi.fn(),
  updateMessageDraft: vi.fn(),
  deleteMessageDraft: vi.fn(),
}));

const socketMock = vi.hoisted(() => {
  const handlers = new Map();
  return {
    handlers,
    socket: {
      on: (event, fn) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(fn);
      },
      off: (event, fn) => { handlers.get(event)?.delete(fn); },
    },
  };
});
vi.mock('../../services/socket', () => ({ default: socketMock.socket }));

import {
  getMessageDetail,
  getMessageDrafts,
  sendMessageDraft,
  scheduleMessageDraft,
  cancelMessageDraftSchedule,
  reconcileMessageDraft,
  approveMessageDraft,
  updateMessageDraft,
  deleteMessageDraft,
} from '../../services/apiMessages.js';
beforeEach(() => vi.clearAllMocks());

// DraftsTab guards unsaved edits through the router's blocker, so it needs a router.
const render = (ui, options) => renderWithoutRouter(ui, { wrapper: MemoryRouter, ...options });

describe('DraftsTab Teams recipients', () => {
  it.each([
    ['pending_review', [], 'Approve'],
    ['approved', ['Alice'], 'Send'],
    ['draft', ['alice@example.com', 'Bob'], 'Approve'],
  ])('guides users to edit the To field on a %s draft with recipients %j', async (status, to, action) => {
    const draft = { id: 'd1', accountId: 'acc1', status, sendVia: 'playwright', subject: 'Teams reply', body: 'Example reply', to };
    getMessageDrafts.mockResolvedValueOnce([draft]);
    const fixed = { ...draft, to: ['alice@example.com'], status: 'draft' };
    updateMessageDraft.mockResolvedValueOnce(fixed);
    approveMessageDraft.mockResolvedValueOnce({ ...fixed, status: 'approved' });
    render(<DraftsTab accounts={[{ id: 'acc1', name: 'Teams', type: 'teams', canSend: true }]} />);

    const blockedAction = await screen.findByRole('button', { name: action });
    expect(screen.getByText(/Choose Edit.*To field/)).toBeInTheDocument();
    expect(blockedAction).toBeDisabled();
    fireEvent.click(blockedAction);
    expect(approveMessageDraft).not.toHaveBeenCalled();
    expect(sendMessageDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'To' }), { target: { value: 'alice@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(updateMessageDraft).toHaveBeenCalledWith('d1', expect.objectContaining({ to: ['alice@example.com'] }));
    const approve = await screen.findByRole('button', { name: 'Approve' });
    expect(approve).toBeEnabled();
    expect(screen.queryByText(/valid Teams recipient email/)).not.toBeInTheDocument();
    fireEvent.click(approve);
    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();
  });
});

describe('DraftsTab bridge destinations', () => {
  const draft = {
    id: 'bridge-draft', accountId: 'telegram', sendVia: 'bridge', status: 'draft',
    to: ['legacy@example.com'], cc: ['legacy-cc@example.com'], subject: 'Legacy subject',
    body: 'Original body', replyToMessageId: 'message',
  };
  const accounts = [{ id: 'telegram', name: 'Work account', type: 'telegram', canSend: true }];

  it.each([
    ['approved', true, 'draft'],
    ['failed', false, 'failed'],
  ])('edits only the body and approves the displayed chat for a %s draft', async (status, needsDestinationApproval, savedStatus) => {
    const destination = { chatId: '42', chatName: 'Example group', transport: 'Telegram', accountLabel: 'Work account', chatType: 'group' };
    const addressed = { ...draft, destination, status, needsDestinationApproval };
    const edited = { ...addressed, status: savedStatus, body: 'Edited body', needsDestinationApproval: false };
    getMessageDrafts.mockResolvedValueOnce([addressed]);
    render(<DraftsTab accounts={accounts} />);

    expect(await screen.findByText('Example group')).toBeInTheDocument();
    expect(screen.getByText(/Telegram/)).toBeInTheDocument();
    expect(screen.getByText('Work account', { selector: 'bdi' })).toBeInTheDocument();
    expect(screen.queryByText(/Legacy subject|legacy@example.com|legacy-cc@example.com/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    for (const name of ['To', 'Cc', 'Subject']) {
      expect(screen.queryByRole('textbox', { name })).not.toBeInTheDocument();
    }
    fireEvent.change(screen.getByRole('textbox', { name: 'Body' }), { target: { value: 'Edited body' } });
    updateMessageDraft.mockResolvedValueOnce(edited);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(updateMessageDraft).toHaveBeenCalledWith('bridge-draft', { body: 'Edited body' });

    expect(await screen.findByText(savedStatus)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(approveMessageDraft).not.toHaveBeenCalled();
    approveMessageDraft.mockResolvedValueOnce({ ...edited, status: 'approved' });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approveMessageDraft).toHaveBeenCalledWith('bridge-draft', { chatId: '42' });
    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it.each(['draft', 'failed'])('disables approval for a %s draft when its cached destination is unavailable', async (status) => {
    getMessageDrafts.mockResolvedValueOnce([{ ...draft, status, destination: { unresolved: true } }]);
    render(<DraftsTab accounts={accounts} />);

    expect(await screen.findByText(/Destination chat unavailable/)).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(approveMessageDraft).not.toHaveBeenCalled();
  });
});

// jsdom doesn't do layout, so domIndex's isVisible() geometry checks would
// drop every element — same stub domIndex.test.jsx uses.
const makeVisible = () => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() { return this.parentNode; },
  });
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0 };
  };
};

describe('DraftsTab operator approval and send controls', () => {
  it.each([['draft', 'Approve'], ['approved', 'Send']])('keeps the %s draft’s %s control out of the voice index', async (status, name) => {
    getMessageDrafts.mockResolvedValue([
      { id: 'd1', status, sendVia: 'gmail', accountId: 'acc1', subject: 'Hi', body: 'text' },
    ]);
    makeVisible();

    render(<DraftsTab accounts={[{ id: 'acc1', name: 'Acme' }]} />);

    const button = await screen.findByRole('button', { name });
    expect(button).toBeEnabled();

    const idx = buildIndex();
    expect(idx.elements.some((e) => e.label === name)).toBe(false);
    expect(button).not.toHaveAttribute('data-voice-ref');
    expect(idx.elements.map((e) => e.label)).toContain('Refresh drafts');
  });
});


describe('DraftsTab pending sends', () => {
  it('immediately disables only the sending draft and clears pending on failure', async () => {
    getMessageDrafts.mockResolvedValue([
      { id: 'd1', status: 'approved', sendVia: 'api', subject: 'First' },
      { id: 'd2', status: 'approved', sendVia: 'api', subject: 'Second' }
    ]);
    let rejectSend;
    sendMessageDraft.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSend = reject; }));
    render(<DraftsTab accounts={[]} />);
    const [first, second] = await screen.findAllByRole('button', { name: 'Send' });
    fireEvent.click(first);
    fireEvent.click(first);
    expect(first).toBeDisabled();
    expect(first).toHaveAttribute('aria-busy', 'true');
    expect(second).toBeEnabled();
    expect(sendMessageDraft).toHaveBeenCalledTimes(1);
    await act(async () => { rejectSend(new Error('Example send failure')); });
    await waitFor(() => expect(first).toBeEnabled());
    sendMessageDraft.mockResolvedValueOnce({ success: true });
    fireEvent.click(first);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Sent (1)' }));
    expect(screen.getByText('sent')).toBeInTheDocument();
    // The initial load plus the one reload after the failed send; the successful retry applies its response locally.
    expect(getMessageDrafts).toHaveBeenCalledTimes(2);
  });
});

describe('DraftsTab interrupted delivery', () => {
  const unknown = {
    id: 'd1', status: 'delivery_unknown', sendVia: 'api',
    sendAttemptId: 'attempt-1', subject: 'Example interrupted message', body: 'Example body'
  };

  it('requires a mailbox check, records nondelivery once, and requires fresh approval', async () => {
    getMessageDrafts.mockResolvedValue([unknown]);
    let finish;
    reconcileMessageDraft.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<DraftsTab accounts={[]} />);
    const confirmNotSent = await screen.findByRole('button', { name: 'Confirm not sent' });
    expect(screen.getByText(/It may already have reached the recipient/)).toBeInTheDocument();
    expect(confirmNotSent).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(confirmNotSent);
    fireEvent.click(confirmNotSent);
    expect(confirmNotSent).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Confirm sent' })).toBeDisabled();
    expect(reconcileMessageDraft).toHaveBeenCalledTimes(1);
    expect(reconcileMessageDraft).toHaveBeenCalledWith('d1', {
      attemptId: 'attempt-1', outcome: 'not_sent'
    }, { silent: true });
    await act(async () => finish({ ...unknown, status: 'draft' }));
    expect(screen.queryByText('Delivery unknown')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    approveMessageDraft.mockResolvedValueOnce({ ...unknown, status: 'approved' });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();
    expect(sendMessageDraft).not.toHaveBeenCalled();
    expect(getMessageDrafts).toHaveBeenCalledTimes(1);
  });

  it('records nondelivery of an erased draft without offering to edit, approve or resend it', async () => {
    const erased = {
      ...unknown, privacyErased: true, subject: '', body: '',
      sendAttempts: [{ id: unknown.sendAttemptId, startedAt: '2026-01-01T12:00:00Z' }]
    };
    getMessageDrafts.mockResolvedValue([erased]);
    reconcileMessageDraft.mockResolvedValueOnce({ ...erased, status: 'erased' });
    render(<DraftsTab accounts={[]} />);
    expect(await screen.findByText(/Either choice records the outcome and keeps the draft closed/)).toBeInTheDocument();
    expect(screen.getByText(/Send attempt started/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm not sent' }));
    expect(await screen.findByText('erased')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Edit|Approve|Send)$/ })).not.toBeInTheDocument();
  });

  it('keeps uncertainty visible on conflict and makes confirmed delivery terminal', async () => {
    getMessageDrafts.mockResolvedValue([unknown]);
    reconcileMessageDraft.mockRejectedValueOnce(new Error('Draft state conflict'));
    render(<DraftsTab accounts={[]} />);
    await screen.findByText('Delivery unknown');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm sent' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Draft state conflict');
    expect(screen.getByText('Delivery unknown')).toBeInTheDocument();
    reconcileMessageDraft.mockResolvedValueOnce({ ...unknown, status: 'sent' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm sent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sent (1)' }));
    expect(screen.getByText('sent')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(sendMessageDraft).not.toHaveBeenCalled();
  });
});

describe('DraftsTab send capabilities', () => {
  it('offers approval and send for browser-delivered accounts the server reports as sendable', async () => {
    getMessageDrafts.mockResolvedValue([
      { id: 'outlook-draft', status: 'draft', accountId: 'outlook', sendVia: 'playwright', body: 'Outlook text' },
      { id: 'teams-draft', status: 'approved', accountId: 'teams', sendVia: 'playwright', body: 'Teams text' }
    ]);
    render(<DraftsTab accounts={[
      { id: 'outlook', name: 'Outlook', canSend: true },
      { id: 'teams', name: 'Teams', canSend: true }
    ]} />);
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(screen.queryByText(/Sending from this account isn't supported yet/)).not.toBeInTheDocument();
  });

  it('reloads drafts after a failed send so a provider-unconfirmed draft shows its reconciliation state', async () => {
    getMessageDrafts.mockResolvedValueOnce([
      { id: 'd1', status: 'approved', accountId: 'outlook', sendVia: 'playwright', body: 'Outlook text' }
    ]);
    getMessageDrafts.mockResolvedValueOnce([
      { id: 'd1', status: 'delivery_unknown', accountId: 'outlook', sendVia: 'playwright', sendAttemptId: 'attempt-1', body: 'Outlook text' }
    ]);
    sendMessageDraft.mockRejectedValueOnce(new Error('Example provider did not confirm delivery'));
    render(<DraftsTab accounts={[{ id: 'outlook', name: 'Outlook', canSend: true }]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/the provider never\s+confirmed it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('offers copy instead of approval/send for Outlook and Teams while Gmail still sends', async () => {
    getMessageDrafts.mockResolvedValue([
      { id: 'outlook-draft', status: 'draft', accountId: 'outlook', sendVia: 'playwright', body: 'Outlook text' },
      { id: 'teams-draft', status: 'approved', accountId: 'teams', sendVia: 'playwright', body: 'Teams text' },
      { id: 'gmail-draft', status: 'approved', accountId: 'gmail', sendVia: 'api', body: 'Gmail text' }
    ]);
    render(<DraftsTab accounts={[
      { id: 'outlook', name: 'Outlook', canSend: false },
      { id: 'teams', name: 'Teams', canSend: false },
      { id: 'gmail', name: 'Gmail', canSend: true }
    ]} />);
    expect(await screen.findAllByText(/Sending from this account isn't supported yet/)).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Copy message' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(1);
    sendMessageDraft.mockResolvedValueOnce({ success: true });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendMessageDraft).toHaveBeenCalledWith('gmail-draft'));
  });

  it('displays a loading spinner while drafts are loading and shows empty state when done', async () => {
    let resolveDrafts;
    const draftsPromise = new Promise((resolve) => {
      resolveDrafts = resolve;
    });
    getMessageDrafts.mockReturnValueOnce(draftsPromise);

    render(<DraftsTab accounts={[]} />);

    expect(screen.getByLabelText('Loading drafts…')).toBeInTheDocument();
    expect(screen.queryByText('No drafts')).not.toBeInTheDocument();

    await act(async () => {
      resolveDrafts([]);
    });

    await waitFor(() => expect(screen.getByText('No drafts')).toBeInTheDocument());
    expect(screen.queryByLabelText('Loading drafts…')).not.toBeInTheDocument();
  });
});

describe('DraftsTab editing and review', () => {
  it.each(['draft', 'pending_review', 'approved', 'failed'])('offers edit for %s', async (status) => {
    getMessageDrafts.mockResolvedValue([
      { id: 'd1', status, sendVia: 'api', subject: 'Editable', body: 'Body' },
    ]);
    render(<DraftsTab accounts={[]} />);
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it.each(['sending', 'delivery_unknown', 'sent'])('does not offer edit for %s', async (status) => {
    getMessageDrafts.mockResolvedValue([{
      id: 'd1', status, sendVia: 'api', subject: 'Locked', body: 'Body', sendAttemptId: 'attempt-1',
    }]);
    render(<DraftsTab accounts={[]} />);
    if (status === 'sent') fireEvent.click(await screen.findByRole('button', { name: 'Sent (1)' }));
    expect(await screen.findByText(status === 'delivery_unknown' ? 'Delivery unknown' : status)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('saves recipient, subject, and body and applies an approval reset from the response', async () => {
    getMessageDrafts.mockResolvedValue([{
      id: 'd1', status: 'approved', sendVia: 'api', to: ['old@example.com'], subject: 'Old subject', body: 'Old body',
    }]);
    updateMessageDraft.mockResolvedValueOnce({
      id: 'd1', status: 'draft', sendVia: 'api', to: ['new@example.com', 'cc@example.com'],
      subject: 'New subject', body: 'New body',
    });
    render(<DraftsTab accounts={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'new@example.com, cc@example.com' } });
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'New subject' } });
    fireEvent.change(screen.getByLabelText('Body'), { target: { value: 'New body' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(updateMessageDraft).toHaveBeenCalledWith('d1', {
      to: ['new@example.com', 'cc@example.com'],
      subject: 'New subject',
      body: 'New body',
    }));
    expect(await screen.findByText('draft')).toBeInTheDocument();
    expect(screen.getByText('New subject')).toBeInTheDocument();
    expect(screen.getByText('New body')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it.each([
    ['gmail', 'api', 'approved', 'Original\r\n conversation', {}],
    ['outlook', 'playwright', 'failed', 'Original conversation', { status: 'draft' }],
  ])('restores a %s reply subject from its own account and allows ordinary approval', async (type, sendVia, status, originalSubject, resetStatus) => {
    const draft = {
      id: 'd1', accountId: 'account-2', replyToMessageId: 'original', status, sendVia,
      subject: 'Legacy replacement', body: 'Stored body', to: ['one@example.com'], cc: [],
    };
    const restored = { ...draft, subject: 'Original conversation', status: 'draft' };
    getMessageDrafts.mockResolvedValueOnce([draft]);
    getMessageDetail.mockResolvedValueOnce({ id: 'original', accountId: 'account-2', subject: originalSubject });
    updateMessageDraft.mockResolvedValueOnce(restored);
    updateMessageDraft.mockResolvedValueOnce({ ...restored, body: 'Unsaved body' });
    approveMessageDraft.mockResolvedValueOnce({ ...restored, body: 'Unsaved body', status: 'approved' });
    render(<DraftsTab accounts={[
      { id: 'account-1', name: 'Other account', type },
      { id: 'account-2', name: 'Draft account', type },
    ]} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(getMessageDetail).not.toHaveBeenCalled();
    const subject = screen.getByRole('textbox', { name: 'Subject' });
    const body = screen.getByRole('textbox', { name: 'Body' });
    expect(subject).toHaveAttribute('readonly');
    expect(subject).toHaveAccessibleDescription('The mail provider keeps the conversation subject.');
    expect(subject).toHaveValue('Legacy replacement');
    fireEvent.change(body, { target: { value: 'Unsaved body' } });
    fireEvent.click(screen.getByRole('button', { name: 'Restore original subject' }));
    expect(getMessageDetail).toHaveBeenCalledWith('account-2', 'original', { silent: true });
    await waitFor(() => expect(subject).toHaveValue('Original conversation'));
    expect(updateMessageDraft).toHaveBeenCalledWith('d1', { subject: 'Original conversation', ...resetStatus });
    expect(body).toHaveValue('Unsaved body');

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(updateMessageDraft).toHaveBeenLastCalledWith('d1', {
      to: draft.to, ...(type === 'gmail' && { cc: [] }), body: 'Unsaved body',
    });
    expect(approveMessageDraft).toHaveBeenCalledWith('d1');
    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('preserves the draft on a failed original lookup and allows restoring an empty subject on retry', async () => {
    const draft = {
      id: 'd1', accountId: 'account-1', replyToMessageId: 'original', status: 'approved', sendVia: 'api',
      subject: 'Legacy replacement', body: 'Stored body',
    };
    getMessageDrafts.mockResolvedValueOnce([draft]);
    getMessageDetail.mockRejectedValueOnce(new Error('Example read failure'));
    getMessageDetail.mockResolvedValueOnce({ id: 'original', accountId: 'account-1', subject: '' });
    updateMessageDraft.mockResolvedValueOnce({ ...draft, subject: '', status: 'draft' });
    render(<DraftsTab accounts={[{ id: 'account-1', name: 'Draft account', type: 'gmail' }]} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const restore = screen.getByRole('button', { name: 'Restore original subject' });
    fireEvent.click(restore);
    expect(restore).toBeDisabled();
    await waitFor(() => expect(restore).toBeEnabled());
    const subject = screen.getByRole('textbox', { name: 'Subject' });
    expect(subject).toHaveValue(draft.subject);
    expect(updateMessageDraft).not.toHaveBeenCalled();
    fireEvent.click(restore);
    await waitFor(() => expect(subject).toHaveValue(''));
    expect(updateMessageDraft).toHaveBeenCalledWith('d1', { subject: '' });
  });

  it.each([
    ['gmail', 'api', 'original', 'new@example.com, , other@example.com ', ['new@example.com', 'other@example.com']],
    ['outlook', 'playwright', null, '', []],
  ])('shows every recipient and saves Cc changes on %s drafts', async (type, sendVia, replyToMessageId, input, cc) => {
    const draft = {
      id: 'd1', accountId: 'acc1', status: 'approved', sendVia, replyToMessageId,
      subject: 'Example mail', body: 'Example message', to: ['one@example.com', 'two@example.com'],
      cc: ['old@example.com', 'second@example.com'],
    };
    getMessageDrafts.mockResolvedValueOnce([draft]);
    updateMessageDraft.mockResolvedValueOnce({ ...draft, cc, status: 'draft' });
    render(<DraftsTab accounts={[{ id: 'acc1', type, name: 'Account', canSend: true }]} />);

    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();
    expect(screen.getByText('To: one@example.com, two@example.com')).toBeVisible();
    expect(screen.getByText('Cc: old@example.com, second@example.com')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const ccField = screen.getByRole('textbox', { name: 'Cc' });
    expect(ccField).toHaveValue('old@example.com, second@example.com');
    fireEvent.change(ccField, { target: { value: input } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));

    expect(await screen.findByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(updateMessageDraft).toHaveBeenCalledWith('d1', {
      to: draft.to, cc, ...(!replyToMessageId && { subject: draft.subject }), body: draft.body,
    });
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    if (cc.length) {
      expect(screen.getByText(`Cc: ${cc.join(', ')}`)).toBeVisible();
    } else {
      expect(screen.queryByText(/^Cc:/)).not.toBeInTheDocument();
    }
  });

  it.each([
    ['teams', 'playwright', null, true],
    ['outlook', 'playwright', 'original', true],
    ['outlook', 'playwright', null, false],
    ['gmail', 'review', null, true],
  ])('keeps stored Cc visible and omits its edit for %s %s (reply=%s, canSend=%s)', async (type, sendVia, replyToMessageId, canSend) => {
    const draft = {
      id: 'd1', accountId: 'acc1', status: 'draft', sendVia, replyToMessageId,
      subject: 'Example message', body: 'Old body', to: ['one@example.com'], cc: ['copy@example.com'],
    };
    getMessageDrafts.mockResolvedValueOnce([draft]);
    updateMessageDraft.mockResolvedValueOnce({ ...draft, body: 'Updated body' });
    render(<DraftsTab accounts={[{ id: 'acc1', type, name: 'Account', canSend }]} />);

    expect(await screen.findByText('Cc: copy@example.com')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByText('Cc: copy@example.com')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Cc' })).not.toBeInTheDocument();
    if (type === 'teams') expect(screen.queryByRole('textbox', { name: 'Subject' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Body' }), { target: { value: 'Updated body' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));

    await screen.findByRole('button', { name: 'Edit' });
    expect(updateMessageDraft).toHaveBeenCalledWith('d1', {
      to: draft.to, ...(type !== 'teams' && !replyToMessageId && { subject: draft.subject }), body: 'Updated body',
    });
    expect(screen.getByText('Updated body')).toBeVisible();
    expect(screen.getByText('Cc: copy@example.com')).toBeVisible();
  });

  it('expands a clamped sendable body and leaves copy-only drafts fully visible', async () => {
    const longBody = 'Line one\nLine two\nLine three\nLine four that was hidden';
    getMessageDrafts.mockResolvedValue([
      { id: 'sendable', status: 'draft', sendVia: 'api', subject: 'Long', body: longBody },
      { id: 'copy', status: 'draft', accountId: 'outlook', sendVia: 'playwright', subject: 'Copy', body: longBody },
    ]);
    render(<DraftsTab accounts={[{ id: 'outlook', name: 'Outlook', canSend: false }]} />);
    const hiddenLine = await screen.findAllByText(/Line four that was hidden/);
    expect(hiddenLine[0].className).toContain('line-clamp-3');
    expect(hiddenLine[1].className).not.toContain('line-clamp-3');
    expect(screen.getAllByRole('button', { name: 'Show full message' })).toHaveLength(1);
    const toggle = screen.getByRole('button', { name: 'Show full message' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
    expect(hiddenLine[0].className).not.toContain('line-clamp-3');
  });

  it('approves a pending_review draft', async () => {
    const pending = {
      id: 'd1', status: 'pending_review', sendVia: 'api', subject: 'Needs review', body: 'Please approve',
    };
    getMessageDrafts.mockResolvedValue([pending]);
    approveMessageDraft.mockResolvedValueOnce({ ...pending, status: 'approved' });
    render(<DraftsTab accounts={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(approveMessageDraft).toHaveBeenCalledWith('d1');
    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();
    expect(screen.getByText('approved')).toBeInTheDocument();
  });
});

describe('DraftsTab — failed read', () => {
  it('shows an error with Retry instead of "No drafts", then the drafts after Retry', async () => {
    getMessageDrafts.mockRejectedValueOnce(new Error('drafts down'));
    render(<DraftsTab accounts={[]} />);

    expect(await screen.findByText(/Could not load drafts — drafts down/)).toBeTruthy();
    expect(screen.queryByText('No drafts')).toBeNull();

    getMessageDrafts.mockResolvedValueOnce([
      { id: 'd1', status: 'draft', sendVia: 'api', subject: 'Recovered draft' },
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Recovered draft')).toBeTruthy();
    expect(screen.queryByText(/Could not load drafts/)).toBeNull();
  });
});

describe('DraftsTab live refresh', () => {
  it.each(['messages:draft:created', 'messages:draft:sent', 'messages:changed'])(
    'refetches drafts on %s and removes listeners on unmount', async (event) => {
      getMessageDrafts.mockResolvedValueOnce([{ id: 'd1', status: 'draft', subject: 'First' }]);
      const { unmount } = render(<DraftsTab accounts={[]} />);
      await screen.findByText('First');
      getMessageDrafts.mockResolvedValueOnce([
        { id: 'd1', status: 'draft', subject: 'First' },
        { id: 'd2', status: 'draft', subject: 'Second' },
      ]);
      await act(async () => { socketMock.handlers.get(event).forEach((fn) => fn()); });
      await screen.findByText('Second');
      unmount();
      expect(socketMock.handlers.get(event).size).toBe(0);
    });

  it('keeps loaded drafts when a live refresh fails', async () => {
    getMessageDrafts.mockResolvedValueOnce([{ id: 'd1', status: 'draft', subject: 'First' }]);
    render(<DraftsTab accounts={[]} />);
    await screen.findByText('First');
    getMessageDrafts.mockRejectedValueOnce(new Error('boom'));
    await act(async () => { socketMock.handlers.get('messages:changed').forEach((fn) => fn()); });
    await waitFor(() => expect(getMessageDrafts).toHaveBeenCalledTimes(2));
    expect(screen.getByText('First')).toBeInTheDocument();
  });

  it('ignores a stale out-of-order fetch response after a newer live refresh resolves', async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    getMessageDrafts
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    render(<DraftsTab accounts={[]} />);
    await waitFor(() => expect(getMessageDrafts).toHaveBeenCalledTimes(1));

    await act(async () => { socketMock.handlers.get('messages:draft:sent').forEach((fn) => fn()); });
    await waitFor(() => expect(getMessageDrafts).toHaveBeenCalledTimes(2));

    await act(async () => second.resolve([{ id: 'd1', status: 'sent', subject: 'Sent draft' }]));
    fireEvent.click(screen.getByRole('button', { name: 'Sent (1)' }));
    expect(screen.getByText('sent')).toBeInTheDocument();

    await act(async () => first.resolve([{ id: 'd1', status: 'approved', subject: 'Stale draft' }]));
    expect(screen.getByText('sent')).toBeInTheDocument();
    expect(screen.queryByText('Stale draft')).not.toBeInTheDocument();
  });

  it('prevents duplicate approve requests while approval is in flight', async () => {
    const pending = Promise.withResolvers();
    const draft = { id: 'd1', status: 'draft', sendVia: 'api', subject: 'Pending approve', body: 'Hello' };
    getMessageDrafts.mockResolvedValueOnce([draft]);
    approveMessageDraft.mockReturnValueOnce(pending.promise);

    render(<DraftsTab accounts={[]} />);
    const approveBtn = await screen.findByRole('button', { name: 'Approve' });
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    expect(approveMessageDraft).toHaveBeenCalledTimes(1);
    expect(approveBtn).toBeDisabled();

    await act(async () => pending.resolve({ ...draft, status: 'approved' }));
    expect(await screen.findByText('approved')).toBeInTheDocument();
  });
});

describe('DraftsTab unsaved edit guard (#24351)', () => {
  const drafts = [
    { id: 'd1', status: 'draft', sendVia: 'api', to: ['one@example.com'], subject: 'First subject', body: 'First body' },
    { id: 'd2', status: 'draft', sendVia: 'api', to: ['two@example.com'], subject: 'Second subject', body: 'Second body' },
  ];
  const openFirstEdit = async () => {
    getMessageDrafts.mockResolvedValue(drafts);
    render(<DraftsTab accounts={[]} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]);
    return screen.findByLabelText('Body');
  };

  it('asks before Edit on another draft replaces unsaved text, and keeps the text on Keep editing', async () => {
    const body = await openFirstEdit();
    fireEvent.change(body, { target: { value: 'Unsaved reply text' } });
    // Only the second draft still shows an Edit button.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    expect(screen.getByText('Discard your unsaved draft edits?')).toBeInTheDocument();
    expect(screen.getByLabelText('Body')).toHaveValue('Unsaved reply text');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText('Discard your unsaved draft edits?')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Body')).toHaveValue('Unsaved reply text');
  });

  it('opens the other draft once the discard is confirmed', async () => {
    const body = await openFirstEdit();
    fireEvent.change(body, { target: { value: 'Unsaved reply text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    expect(screen.getByLabelText('Body')).toHaveValue('Second body');
    expect(screen.getByLabelText('To')).toHaveValue('two@example.com');
  });

  it('switches drafts without a prompt while nothing was changed', async () => {
    await openFirstEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByText('Discard your unsaved draft edits?')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Body')).toHaveValue('Second body');
  });

  it('confirms Cancel when dirty and closes at once when clean', async () => {
    await openFirstEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Body')).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
    fireEvent.change(await screen.findByLabelText('Body'), { target: { value: 'Unsaved reply text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard your unsaved draft edits?')).toBeInTheDocument();
    expect(screen.getByLabelText('Body')).toHaveValue('Unsaved reply text');
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByLabelText('Body')).not.toBeInTheDocument();
    expect(screen.getAllByText('First body')).not.toHaveLength(0);
  });

  it('parks router navigation away from a dirty edit until the discard is confirmed', async () => {
    getMessageDrafts.mockResolvedValue(drafts);
    const router = createMemoryRouter([
      { path: '/messages/drafts', element: <DraftsTab accounts={[]} /> },
      { path: '/messages/inbox', element: <div>Inbox screen</div> },
    ], { initialEntries: ['/messages/drafts'] });
    renderWithoutRouter(<RouterProvider router={router} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]);
    fireEvent.change(await screen.findByLabelText('Body'), { target: { value: 'Unsaved reply text' } });

    await act(async () => { await router.navigate('/messages/inbox'); });
    expect(screen.getByText('Discard your unsaved draft edits?')).toBeInTheDocument();
    expect(screen.queryByText('Inbox screen')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Body')).toHaveValue('Unsaved reply text');

    await act(async () => { await router.navigate('/messages/inbox'); });
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Inbox screen')).toBeInTheDocument();
  });

  it('lets a clean edit navigate away without a prompt', async () => {
    getMessageDrafts.mockResolvedValue(drafts);
    const router = createMemoryRouter([
      { path: '/messages/drafts', element: <DraftsTab accounts={[]} /> },
      { path: '/messages/inbox', element: <div>Inbox screen</div> },
    ], { initialEntries: ['/messages/drafts'] });
    renderWithoutRouter(<RouterProvider router={router} />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]);
    await screen.findByLabelText('Body');
    await act(async () => { await router.navigate('/messages/inbox'); });
    expect(await screen.findByText('Inbox screen')).toBeInTheDocument();
  });
});

describe('DraftsTab withdrawing and clearing drafts', () => {
  const draft = (id, status, extra = {}) => ({ id, status, sendVia: 'api', subject: `Example ${id}`, body: 'Example body', ...extra });

  it('withdraws an approval so Send is gone, and deletes an approved draft', async () => {
    getMessageDrafts.mockResolvedValue([draft('d1', 'approved'), draft('d2', 'approved')]);
    updateMessageDraft.mockResolvedValueOnce(draft('d1', 'draft'));
    deleteMessageDraft.mockResolvedValueOnce(null);
    render(<DraftsTab accounts={[]} />);

    const [withdrawFirst] = await screen.findAllByRole('button', { name: 'Withdraw approval' });
    fireEvent.click(withdrawFirst);
    expect(updateMessageDraft).toHaveBeenCalledWith('d1', { status: 'draft' });
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Send' })).toHaveLength(1);
    expect(sendMessageDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[1]);
    fireEvent.click(screen.getByTitle('Delete draft'));
    await waitFor(() => expect(screen.queryByText('Example d2')).not.toBeInTheDocument());
    expect(deleteMessageDraft).toHaveBeenCalledWith('d2');
  });

  it('keeps an open editor visible when a refresh reports its draft sent', async () => {
    getMessageDrafts.mockResolvedValueOnce([draft('d1', 'approved')]).mockResolvedValue([draft('d1', 'sent')]);
    render(<DraftsTab accounts={[]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Body' }), { target: { value: 'Unsaved text' } });
    await act(async () => { socketMock.handlers.get('messages:draft:sent').forEach(fn => fn()); });
    expect(screen.getByRole('textbox', { name: 'Body' })).toHaveValue('Unsaved text');
    expect(screen.queryByRole('button', { name: 'Sent (1)' })).not.toBeInTheDocument();
  });

  it('keeps sent drafts collapsed, deletable except a tracked opt-out request', async () => {
    getMessageDrafts.mockResolvedValue([draft('d1', 'sent'), draft('d2', 'sent', { generatedBy: 'privacy-optout' })]);
    deleteMessageDraft.mockResolvedValueOnce(null);
    render(<DraftsTab accounts={[]} />);

    const toggle = await screen.findByRole('button', { name: 'Sent (2)' });
    expect(screen.queryByText('Example d1')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText('Kept for Privacy Center tracking')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByText(/The message stays sent/)).toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Delete draft'));
    await waitFor(() => expect(screen.queryByText('Example d1')).not.toBeInTheDocument());
    expect(deleteMessageDraft).toHaveBeenCalledWith('d1');
    expect(screen.getByText('Example d2')).toBeInTheDocument();
  });

  it.each(['sending', 'delivery_unknown'])('offers no Delete while a draft is %s', async (status) => {
    getMessageDrafts.mockResolvedValue([draft('d1', status, { sendAttemptId: 'a1' })]);
    render(<DraftsTab accounts={[]} />);
    expect(await screen.findByText('Example d1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });
});

describe('DraftsTab send later', () => {
  const approved = { id: 'd1', accountId: 'acc1', status: 'approved', sendVia: 'api', subject: 'Example subject', body: 'Example body' };
  const accounts = [{ id: 'acc1', name: 'Example mail', type: 'gmail', canSend: true }];
  const inMinutes = minutes => new Date(Date.now() + minutes * 60_000).toISOString();
  const renderDraft = async (draft = {}, ui = accounts) => {
    getMessageDrafts.mockResolvedValue([{ ...approved, ...draft }]);
    render(<DraftsTab accounts={ui} />);
    await screen.findByText('Example subject');
  };

  it('stages presets with a local preview before saving, then shows, changes and cancels its time', async () => {
    await renderDraft();
    scheduleMessageDraft.mockImplementation(async (_id, sendAt) => ({ ...approved, sendAt }));
    cancelMessageDraftSchedule.mockResolvedValue(approved);

    fireEvent.click(screen.getByRole('button', { name: 'Send later' }));
    const picker = screen.getByRole('form', { name: 'Send later' });
    const saveButton = within(picker).getByRole('button', { name: 'Save time' });
    expect(saveButton).toHaveClass('port-btn-primary');
    expect(within(picker).getByRole('button', { name: 'In 1 hour' })).toHaveClass('port-btn-secondary');
    expect(within(picker).getByRole('button', { name: 'Tomorrow at 8:00 AM' })).toHaveClass('port-btn-secondary');
    expect(within(picker).getByRole('button', { name: 'Close' })).toHaveClass('port-btn-secondary');

    // Presets populate the input and show a live preview without committing yet.
    fireEvent.click(within(picker).getByRole('button', { name: 'In 1 hour' }));
    expect(scheduleMessageDraft).not.toHaveBeenCalled();
    expect(within(picker).getByText(/Will send/)).toBeInTheDocument();

    fireEvent.click(within(picker).getByRole('button', { name: 'Tomorrow at 8:00 AM' }));
    expect(scheduleMessageDraft).not.toHaveBeenCalled();
    const input = within(picker).getByLabelText(/Date and time/);
    expect(input.value).toMatch(/T08:00$/);
    expect(within(picker).getByText(/^tomorrow at 8:00 AM/)).toBeInTheDocument();

    fireEvent.click(saveButton);
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Send later' })).not.toBeInTheDocument());
    expect(screen.getByText(/^tomorrow at 8:00 AM/)).toBeInTheDocument();
    const [id, sendAt] = scheduleMessageDraft.mock.calls[0];
    expect(id).toBe('d1');
    expect([new Date(sendAt).getHours(), new Date(sendAt).getMinutes()]).toEqual([8, 0]);
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();

    // Scheduled bar separates schedule management (Change/Cancel) from Send now.
    const changeButton = screen.getByRole('button', { name: 'Change' });
    const cancelButton = screen.getByRole('button', { name: 'Cancel scheduled send' });
    const sendNowButton = screen.getByRole('button', { name: 'Send now' });
    expect(changeButton).toHaveClass('port-btn-tint');
    expect(cancelButton).toHaveClass('port-btn-secondary');
    expect(changeButton.parentElement).toBe(cancelButton.parentElement);
    expect(sendNowButton.parentElement).not.toBe(changeButton.parentElement);

    fireEvent.click(changeButton);
    const changeInput = screen.getByLabelText(/Date and time/);
    expect(changeInput.value).toMatch(/T08:00$/);
    fireEvent.change(changeInput, { target: { value: '2020-01-01T09:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save time' }));
    expect(screen.getByRole('alert')).toHaveTextContent('in the future');
    expect(scheduleMessageDraft).toHaveBeenCalledTimes(1);
    fireEvent.change(changeInput, { target: { value: '2099-01-02T09:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save time' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Send later' })).not.toBeInTheDocument());
    expect(screen.getByText(/2099.* at 9:30/)).toBeInTheDocument();
    expect(scheduleMessageDraft).toHaveBeenLastCalledWith('d1', new Date(2099, 0, 2, 9, 30).toISOString());

    fireEvent.click(screen.getByRole('button', { name: 'Cancel scheduled send' }));
    expect(await screen.findByRole('button', { name: 'Send' })).toBeEnabled();
    expect(cancelMessageDraftSchedule).toHaveBeenCalledWith('d1');
  });

  it('requires inline confirmation before sending a scheduled draft now', async () => {
    await renderDraft({ sendAt: inMinutes(120) });
    sendMessageDraft.mockResolvedValueOnce({ success: true });

    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(sendMessageDraft).not.toHaveBeenCalled();

    const confirmRow = screen.getByRole('group', { name: 'Confirm sending scheduled draft now' });
    expect(confirmRow).toHaveTextContent(/cannot be recalled/i);
    fireEvent.click(within(confirmRow).getByRole('button', { name: 'Keep scheduled' }));
    expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();
    expect(sendMessageDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    const reopenedRow = screen.getByRole('group', { name: 'Confirm sending scheduled draft now' });
    fireEvent.click(within(reopenedRow).getByRole('button', { name: 'Send now' }));
    expect(await screen.findByRole('button', { name: 'Sent (1)' })).toBeInTheDocument();
    expect(sendMessageDraft).toHaveBeenCalledExactlyOnceWith('d1');
  });

  it('clears an open Send now confirmation when editing, canceling schedule, or requesting delete', async () => {
    await renderDraft({ sendAt: inMinutes(120) });
    cancelMessageDraftSchedule.mockResolvedValueOnce(approved);

    // Cleared when editing starts (and stays closed when edit is cancelled).
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(screen.getByRole('group', { name: 'Confirm sending scheduled draft now' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();

    // Cleared when delete confirmation is requested.
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(screen.getByRole('group', { name: 'Confirm sending scheduled draft now' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Cancel'));

    // Cleared when scheduled send is cancelled.
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(screen.getByRole('group', { name: 'Confirm sending scheduled draft now' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel scheduled send' }));
    await screen.findByRole('button', { name: 'Send' });
    expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();
  });

  it.each([
    ['schedule time changes', (base) => ({ ...base, sendAt: inMinutes(240) })],
    ['body content changes', (base) => ({ ...base, body: 'Edited in another tab' })],
    ['recipients change', (base) => ({ ...base, to: ['other@example.com'] })],
    ['destination changes', (base) => ({
      ...base,
      sendVia: 'bridge',
      destination: { chatId: 'chat-2', chatName: 'Different chat', transport: 'Telegram', accountLabel: 'Work' },
      approvedChatId: 'chat-2',
    })],
    ['approval is invalidated', (base) => ({ ...base, needsDestinationApproval: true })],
    ['draft disappears', () => null],
  ])('invalidates an armed Send now confirmation when a remote refresh %s', async (_reason, mutate) => {
    const initial = {
      ...approved,
      to: ['alice@example.com'],
      sendAt: inMinutes(120),
      updatedAt: '2027-01-01T10:00:00.000Z',
    };
    const next = mutate(initial);
    getMessageDrafts.mockResolvedValueOnce([initial]).mockResolvedValueOnce(next ? [next] : []);
    render(<DraftsTab accounts={accounts} />);
    await screen.findByText('Example subject');

    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(screen.getByRole('group', { name: 'Confirm sending scheduled draft now' })).toBeInTheDocument();

    await act(async () => {
      socketMock.handlers.get('messages:changed').forEach(fn => fn());
    });

    await waitFor(() => {
      expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();
    });
    expect(sendMessageDraft).not.toHaveBeenCalled();
  });

  it('does not resurrect Send now confirmation after a remote withdraw and reapproval to the same schedule', async () => {
    const sendAt = inMinutes(120);
    const initial = { ...approved, sendAt };
    const withdrawn = { ...approved, status: 'draft' };
    getMessageDrafts
      .mockResolvedValueOnce([initial])
      .mockResolvedValueOnce([withdrawn])
      .mockResolvedValueOnce([initial]);
    render(<DraftsTab accounts={accounts} />);
    await screen.findByText('Example subject');

    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(screen.getByRole('group', { name: 'Confirm sending scheduled draft now' })).toBeInTheDocument();

    await act(async () => {
      socketMock.handlers.get('messages:changed').forEach(fn => fn());
    });
    await waitFor(() => {
      expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();
    });

    // Even if another tab re-approves and reschedules to the exact same timestamp, confirmation stays cleared.
    await act(async () => {
      socketMock.handlers.get('messages:changed').forEach(fn => fn());
    });
    expect(await screen.findByRole('button', { name: 'Send now' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Confirm sending scheduled draft now' })).not.toBeInTheDocument();
    expect(sendMessageDraft).not.toHaveBeenCalled();
  });

  it('keeps Send now confirmation armed across unrelated refreshes and sends when the target draft is unchanged', async () => {
    const sendAt = inMinutes(120);
    const target = {
      ...approved,
      to: ['alice@example.com'],
      sendAt,
      updatedAt: '2027-01-01T10:00:00.000Z',
    };
    const other = {
      ...approved,
      id: 'd2',
      status: 'draft',
      subject: 'Unrelated draft',
      body: 'Other body',
    };
    getMessageDrafts
      .mockResolvedValueOnce([target])
      .mockResolvedValueOnce([{ ...target, to: ['alice@example.com'] }, other]);
    sendMessageDraft.mockResolvedValueOnce({ success: true });
    render(<DraftsTab accounts={accounts} />);
    await screen.findByText('Example subject');

    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    const confirmRow = screen.getByRole('group', { name: 'Confirm sending scheduled draft now' });

    await act(async () => {
      socketMock.handlers.get('messages:changed').forEach(fn => fn());
    });
    expect(await screen.findByText('Unrelated draft')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Confirm sending scheduled draft now' })).toBeInTheDocument();

    fireEvent.click(within(confirmRow).getByRole('button', { name: 'Send now' }));
    expect(await screen.findByRole('button', { name: 'Sent (1)' })).toBeInTheDocument();
    expect(sendMessageDraft).toHaveBeenCalledExactlyOnceWith('d1');
  });

  it('shows the current state when a cancel comes too late', async () => {
    await renderDraft({ sendAt: inMinutes(1) });
    cancelMessageDraftSchedule.mockRejectedValueOnce(new Error('This draft has no send time to cancel.'));
    getMessageDrafts.mockResolvedValue([{ ...approved, status: 'sending' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel scheduled send' }));
    expect(await screen.findByText('sending')).toBeInTheDocument();
    expect(screen.queryByText(/^Sends/)).not.toBeInTheDocument();
  });

  it('warns while a scheduled draft is edited that saving cancels the time and withdraws approval', async () => {
    await renderDraft({ sendAt: inMinutes(120) });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByText(/Saving changes cancels this send time and withdraws approval/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();
  });

  it('does not offer Send later when its account cannot send', async () => {
    await renderDraft({}, [{ ...accounts[0], canSend: false }]);
    expect(screen.queryByRole('button', { name: 'Send later' })).not.toBeInTheDocument();
  });

  it.each([
    ['it is not approved', { status: 'draft' }],
    ['its destination needs approval', { needsDestinationApproval: true }],
  ])('shows a disabled Send later control with an approval cue when %s', async (_what, draft) => {
    await renderDraft(draft, accounts);
    const sendLater = screen.getByRole('button', { name: 'Send later' });
    expect(sendLater).toBeDisabled();
    expect(sendLater).toHaveAccessibleDescription(/Approve this draft first/);
    expect(screen.getByText(/Approve this draft first to unlock Send and Send later/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveTextContent('Edit');
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveTextContent('Approve');
    fireEvent.click(sendLater);
    expect(screen.queryByRole('form', { name: 'Send later' })).not.toBeInTheDocument();
  });

  it('shows concise visible labels on approved draft workflow actions', async () => {
    await renderDraft();
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveTextContent('Edit');
    expect(screen.getByRole('button', { name: 'Withdraw approval' })).toHaveTextContent('Withdraw');
    expect(screen.getByRole('button', { name: 'Send' })).toHaveTextContent('Send');
    expect(screen.getByRole('button', { name: 'Send later' })).toHaveTextContent('Send later');
  });

  it('keeps every control that commits to a send or schedule out of the voice index', async () => {
    makeVisible();
    await renderDraft({ sendAt: inMinutes(120) });
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(screen.getByRole('button', { name: 'In 1 hour' })).toBeEnabled();
    const pickerLabels = buildIndex().elements.map(element => element.label);
    expect(pickerLabels).toContain('Refresh drafts');
    for (const name of ['In 1 hour', 'Tomorrow at 8:00 AM', 'Save time', 'Send now']) {
      expect(pickerLabels).not.toContain(name);
    }

    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    const confirmRow = screen.getByRole('group', { name: 'Confirm sending scheduled draft now' });
    expect(within(confirmRow).getByRole('button', { name: 'Send now' })).toBeEnabled();
    const confirmLabels = buildIndex().elements.map(element => element.label);
    expect(confirmLabels).toContain('Refresh drafts');
    expect(confirmLabels).not.toContain('Send now');
    expect(confirmLabels).not.toContain('Keep scheduled');
  });
});
