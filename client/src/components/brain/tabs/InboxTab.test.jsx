import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../../lib/router/index.js';

vi.mock('../../../services/apiBrain.js', () => ({
  getBrainInbox: vi.fn(),
  getBrainInboxEntry: vi.fn(),
  captureBrainThought: vi.fn(),
  resolveBrainReview: vi.fn(),
  fixBrainClassification: vi.fn(),
  retryBrainClassification: vi.fn(),
  updateBrainInboxEntry: vi.fn(),
  deleteBrainInboxEntry: vi.fn(),
  markBrainInboxDone: vi.fn(),
}));

vi.mock('../../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn() },
}));

vi.mock('../../../hooks/useLocalStorageBool.js', () => ({
  useLocalStorageBool: () => [false, vi.fn()],
}));
vi.mock('../../../hooks/useRepoIntake.js', () => ({
  useRepoIntake: () => ({
    repo: null,
    options: { malwareScan: false, learn: false },
    managedApps: [],
    targetAppId: 'portos-default',
    setTargetAppId: vi.fn(),
    studyContext: '',
    setStudyContext: vi.fn(),
    providerOverride: { providerId: '', model: '', effort: '' },
    providers: [],
    activeProviderId: '',
    setProviderOverride: vi.fn(),
    toggle: vi.fn(),
    intakeFor: vi.fn(() => undefined),
  }),
}));

vi.mock('../../ui/Toast');

vi.mock('../VoiceCapture', () => ({ default: () => null }));
vi.mock('../RepoIntakeOptions', () => ({ default: () => null }));

import {
  captureBrainThought,
  getBrainInbox,
  getBrainInboxEntry,
  resolveBrainReview,
  markBrainInboxDone,
  updateBrainInboxEntry,
  deleteBrainInboxEntry,
  fixBrainClassification,
} from '../../../services/apiBrain.js';
import socket from '../../../services/socket';
import toast from '../../ui/Toast';
import InboxTab from './InboxTab';

function LocationProbe() {
  const location = useLocation();
  return <>
    <output data-testid="location-state">{JSON.stringify(location.state || {})}</output>
    <output data-testid="location-path">{location.pathname}</output>
  </>;
}

beforeEach(() => {
  vi.clearAllMocks();
  getBrainInbox.mockResolvedValue({ entries: [], counts: {} });
  captureBrainThought.mockResolvedValue({
    inboxLog: {
      id: 'inbox-url-1',
      capturedText: 'https://example.com',
      status: 'filed',
      capturedAt: '2026-01-01T00:00:00.000Z',
    },
    link: { id: 'link-1' },
    message: 'Saved to Links!',
  });
});

