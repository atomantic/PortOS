import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

// Deferred promise helper for asserting in-flight (disable-while-running) gating.
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const api = vi.hoisted(() => ({
  scanStatus: {
    enabledBrokers: 2,
    caseCounts: { found: 1, confirmed_removed: 1, human_task_queued: 1 },
    dueForRecheck: 1,
  },
  cases: [
    { id: 'c1', brokerId: 'spokeo', brokerName: 'Spokeo', brokerTier: 1, state: 'found', evidence: { match_basis: 'name+location' }, identityEvidence: { sealed: true, listingCount: 1 }, nextRecheckAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' },
    { id: 'c2', brokerId: 'wp', brokerName: 'WhitePages', state: 'confirmed_removed', evidence: {}, updatedAt: '2026-07-02T00:00:00.000Z' },
  ],
  brokers: [{ id: 'spokeo', name: 'Spokeo', tier: 1, source: 'curated', confidence: 'documented', enabled: true, clusterParent: null, optout: {} }],
  digest: {
    total: 3,
    humanTasks: 1,
    blocked: 1,
    verifying: 1,
    items: [
      { caseId: 'h1', brokerId: 'bv', brokerName: 'BeenVerified', state: 'human_task_queued', allowedTransitions: ['submitted', 'not_found', 'human_task_queued'], reason: 'manual_submit_required', channel: 'web_form', playbook: ['Paste the listing URL'], disclosedFields: ['full_name'] },
      { caseId: 'v1', brokerId: 'ip', brokerName: 'Intelius', state: 'verification_pending', allowedTransitions: [], verificationUrl: 'https://intelius.example/confirm?t=1' },
      { caseId: 'b1', brokerId: 'rad', brokerName: 'Radaris', state: 'blocked', allowedTransitions: ['found', 'not_found', 'human_task_queued'], reason: 'antibot_wall', searchUrl: 'https://rad/p/Jane/Doe/' },
    ],
  },
  schedule: { enabled: false, cronExpression: '0 4 * * 0', autoApproveOptOutEmails: false, autoSubmitWebForms: false, nextRun: null },
  runScanDeferred: null,
}));

vi.mock('../../services/apiPrivacy.js', async (importOriginal) => ({
  getPrivacyScanStatus: vi.fn(async () => api.scanStatus),
  getPrivacyBrokerCases: vi.fn(async () => api.cases),
  getPrivacyBrokers: vi.fn(async () => api.brokers),
  getPrivacyOptOutDigest: vi.fn(async () => api.digest),
  getPrivacyOptOutSchedule: vi.fn(async () => api.schedule),
  updatePrivacyOptOutSchedule: vi.fn(async (patch) => ({ ...api.schedule, ...patch })),
  runPrivacyScan: vi.fn(() => (api.runScanDeferred ? api.runScanDeferred.promise : Promise.resolve({ scanned: 1, verdicts: { found: 1 }, skipped: 0 }))),
  runPrivacyOptOut: vi.fn(async () => ({ submitted: [], skipped: 0 })),
  refreshPrivacyBrokers: vi.fn(async () => ({ added: 0, fetched: 0 })),
  recheckPrivacyCase: vi.fn(async () => ({ id: 'c1' })),
  transitionPrivacyCase: vi.fn((await importOriginal()).transitionPrivacyCase),
  getPrivacyCaseEvidence: vi.fn(async (id) => ({ caseId: id, sealed: true, evidence: { listing_urls: ['https://spokeo.example/p/example'] } })),
  erasePrivacyCaseEvidence: vi.fn(async (id) => ({ id, state: 'found', identityEvidence: null })),
  setPrivacyBrokerEnabled: vi.fn(async (id, enabled) => ({ id, name: 'Spokeo', enabled, tier: 1, source: 'curated', confidence: 'documented', clusterParent: null })),
}));

vi.mock('../ui/Toast');

import toast from '../ui/Toast';
import PrivacyBrokersTab from './PrivacyBrokersTab.jsx';
import {
  getPrivacyScanStatus,
  getPrivacyBrokerCases,
  getPrivacyBrokers,
  getPrivacyOptOutDigest,
  getPrivacyOptOutSchedule,
  runPrivacyOptOut,
  refreshPrivacyBrokers,
  getPrivacyCaseEvidence,
  erasePrivacyCaseEvidence,
  transitionPrivacyCase,
  updatePrivacyOptOutSchedule,
  setPrivacyBrokerEnabled,
} from '../../services/apiPrivacy.js';

const renderTab = (props = {}) => render(<MemoryRouter initialEntries={['/privacy/brokers']}><PrivacyBrokersTab {...props} /></MemoryRouter>);

describe('PrivacyBrokersTab', () => {
  it('reports every failed read without exposure counts and keeps run controls disabled', async () => {
    const failure = new Error('Unavailable');
    for (const read of [getPrivacyScanStatus, getPrivacyBrokerCases, getPrivacyBrokers, getPrivacyOptOutDigest, getPrivacyOptOutSchedule]) {
      read.mockRejectedValueOnce(failure);
    }
    renderTab();

    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(5));
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(5);
    expect(screen.queryByText(/brokers enabled|due for re-check|No cases yet|Broker database \(0\)/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Scan now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Run opt-out pass' })).toBeDisabled();
  });

  it('shows successful sections when scan status alone fails', async () => {
    getPrivacyScanStatus.mockRejectedValueOnce(new Error('Unavailable'));
    renderTab();

    expect(await screen.findByText(/Could not load broker scan status/)).toBeInTheDocument();
    expect(screen.getByText('WhitePages')).toBeInTheDocument();
    expect(screen.getByText('Human tasks (3)')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Removed \(1\)/i })).toBeInTheDocument();
    expect(screen.queryByText(/brokers enabled/)).toBeNull();
  });

  it('keeps the case rows when the post-scan refresh fails', async () => {
    renderTab();
    expect(await screen.findByText('WhitePages')).toBeInTheDocument();
    getPrivacyBrokerCases.mockRejectedValueOnce(new Error('Unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Scan now' }));

    expect(await screen.findByText(/Could not load broker cases/)).toBeInTheDocument();
    expect(screen.getByText('WhitePages')).toBeInTheDocument();
    expect(screen.queryByText(/No cases yet/)).toBeNull();
  });

  it('shows the missing send account next action after an opt-out pass', async () => {
    const toast = (await import('../ui/Toast')).default;
    runPrivacyOptOut.mockResolvedValueOnce({ submitted: [], skipped: 1, nextActions: ['Connect a Gmail or Outlook account to send opt-out emails'] });
    renderTab();
    await screen.findByText('Spokeo');
    fireEvent.click(screen.getByRole('button', { name: /Run opt-out pass/i }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Connect a Gmail or Outlook account to send opt-out emails'));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    api.runScanDeferred = null;
  });

  it('warns naming the failed source when only one download failed', async () => {
    const toast = (await import('../ui/Toast')).default;
    refreshPrivacyBrokers.mockResolvedValueOnce({ added: 1, fetched: 1, sources: { badbool: { ok: false, count: 0, error: 'HTTP 503' }, caRegistry: { ok: true, count: 1, error: null } } });
    renderTab();
    await screen.findByText('Spokeo');
    fireEvent.click(screen.getByRole('button', { name: /Refresh broker list/i }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('BADBOOL')));
    expect(toast.success).not.toHaveBeenCalledWith(expect.stringContaining('Broker list refreshed'));
  });

  it('shows the error and no success toast when the refresh is refused (both sources down)', async () => {
    const toast = (await import('../ui/Toast')).default;
    refreshPrivacyBrokers.mockRejectedValueOnce(new Error('Broker list refresh failed: both sources were unreachable'));
    renderTab();
    await screen.findByText('Spokeo');
    fireEvent.click(screen.getByRole('button', { name: /Refresh broker list/i }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Broker list refresh failed: both sources were unreachable'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('confirms a clean refresh with a success toast', async () => {
    const toast = (await import('../ui/Toast')).default;
    refreshPrivacyBrokers.mockResolvedValueOnce({ added: 2, fetched: 3, sources: { badbool: { ok: true, count: 2, error: null }, caRegistry: { ok: true, count: 1, error: null } } });
    renderTab();
    await screen.findByText('Spokeo');
    fireEvent.click(screen.getByRole('button', { name: /Refresh broker list/i }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Broker list refreshed: 2 new (3 fetched)'));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('renders the case board and filters by state', async () => {
    renderTab();
    // Both cases visible initially.
    expect(await screen.findByText('Spokeo')).toBeTruthy();
    expect(screen.getByText('WhitePages')).toBeTruthy();

    // Filter to confirmed_removed — Spokeo (found) drops out.
    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'confirmed_removed' } });
    await waitFor(() => expect(screen.queryByText('Spokeo')).toBeNull());
    expect(screen.getByText('WhitePages')).toBeTruthy();
  });

  it('reveals the open case\'s sealed evidence in the drawer and erases it (#8333)', async () => {
    render(<MemoryRouter initialEntries={['/privacy/brokers?case=c1']}><PrivacyBrokersTab /></MemoryRouter>);
    // The list shows only the non-identifying listing count; the drawer
    // decrypts the links for the one open case.
    const link = await screen.findByRole('link', { name: /spokeo\.example\/p\/example/ });
    expect(link.getAttribute('href')).toBe('https://spokeo.example/p/example');
    expect(getPrivacyCaseEvidence).toHaveBeenCalledWith('c1', { silent: true });
    fireEvent.click(screen.getByRole('button', { name: /erase identity evidence/i }));
    fireEvent.click(screen.getByRole('button', { name: /^erase$/i }));
    await waitFor(() => expect(erasePrivacyCaseEvidence).toHaveBeenCalledWith('c1'));
    await waitFor(() => expect(screen.queryByRole('link', { name: /spokeo\.example\/p\/example/ })).toBeNull());
  });

  it('shows the next step on digest rows with plain labels, and opens the case', async () => {
    renderTab();
    await screen.findByText('BeenVerified');
    expect(screen.getByText('Submit the broker’s opt-out form yourself · Web form')).toBeTruthy();
    expect(screen.queryByText(/manual_submit_required/)).toBeNull();
    expect(screen.getByText('Paste the listing URL')).toBeTruthy();
    expect(screen.getByText('full_name')).toBeTruthy();
    expect(screen.getByRole('link', { name: /open the broker's confirmation link/i }).getAttribute('href')).toBe('https://intelius.example/confirm?t=1');
    fireEvent.click(screen.getByRole('button', { name: 'Open case for BeenVerified' }));
    // The case drawer opens through the `?case=` deep link (unknown ids show the stale-link fallback).
    await screen.findByText(/This case no longer exists/);
  });

  it('counts email drafts waiting in Comms in the opt-out toast', async () => {
    runPrivacyOptOut.mockResolvedValueOnce({ submitted: [{ lane: 'email', draftId: 'd1' }, { lane: 'email', draftId: 'd2' }, { lane: 'web_form' }], skipped: 0 });
    renderTab();
    await screen.findByText('BeenVerified');
    fireEvent.click(screen.getByRole('button', { name: /Run opt-out pass/i }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Opt-out pass: 3 actioned, 0 skipped. 2 email drafts waiting in Comms to send'));
  });

  it('actions a human-task digest item (done → submitted)', async () => {
    transitionPrivacyCase.mockResolvedValueOnce({ id: 'case', state: 'found' });
    renderTab();
    await screen.findByText('BeenVerified');
    fireEvent.click(screen.getByLabelText('Mark done'));
    await waitFor(() => expect(transitionPrivacyCase).toHaveBeenCalledWith('h1', 'submitted', undefined));
  });

  it.each([
    ['refused', () => Promise.resolve(new Response(JSON.stringify({ error: 'Evidence must be verified first' }), { status: 409 })), 'Evidence must be verified first'],
    ['offline', () => Promise.reject(new TypeError('Failed to fetch')), 'Server unreachable — check your connection and try again'],
  ])('shows one actionable toast when a transition is %s', async (_scenario, fetchFailure, message) => {
    const fetch = vi.fn(fetchFailure);
    vi.stubGlobal('fetch', fetch);
    try {
      renderTab();
      await screen.findByText('BeenVerified');
      fireEvent.click(screen.getByLabelText('Mark done'));
      await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(message));
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a blocked digest item offers a manual-check link and transitions to found (not submitted)', async () => {
    transitionPrivacyCase.mockResolvedValueOnce({ id: 'case', state: 'found' });
    renderTab();
    await screen.findByText('Radaris');
    // Manual browser check opens the filled search URL.
    const manualLink = screen.getByLabelText('Check manually in your browser');
    expect(manualLink.getAttribute('href')).toBe('https://rad/p/Jane/Doe/');
    // blocked → submitted is not a legal transition; the positive action is found.
    fireEvent.click(screen.getByLabelText("I'm listed"));
    await waitFor(() => expect(transitionPrivacyCase).toHaveBeenCalledWith('b1', 'found', undefined));
  });

  it('disables both run buttons while a pass is in flight', async () => {
    api.runScanDeferred = deferred();
    renderTab();
    const scanBtn = await screen.findByRole('button', { name: /scan now/i });
    const optOutBtn = screen.getByRole('button', { name: /run opt-out pass/i });
    fireEvent.click(scanBtn);
    await waitFor(() => expect(optOutBtn.disabled).toBe(true));
    expect(scanBtn.disabled).toBe(true);
    // Resolve the pass — buttons re-enable.
    api.runScanDeferred.resolve({ scanned: 1, verdicts: { found: 1 }, skipped: 0 });
    await waitFor(() => expect(optOutBtn.disabled).toBe(false));
  });

  it('enables the recheck schedule via the toggle', async () => {
    renderTab();
    const checkbox = await screen.findByLabelText(/Automatic recheck schedule/i);
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    await waitFor(() => expect(updatePrivacyOptOutSchedule).toHaveBeenCalledWith({ enabled: true }, expect.anything()));
  });

  it('toggles a broker enabled flag from the database list', async () => {
    renderTab();
    // Expand the collapsed broker database section.
    fireEvent.click(await screen.findByText(/Broker database/i));
    const brokerToggle = await screen.findByLabelText('Enable Spokeo');
    fireEvent.click(brokerToggle);
    await waitFor(() => expect(setPrivacyBrokerEnabled).toHaveBeenCalledWith('spokeo', false));
  });

  // ── Purpose-scoped broker consent (#8332) ──
  it('warns which broker purposes are not granted and links to Household', async () => {
    const onManageConsent = vi.fn();
    renderTab({ consentScopes: ['broker_scan', 'pii_vault'], onManageConsent });
    const banner = await screen.findByText(/No active consent for broker opt-out requests for this person/);
    expect(banner.textContent).not.toMatch(/exposure scan/);
    fireEvent.click(screen.getByRole('button', { name: 'Manage consent' }));
    expect(onManageConsent).toHaveBeenCalled();
  });

  it('shows no consent warning until the grants are known', async () => {
    renderTab();
    await screen.findByText('Spokeo');
    expect(screen.queryByText(/No active consent/)).toBeNull();
  });

  it('restates a refused opt-out pass as the missing purpose grant', async () => {
    const toast = (await import('../ui/Toast')).default;
    runPrivacyOptOut.mockRejectedValueOnce(Object.assign(new Error('raw 403'), { code: 'SUBJECT_CONSENT_REQUIRED', status: 403 }));
    renderTab();
    await screen.findByText('Spokeo');
    fireEvent.click(screen.getByRole('button', { name: /Run opt-out pass/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^No active consent for broker opt-out requests/)));
  });
});
