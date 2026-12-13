import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { checkContactsSetup, clearContactsCache, getContactsStatus, importContactToTribe, suggestTribeFromContacts } from '../../services/apiContacts.js';
import ContactsTab from './ContactsTab';

vi.mock('../../services/apiContacts.js', async (importOriginal) => ({
  ...(await importOriginal()),
  checkContactsSetup: vi.fn(),
  clearContactsCache: vi.fn(),
  getContactsStatus: vi.fn(),
  importContactToTribe: vi.fn(),
  suggestTribeFromContacts: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

it('renders the shared grant steps when the Contacts setup check is blocked', async () => {
  const path = '/example/bin/node';
  getContactsStatus.mockResolvedValueOnce({ state: {} });
  checkContactsSetup.mockResolvedValueOnce({
    ok: false,
    error: 'Contacts access denied',
    fullDiskAccessRequired: true,
    fullDiskAccess: {
      launchedBy: 'launchd',
      paths: [path],
      settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    },
  }).mockResolvedValueOnce({ ok: true });
  render(<MemoryRouter><ContactsTab /></MemoryRouter>);

  fireEvent.click(await screen.findByRole('button', { name: /Check setup/i }));
  expect(await screen.findByText(path)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Recheck' }));
  expect(await screen.findByText('Setup OK')).toBeInTheDocument();
});

it.each([false, true])('retries unread Contacts status (has a cache: %s)', async (hasCache) => {
  const cache = hasCache ? { contactCount: 37, sourceCount: 2, syncedAt: '2026-01-01T00:00:00Z' } : null;
  getContactsStatus.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ cache, state: {} });
  render(<MemoryRouter><ContactsTab /></MemoryRouter>);

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Contacts status');
  expect(screen.getByText('Contacts').nextElementSibling).toHaveTextContent('—');
  expect(screen.queryByText('Never')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(hasCache ? '37' : 'Never')).toBeInTheDocument();
  expect(screen.getByText('Contacts').nextElementSibling).toHaveTextContent(hasCache ? '37' : '0');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('removes only the imported suggestion even when multiple suggestions share a name without IDs or handles', async () => {
  getContactsStatus.mockResolvedValueOnce({ cache: { contactCount: 2, sourceCount: 1 }, state: {} });
  suggestTribeFromContacts.mockResolvedValueOnce({
    suggestions: [
      { displayName: 'Example Person', organization: 'Org A', phones: [], emails: [] },
      { displayName: 'Example Person', organization: 'Org B', phones: [], emails: [] },
    ],
  });
  importContactToTribe.mockResolvedValueOnce({
    created: true,
    person: { name: 'Example Person' },
  });

  render(<MemoryRouter><ContactsTab /></MemoryRouter>);

  fireEvent.click(await screen.findByRole('button', { name: 'Load suggestions' }));
  expect(await screen.findByText('Org A')).toBeInTheDocument();
  expect(screen.getByText('Org B')).toBeInTheDocument();

  fireEvent.click(screen.getAllByRole('button', { name: 'Add to Tribe' })[0]);

  await waitFor(() => expect(screen.queryByText('Org A')).not.toBeInTheDocument());
  expect(screen.getByText('Org B')).toBeInTheDocument();
});

it('clears the cached contacts after an inline confirm and reloads the status', async () => {
  getContactsStatus
    .mockResolvedValueOnce({ cache: { contactCount: 5, sourceCount: 1, syncedAt: '2026-01-01T00:00:00Z' }, state: {} })
    .mockResolvedValueOnce({ cache: null, state: {} });
  clearContactsCache.mockResolvedValueOnce({ ok: true, cleared: true });
  render(<MemoryRouter><ContactsTab /></MemoryRouter>);

  fireEvent.click(await screen.findByRole('button', { name: 'Clear cached contacts' }));
  expect(clearContactsCache).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clear' }));

  await waitFor(() => expect(clearContactsCache).toHaveBeenCalledWith({ silent: true }));
  await waitFor(() => expect(getContactsStatus).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(/conversation titles resolve at read time/)).toBeInTheDocument();
  expect(screen.getByText('Contacts').nextElementSibling).toHaveTextContent('0');
});

it('says "No suggestions" after a successful empty load but not after a failed one', async () => {
  getContactsStatus.mockResolvedValue({ cache: { contactCount: 2 }, state: {} });
  suggestTribeFromContacts.mockResolvedValueOnce({ suggestions: [] }).mockRejectedValueOnce(new Error('Offline'));
  render(<MemoryRouter><ContactsTab /></MemoryRouter>);

  fireEvent.click(await screen.findByRole('button', { name: 'Load suggestions' }));
  expect(await screen.findByText('No suggestions')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Load suggestions' }));
  await waitFor(() => expect(screen.queryByText('No suggestions')).not.toBeInTheDocument());
});

it('treats a fetched empty cache (0 contacts) differently from a failed status read', async () => {
  getContactsStatus.mockResolvedValueOnce({ cache: { contactCount: 0, sourceCount: 0, syncedAt: null }, state: {} });
  const { unmount } = render(<MemoryRouter><ContactsTab /></MemoryRouter>);

  // Fetched-and-empty: a real 0, an actionable hint, and Clear stays available.
  expect(await screen.findByText(/conversation titles resolve at read time/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Clear cached contacts' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Preview matches' })).toBeDisabled();
  unmount();

  getContactsStatus.mockRejectedValueOnce(new Error('Status unavailable'));
  render(<MemoryRouter><ContactsTab /></MemoryRouter>);
  expect(await screen.findByText(/Could not load Contacts status/)).toBeInTheDocument();
  expect(screen.queryByText(/conversation titles resolve at read time/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Clear cached contacts' })).toBeDisabled();
});

it('disables sync while a clear is in flight', async () => {
  getContactsStatus.mockResolvedValue({ cache: { contactCount: 5 }, state: {} });
  let finish;
  clearContactsCache.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  render(<MemoryRouter><ContactsTab /></MemoryRouter>);

  fireEvent.click(await screen.findByRole('button', { name: 'Clear cached contacts' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clear' }));
  await waitFor(() => expect(screen.getByRole('button', { name: /Sync Contacts now/ })).toBeDisabled());
  finish({ ok: true });
  await waitFor(() => expect(screen.getByRole('button', { name: /Sync Contacts now/ })).toBeEnabled());
});