describe('Brain inbox source links', () => {
  const archived = { id: 'older', status: 'filed', archived: true, capturedText: 'Archived capture' };

  it.each([null, archived])('renders a missing notice for a missing or archived capture', async (entry) => {
    if (entry) getBrainInboxEntry.mockResolvedValueOnce(entry);
    else getBrainInboxEntry.mockRejectedValueOnce(Object.assign(new Error('Missing'), { status: 404 }));
    render(<MemoryRouter initialEntries={['/brain/inbox?item=older']}><InboxTab /></MemoryRouter>);
    expect(await screen.findByText('This inbox entry is no longer available.')).toBeVisible();
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
  });

  it('opens and highlights an older Done capture from the exact-entry read', async () => {
    getBrainInboxEntry.mockResolvedValueOnce({
      id: 'older', status: 'done', capturedText: 'Completed capture', capturedAt: '2026-10-10T00:00:00Z',
    });
    render(<MemoryRouter initialEntries={['/brain/inbox?item=older']}><InboxTab /></MemoryRouter>);
    const capture = await screen.findByText('Completed capture');
    const row = capture.closest('[aria-current="true"]');
    await waitFor(() => expect(row).toBeVisible());
    expect(row).toHaveClass('ring-port-accent');
    expect(getBrainInboxEntry).toHaveBeenCalledWith('older', expect.objectContaining({ silent: true }));
  });

  it('keeps a confirmed Inbox mutation when an earlier source-link read resolves', async () => {
    const entry = { id: 'older', status: 'filed', capturedText: 'An older capture', capturedAt: '2026-10-10T00:00:00Z' };
    const read = Promise.withResolvers();
    getBrainInbox.mockResolvedValue({ entries: [entry], counts: {} });
    getBrainInboxEntry.mockReturnValueOnce(read.promise);
    markBrainInboxDone.mockResolvedValueOnce({ ...entry, status: 'done' });
    render(<MemoryRouter initialEntries={['/brain/inbox?item=older']}><InboxTab /></MemoryRouter>);
    fireEvent.click(await screen.findByTitle('Mark as done'));
    await waitFor(() => expect(screen.getByRole('button', { name: /Done \(1\)/ })).toHaveAttribute('aria-expanded', 'true'));
    await act(async () => { read.resolve(entry); });
    expect(document.querySelector('#brain-inbox-done [aria-current="true"]')).toHaveTextContent(entry.capturedText);
    expect(getBrainInboxEntry.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('offers retry after a read failure', async () => {
    getBrainInboxEntry.mockRejectedValueOnce(Object.assign(new Error('Offline'), { status: 503 }));
    getBrainInboxEntry.mockResolvedValueOnce({
      id: 'older', status: 'filed', capturedText: 'Linked capture', capturedAt: '2026-10-10T00:00:00Z',
    });
    render(<MemoryRouter initialEntries={['/brain/inbox?item=older']}><InboxTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Linked capture')).toBeVisible();
  });
});

describe('Brain inbox capture', () => {
  it.each([false, true])('keeps an early capture when deferred history includes it: %s', async (historyIncludesCapture) => {
    let resolveHistory;
    const history = new Promise(resolve => { resolveHistory = resolve; });
    getBrainInbox.mockReturnValue(history);
    const accepted = {
      id: 'example-accepted', capturedText: 'An example thought',
      status: 'filed', capturedAt: '2026-01-01T00:00:00.000Z',
    };
    captureBrainThought.mockResolvedValue({ inboxLog: accepted });
    render(<MemoryRouter><InboxTab /></MemoryRouter>);

    fireEvent.change(screen.getByLabelText('New inbox thought'), { target: { value: accepted.capturedText } });
    fireEvent.click(screen.getByLabelText('Capture thought'));
    await waitFor(() => expect(screen.getByText(accepted.capturedText)).toBeInTheDocument());
    expect(screen.getByText('Loading inbox history')).toBeInTheDocument();
    expect(captureBrainThought.mock.calls[0].slice(1, 3)).toEqual([undefined, undefined]);

    await act(async () => { resolveHistory({ entries: historyIncludesCapture ? [accepted] : [], counts: { filed: historyIncludesCapture ? 1 : 0 } }); });
    await waitFor(() => expect(screen.queryByText('Loading inbox history')).toBeNull());
    expect(screen.getAllByText(accepted.capturedText)).toHaveLength(1);
  });

  it.each([false, true])('shows the classified record when its capture acknowledgement arrives last: %s', async (acknowledgementLast) => {
    const accepted = {
      id: 'example-classified', capturedText: 'A thought to classify',
      status: 'classifying', capturedAt: '2026-01-01T00:00:00.000Z',
    };
    let acknowledge;
    captureBrainThought.mockReturnValue(new Promise(resolve => { acknowledge = resolve; }));
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByText('Loading inbox history')).toBeNull());

    fireEvent.change(screen.getByLabelText('New inbox thought'), { target: { value: accepted.capturedText } });
    fireEvent.click(screen.getByLabelText('Capture thought'));
    expect(screen.getByText('AI is classifying this thought...')).toBeInTheDocument();
    if (!acknowledgementLast) {
      await act(async () => { acknowledge({ inboxLog: accepted }); });
    }

    getBrainInbox.mockResolvedValue({
      entries: [{ ...accepted, status: 'filed', filed: { destination: 'ideas', destinationId: 'example-idea' } }],
      counts: { filed: 1 },
    });
    const classified = socket.on.mock.calls.find(([event]) => event === 'brain:classified')[1];
    await act(async () => { await classified({ status: 'filed', destination: 'ideas' }); });
    await screen.findByTitle('View in Ideas');
    if (acknowledgementLast) {
      await act(async () => { acknowledge({ inboxLog: accepted }); });
    }

    await waitFor(() => expect(screen.queryByText('AI is classifying this thought...')).toBeNull());
    expect(screen.getAllByText(accepted.capturedText)).toHaveLength(1);
    expect(screen.getByTitle('View in Ideas')).toBeInTheDocument();
  });

  it('shows the filed result after manually routing a capture that needed review', async () => {
    const accepted = {
      id: 'example-review', capturedText: 'A thought to review',
      status: 'needs_review', capturedAt: '2026-01-01T00:00:00.000Z',
    };
    captureBrainThought.mockResolvedValue({ inboxLog: accepted });
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('New inbox thought'), { target: { value: accepted.capturedText } });
    fireEvent.click(screen.getByLabelText('Capture thought'));
    const route = await screen.findByTitle('Route to Ideas');

    const filed = { ...accepted, status: 'filed', filed: { destination: 'ideas', destinationId: 'example-idea' } };
    getBrainInbox.mockResolvedValue({ entries: [filed], counts: { filed: 1 } });
    resolveBrainReview.mockResolvedValue({ inboxLog: filed });
    fireEvent.click(route);

    await screen.findByTitle('View in Ideas');
    expect(screen.queryByTitle('Route to Ideas')).toBeNull();
    expect(screen.getAllByText(accepted.capturedText)).toHaveLength(1);
  });

  it('keeps capture usable after history fails without claiming it is still loading', async () => {
    getBrainInbox.mockRejectedValue(new Error('Example history could not load'));
    const accepted = {
      id: 'example-after-history-error', capturedText: 'A thought after a history failure',
      status: 'filed', capturedAt: '2026-01-01T00:00:00.000Z',
    };
    captureBrainThought.mockResolvedValue({ inboxLog: accepted });
    render(<MemoryRouter><InboxTab /></MemoryRouter>);

    expect(await screen.findByRole('alert')).toHaveTextContent('Example history could not load');
    expect(screen.getByRole('button', { name: 'Retry loading' })).toBeEnabled();
    expect(screen.queryByText('Inbox history is loading. You can capture thoughts above.')).toBeNull();
    expect(screen.queryByText('Loading inbox history')).toBeNull();
    fireEvent.change(screen.getByLabelText('New inbox thought'), { target: { value: accepted.capturedText } });
    fireEvent.click(screen.getByLabelText('Capture thought'));
    await waitFor(() => expect(screen.getByText(accepted.capturedText)).toBeInTheDocument());
  });

  it('sends an optional note when a URL is filed to Links', async () => {
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    const input = await screen.findByLabelText('New inbox thought');

    fireEvent.change(input, {
      target: { value: 'https://example.com' },
    });
    fireEvent.change(screen.getByLabelText(/Why are you saving this link/i), {
      target: { value: '  Share this with the team  ' },
    });
    fireEvent.click(screen.getByLabelText('Capture thought'));

    await waitFor(() => expect(captureBrainThought).toHaveBeenCalled());
    expect(captureBrainThought.mock.calls[0][3]).toMatchObject({
      note: 'Share this with the team',
    });
  });

  it('carries the Brain provider and model into the creative Catalog handoff', async () => {
    getBrainInbox.mockResolvedValue({
      entries: [{
        id: 'inbox-creative-1',
        capturedText: 'A captured story fragment.',
        creative: true,
        status: 'filed',
        capturedAt: '2026-01-01T00:00:00.000Z',
      }],
      counts: {},
    });

    render(
      <MemoryRouter>
        <InboxTab settings={{ defaultProvider: 'ollama', defaultModel: 'example-model' }} />
        <LocationProbe />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Send to Catalog' })).toBeTruthy());
    const sendButton = screen.getByRole('button', { name: 'Send to Catalog' });
    expect(sendButton.className).toContain('pointer-coarse:min-h-11');
    expect(sendButton.className).toContain('pointer-coarse:px-4');
    fireEvent.click(sendButton);

    await waitFor(() => expect(JSON.parse(screen.getByTestId('location-state').textContent)).toMatchObject({
      prefill: expect.objectContaining({
        providerOverride: 'ollama',
        modelOverride: 'example-model',
      }),
    }));
  });

  it.each([
    ['memories', 'View in Memory', '/brain/memory/memories/a%2Fb'],
    ['people', 'View in Memory', '/brain/memory/people/a%2Fb'],
    ['ideas', 'View in Ideas', '/brain/ideas/ideas/a%2Fb'],
  ])('View on a filed %s entry opens the record route', async (destination, title, path) => {
    getBrainInbox.mockResolvedValue({
      entries: [{ id: 'e1', capturedText: 'Filed row', status: 'filed', capturedAt: '2026-01-01T00:00:00.000Z', filed: { destination, destinationId: 'a/b' } }],
      counts: {},
    });
    render(<MemoryRouter><InboxTab /><LocationProbe /></MemoryRouter>);
    fireEvent.click(await screen.findByTitle(title));
    await waitFor(() => expect(screen.getByTestId('location-path').textContent).toBe(path));
  });

  describe('rejected capture recovery', () => {
    const deferred = () => {
      let resolve; let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    it('keeps the rejected text until an explicit Retry, without touching the next draft', async () => {
      const first = deferred();
      captureBrainThought.mockReturnValueOnce(first.promise);
      render(<MemoryRouter><InboxTab /></MemoryRouter>);
      const input = await screen.findByLabelText('New inbox thought');

      fireEvent.change(input, { target: { value: 'invented thought A' } });
      fireEvent.click(screen.getByLabelText('Capture thought'));
      await waitFor(() => expect(input.value).toBe(''));
      // The next draft is typed while A is still pending.
      fireEvent.change(input, { target: { value: 'invented thought B' } });

      first.reject(new Error('Server said no'));
      const row = await screen.findByRole('group', { name: 'Not saved capture' });
      expect(row.textContent).toContain('invented thought A');
      expect(row.textContent).toContain('Server said no');
      expect(input.value).toBe('invented thought B');
      expect(captureBrainThought).toHaveBeenCalledTimes(1);

      // Editing the failed row leaves the composer alone; Retry sends the edit once.
      fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
      fireEvent.change(screen.getByLabelText('Edit unsaved capture'), { target: { value: 'invented thought A, fixed' } });
      // Closing the editor keeps the edit.
      fireEvent.click(screen.getByRole('button', { name: /Done editing/ }));
      expect(screen.getByRole('group', { name: 'Not saved capture' }).textContent).toContain('invented thought A, fixed');
      fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
      fireEvent.click(screen.getByRole('button', { name: /Retry|Retrying/ }));

      await waitFor(() => expect(screen.queryByRole('group', { name: 'Not saved capture' })).toBeNull());
      expect(captureBrainThought).toHaveBeenCalledTimes(2);
      expect(captureBrainThought.mock.calls[1][0]).toBe('invented thought A, fixed');
      expect(input.value).toBe('invented thought B');
    });

    it('lets the user discard a failed capture and keeps it on a second failure', async () => {
      captureBrainThought.mockRejectedValue(new Error('Still down'));
      render(<MemoryRouter><InboxTab /></MemoryRouter>);
      const input = await screen.findByLabelText('New inbox thought');
      fireEvent.change(input, { target: { value: 'invented thought C' } });
      fireEvent.click(screen.getByLabelText('Capture thought'));
      await screen.findByRole('group', { name: 'Not saved capture' });

      fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
      await waitFor(() => expect(captureBrainThought).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByRole('button', { name: /Retry/ }).disabled).toBe(false));
      expect(screen.getAllByRole('group', { name: 'Not saved capture' })).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: /Discard/ }));
      expect(screen.queryByRole('group', { name: 'Not saved capture' })).toBeNull();
      expect(captureBrainThought).toHaveBeenCalledTimes(2);
    });
  });
});


