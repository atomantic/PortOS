/**
 * Messages page — feature-gated tab visibility (#30) and the
 * manifest ↔ presentation sync guard (#6365).
 *
 * TABS in Messages.jsx is now derived from the nav manifest's
 * `tabGroup: 'messages'`, so the tab-strip render must filter it through the
 * same instance-feature hook the sidebar uses (`useInstanceFeatures` +
 * `filterNavByFeatures`) or a feature-owned pill shows — and is clickable — even
 * when the instance feature is off. The `feature` field rides through from the
 * manifest entry via `getPageNavTabs`, so the pill and the sidebar gate on one
 * field rather than two.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { expectPageNavTabs } from '../test/pageNavTabAssertions.js';

vi.mock('../components/messages/InboxTab', () => ({ default: () => <div>inbox panel</div> }));
vi.mock('../components/messages/ConfigTab', () => ({ default: ({ accounts, accountsUnavailable }) => <div>config panel {accountsUnavailable ? 'unavailable' : accounts.length}</div> }));
vi.mock('../components/messages/DraftsTab', () => ({ default: () => <div>drafts panel</div> }));
vi.mock('../components/messages/NewslettersTab', () => ({ default: () => <div>newsletters panel</div> }));
vi.mock('../components/messages/SyncTab', () => ({ default: ({ accounts, accountsUnavailable }) => <div>sync panel {accountsUnavailable ? 'unavailable' : accounts.length}</div> }));
vi.mock('../components/messages/IMessageTab', () => ({ default: () => <div>imessage panel</div> }));
vi.mock('../components/messages/SignalTab', () => ({ default: () => <div>signal panel</div> }));
vi.mock('../components/messages/ContactsTab', () => ({ default: () => <div>contacts panel</div> }));

const featureMock = vi.hoisted(() => ({ features: [] }));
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
vi.mock('../services/socket', () => ({ default: socketMock.socket }));

vi.mock('../services/apiMessages.js', () => ({
  getMessageAccounts: vi.fn(() => Promise.resolve([])),
}));
// useInstanceFeatures reads apiAppShell.js directly, not the api barrel (#16562).
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: featureMock.features })),
}));

import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { getMessageAccounts } from '../services/apiMessages.js';
import Messages, { TABS } from './Messages';

beforeEach(() => {
  __resetInstanceFeatureCache();
  featureMock.features = [];
});

afterEach(() => {
  vi.clearAllMocks();
});

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/messages/:tab" element={<Messages />} />
      <Route path="/messages/:tab/:chatKey" element={<Messages />} />
    </Routes>
  </MemoryRouter>,
);

describe('Messages — Comms group gating (iMessage, Signal)', () => {
  // F3: iMessage and Signal joined the Comms group's nav-manifest gate (#40);
  // the tab strip must hide their pills with the group off, as the sidebar does.
  it('hides the iMessage and Signal pills from the tab strip when the comms group is off', async () => {
    featureMock.features = [
      { id: 'imessage', label: 'iMessage', enabled: false },
      { id: 'signal', label: 'Signal', enabled: false },
    ];

    renderAt('/messages/inbox');

    // A non-comms pill stays put as the control.
    expect(await screen.findByRole('link', { name: 'Inbox' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /iMessage/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Signal$/i })).toBeNull();
    const select = screen.getByRole('combobox', { name: 'Messages sections' });
    expect([...select.options].map(option => option.value)).toEqual(['inbox', 'drafts', 'newsletters', 'contacts', 'sync', 'config']);
  });

  it('shows only the Signal pill when iMessage is overridden off and Signal is on', async () => {
    featureMock.features = [
      { id: 'imessage', label: 'iMessage', enabled: false },
      { id: 'signal', label: 'Signal', enabled: true },
    ];

    renderAt('/messages/inbox');

    expect(await screen.findByRole('link', { name: /^Signal$/i })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /iMessage/i })).toBeNull();
  });

  // #30/#40: the feature gates the tab strip and the sidebar, never the
  // <Route> itself, so a direct/bookmarked visit still renders the tab body
  // while the feature is off.
  it('still renders the iMessage panel for a direct/bookmarked link even with the feature off', async () => {
    featureMock.features = [{ id: 'imessage', label: 'iMessage', enabled: false }];

    renderAt('/messages/imessage');

    expect(await screen.findByText('imessage panel')).toBeTruthy();
    const select = screen.getByRole('combobox', { name: 'Messages sections' });
    expect(select).toHaveValue('imessage');
    expect(select.querySelector('option[value="imessage"]')).toBeDisabled();
  });
});

describe('Messages — header account count scope (#30/#35)', () => {
  // The header's "N accounts" reads the generic email-provider account list
  // (Gmail/Outlook/Teams) — it must not render on a bridge tab that has
  // nothing to do with that list, or it reads as a wrong count for the bridge.
  it('does not show the provider-account count or fetch provider accounts on the iMessage tab', async () => {
    renderAt('/messages/imessage');

    await screen.findByText('imessage panel');
    expect(screen.queryByText(/accounts?$/i)).toBeNull();
    expect(getMessageAccounts).not.toHaveBeenCalled();
  });

  it('still shows the provider-account count on tabs that use it (Inbox)', async () => {
    renderAt('/messages/inbox');

    await screen.findByText('inbox panel');
    expect(await screen.findByText('0 accounts')).toBeTruthy();
  });
});

// Messages derives its tab bar from the nav manifest's `tabGroup: 'messages'`
// (#6365) — this pins that TABS stays in sync (id, label, declaration order)
// and that every manifest tab has a presentation entry (icon, plus the
// `fullBleed`/`needsAccounts`/`recordParam` flags) in Messages.jsx, which would
// otherwise only surface as a thrown import-time error.
describe('Messages TABS ↔ nav manifest', () => {
  it('renders the messages tabGroup in page order with a presentation entry each', () => {
    expectPageNavTabs(TABS, [
      'inbox:Inbox', 'drafts:Drafts', 'newsletters:Newsletters', 'imessage:iMessage', 'signal:Signal', 'contacts:Contacts', 'sync:Sync', 'config:Config',
    ]);
  });

  // The gating tests above depend on the manifest, not a local array, carrying
  // `feature` — pin that so a manifest row losing the field fails here rather
  // than silently un-gating a pill.
  it('carries the comms feature ids through from the manifest', () => {
    const byId = Object.fromEntries(TABS.map((tab) => [tab.id, tab.feature]));
    expect(byId.imessage).toBe('imessage');
    expect(byId.signal).toBe('signal');
    expect(byId.inbox).toBeUndefined();
  });
});

it.each([
  ['sync', []], ['sync', [{ id: 'example' }]],
  ['config', []], ['config', [{ id: 'example' }]],
])('forwards unavailable accounts to %s and passes the successful Retry result (%j)', async (tab, accounts) => {
  getMessageAccounts.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(accounts);
  renderAt(`/messages/${tab}`);

  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load message accounts');
  expect(await screen.findByText(`${tab} panel unavailable`)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(`${tab} panel ${accounts.length}`)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

describe('Messages — live account list (#24351)', () => {
  const emitChanged = () => act(async () => { socketMock.handlers.get('messages:changed').forEach((fn) => fn({})); });

  it('refreshes the header count when messages:changed arrives', async () => {
    getMessageAccounts.mockResolvedValueOnce([{ id: 'a' }]);
    renderAt('/messages/inbox');
    expect(await screen.findByText('1 account')).toBeInTheDocument();

    getMessageAccounts.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
    await emitChanged();
    expect(await screen.findByText('2 accounts')).toBeInTheDocument();
  });

  it('keeps the loaded accounts when a live refresh fails', async () => {
    getMessageAccounts.mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }]);
    renderAt('/messages/config');
    expect(await screen.findByText('config panel 2')).toBeInTheDocument();

    getMessageAccounts.mockRejectedValueOnce(new Error('Offline'));
    await emitChanged();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load message accounts');
    expect(getMessageAccounts).toHaveBeenCalledTimes(2);
    expect(screen.getByText('2 accounts')).toBeInTheDocument();
  });

  it('does not subscribe to account changes on a bridge tab', async () => {
    renderAt('/messages/imessage');
    await screen.findByText('imessage panel');
    expect(socketMock.handlers.get('messages:changed')?.size ?? 0).toBe(0);
  });
});