describe('Brain inbox loaded history updates', () => {
  const older = { id: 'older', capturedText: 'Older review thought', status: 'needs_review', capturedAt: '2026-01-01T00:00:00Z' };
  const newer = Array.from({ length: 50 }, (_, i) => ({ id: `newer-${i}`, capturedText: `Newer thought ${i}`, status: 'filed', capturedAt: '2026-02-01T00:00:00Z' }));
  async function loadHistory() {
    getBrainInbox.mockImplementation(({ cursor }) => Promise.resolve({
      items: cursor ? [older] : newer, total: 51, nextCursor: cursor ? null : 'older-page', counts: { needs_review: 1, filed: 50 },
    }));
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByText(older.capturedText);
  }

  it.each(['done', 'edit', 'resolve'])('applies an older row %s response while preserving loaded history', async action => {
    await loadHistory();
    const row = screen.getByText(older.capturedText).closest('.bg-port-card');
    if (action === 'done') {
      markBrainInboxDone.mockResolvedValue({ ...older, status: 'done' });
      fireEvent.click(within(row).getByTitle('Mark as done without filing'));
      await screen.findByText('Done (1)');
      expect(screen.queryByTitle('Route to Ideas')).toBeNull();
    } else if (action === 'edit') {
      updateBrainInboxEntry.mockResolvedValue({ ...older, capturedText: 'Edited older thought' });
      fireEvent.click(within(row).getByTitle('Edit text'));
      fireEvent.change(within(row).getByRole('textbox'), { target: { value: 'Edited older thought' } });
      fireEvent.click(within(row).getByTitle('Save changes'));
      await screen.findByText('Edited older thought');
      expect(screen.queryByText(older.capturedText)).toBeNull();
    } else {
      resolveBrainReview.mockResolvedValue({ inboxLog: { ...older, status: 'filed', filed: { destination: 'ideas', destinationId: 'idea' } } });
      fireEvent.click(within(row).getByTitle('Route to Ideas'));
      await screen.findByTitle('View in Ideas');
      expect(screen.queryByTitle('Route to Ideas')).toBeNull();
    }
    expect(screen.getByText('Newer thought 49')).toBeInTheDocument();
    await waitFor(() => expect(getBrainInbox.mock.calls.length).toBeGreaterThan(2));
  });

  it('targets loaded classification rows, retains failed rows, and reconciles new captures and counts', async () => {
    await loadHistory();
    const classified = socket.on.mock.calls.find(([event]) => event === 'brain:classified')[1];
    getBrainInboxEntry.mockRejectedValueOnce(new Error('Targeted read failed'));
    await act(async () => classified({ entryId: older.id, status: 'filed' }));
    expect(screen.getByText(older.capturedText)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('Targeted read failed');
    expect(toast.success).not.toHaveBeenCalled();

    const arrival = { ...newer[0], id: 'arrival', capturedText: 'New arrival' };
    getBrainInbox.mockResolvedValue({ items: [arrival, ...newer], total: 52, counts: { filed: 52 }, nextCursor: 'older-page' });
    getBrainInboxEntry.mockResolvedValue({
      ...older, capturedText: 'Classified older thought', status: 'filed',
      classification: { destination: 'ideas', title: 'Example filed title' },
    });
    await act(async () => classified({ entryId: older.id, status: 'filed', destination: 'ideas' }));
    await screen.findByText('Classified older thought');
    // The frame carries no title; the toast names the capture from the authenticated read.
    expect(toast.success).toHaveBeenCalledWith('Classified as ideas: Example filed title');
    await screen.findByText('New arrival');
    expect(screen.getByText('Newer thought 49')).toBeInTheDocument();
    expect(screen.getByText('52')).toBeInTheDocument();
    await act(async () => classified({ entryId: 'not-loaded', status: 'needs_review' }));
    expect(getBrainInboxEntry).toHaveBeenCalledTimes(2);
  });

  it('says why a classified capture waits for review', async () => {
    await loadHistory();
    const classified = socket.on.mock.calls.find(([event]) => event === 'brain:classified')[1];
    const lastToast = () => toast.mock.calls.at(-1)[0];

    await act(async () => classified({ entryId: 'not-loaded', status: 'needs_review', confidence: 0.72, destination: 'projects', secondOpinion: 'ideas' }));
    expect(lastToast()).toBe('Second opinion differs (Projects vs Ideas) — needs review');

    await act(async () => classified({ entryId: 'not-loaded', status: 'needs_review', destination: 'people', dryRun: true }));
    expect(lastToast()).toBe('Suggested People — confirm to file');

    await act(async () => classified({ entryId: 'not-loaded', status: 'needs_review', confidence: 0.41 }));
    expect(lastToast()).toBe('Low confidence (41%) — needs review');
  });

  it('provides 44px coarse pointer minimum targets on Filed and Done toggles', async () => {
    getBrainInbox.mockResolvedValue({
      entries: [
        {
          id: 'inbox-filed-1',
          capturedText: 'A filed note.',
          status: 'filed',
          capturedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'inbox-done-1',
          capturedText: 'A done note.',
          status: 'done',
          capturedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      counts: { filed: 1, done: 1 },
    });

    render(<MemoryRouter><InboxTab /></MemoryRouter>);

    const filedToggle = await screen.findByRole('button', { name: /^Filed \(\d+\)$/ });
    expect(filedToggle.className).toContain('pointer-coarse:min-h-11');
    expect(filedToggle.className).toContain('inline-flex');

    const doneToggle = await screen.findByRole('button', { name: /^Done \(\d+\)$/ });
    expect(doneToggle.className).toContain('pointer-coarse:min-h-11');
    expect(doneToggle.className).toContain('inline-flex');
  });

  it('drops superseded targeted reads after a mutation or deletion', async () => {
    await loadHistory();
    const classified = socket.on.mock.calls.find(([event]) => event === 'brain:classified')[1];
    let finish;
    getBrainInboxEntry.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    let reading;
    act(() => { reading = classified({ entryId: older.id, status: 'filed' }); });
    updateBrainInboxEntry.mockResolvedValue({ ...older, capturedText: 'Latest edit' });
    const row = screen.getByText(older.capturedText).closest('.bg-port-card');
    fireEvent.click(within(row).getByTitle('Edit text'));
    fireEvent.change(within(row).getByRole('textbox'), { target: { value: 'Latest edit' } });
    fireEvent.click(within(row).getByTitle('Save changes'));
    await screen.findByText('Latest edit');
    await act(async () => { finish({ ...older, capturedText: 'Stale classification' }); await reading; });
    expect(screen.queryByText('Stale classification')).toBeNull();

    act(() => { reading = classified({ entryId: older.id, status: 'filed' }); });
    deleteBrainInboxEntry.mockResolvedValue({ success: true });
    fireEvent.click(within(screen.getByText('Latest edit').closest('.bg-port-card')).getByTitle('Delete entry'));
    fireEvent.click(screen.getByTitle('Confirm delete'));
    await waitFor(() => expect(screen.queryByText('Latest edit')).toBeNull());
    await act(async () => { finish(older); await reading; });
    expect(screen.queryByText(older.capturedText)).toBeNull();
  });
});

describe('Brain inbox row actions', () => {
  const base = { capturedAt: '2026-01-01T00:00:00.000Z' };
  const filedA = { ...base, id: 'row-a', capturedText: 'Row A', status: 'filed', filed: { destination: 'ideas', destinationId: 'a' } };
  const filedB = { ...base, id: 'row-b', capturedText: 'Row B', status: 'filed', filed: { destination: 'people', destinationId: 'b' } };
  const rowOf = (text) => screen.getByText(text).closest('.bg-port-card');

  it('sends one mutation for a double-clicked row action', async () => {
    const pending = Promise.withResolvers();
    getBrainInbox.mockResolvedValue({ entries: [filedA], counts: { filed: 1 } });
    markBrainInboxDone.mockReturnValue(pending.promise);
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    const done = await screen.findByTitle('Mark as done');
    fireEvent.click(done);
    fireEvent.click(done);
    expect(markBrainInboxDone).toHaveBeenCalledTimes(1);
    expect(done).toBeDisabled();
    await act(async () => { pending.resolve({ ...filedA, status: 'done' }); });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Marked as done'));
    await act(async () => {});
  });

  it('does not submit another row\'s destination after switching Fix rows', async () => {
    getBrainInbox.mockResolvedValue({ entries: [filedA, filedB], counts: { filed: 2 } });
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    await screen.findByText('Row A');
    fireEvent.click(within(rowOf('Row A')).getByTitle('Fix/move to different destination'));
    // "people" is a valid choice for A but filtered out of B's own <select>.
    fireEvent.change(within(rowOf('Row A')).getByLabelText('Fix destination'), { target: { value: 'people' } });
    fireEvent.click(within(rowOf('Row B')).getByTitle('Fix/move to different destination'));
    expect(within(rowOf('Row B')).getByLabelText('Fix destination')).toHaveValue('');
    fireEvent.click(within(rowOf('Row B')).getByTitle('Move to selected destination'));
    expect(fixBrainClassification).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Select a destination');
    await act(async () => {});
  });

  it('shows server totals in the Filed and Done headers once history is paginated', async () => {
    getBrainInbox.mockResolvedValue({
      entries: [filedA, { ...filedB, status: 'done' }],
      counts: { filed: 51, corrected: 1, done: 7 },
    });
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Filed (52)' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Done (7)' })).toBeVisible();
  });

  it('keeps 44px touch targets on Error Retry and Done View', async () => {
    getBrainInbox.mockResolvedValue({
      entries: [
        { ...base, id: 'err', capturedText: 'Broken', status: 'error', error: { message: 'boom' } },
        { ...filedB, status: 'done' },
      ],
      counts: { error: 1, done: 1 },
    });
    render(<MemoryRouter><InboxTab /></MemoryRouter>);
    const retry = await screen.findByTitle('Retry AI classification');
    expect(retry.className).toContain('min-h-[44px]');
    fireEvent.click(screen.getByRole('button', { name: /^Done \(/ }));
    expect(within(rowOf('Row B')).getByTitle('View in Memory').className).toContain('min-h-[44px]');
  });
});
