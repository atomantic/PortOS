import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDisclosure } from '../../test/openDisclosure';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiManagedUntrusted.js', () => ({
  getManagedUntrustedCredentials: vi.fn(),
  issueManagedUntrustedCredential: vi.fn(),
  revokeManagedUntrustedCredential: vi.fn(),
}));
vi.mock('../../services/apiApps.js', () => ({ getApps: vi.fn() }));
vi.mock('../../services/apiSystem.js', () => ({ getSettings: vi.fn() }));
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: vi.fn(async () => true) }));
vi.mock('../ui/Toast');

import { getApps } from '../../services/apiApps.js';
import { getSettings } from '../../services/apiSystem.js';
import {
  getManagedUntrustedCredentials,
  issueManagedUntrustedCredential,
  revokeManagedUntrustedCredential,
} from '../../services/apiManagedUntrusted.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import ManagedUntrustedCredentialsCard from './ManagedUntrustedCredentialsCard';

const token = `mu1_${'a'.repeat(64)}`;
const record = { appId: 'example-app', sources: ['social-message', 'social-reply'], actorPresets: ['reply-draft'], repoScan: true, createdAt: 1, expiresAt: Date.UTC(2030, 0, 1) };

beforeEach(() => {
  vi.clearAllMocks();
  getManagedUntrustedCredentials.mockResolvedValue({ credentials: [] });
  getApps.mockResolvedValue([{ id: 'example-app', name: 'Example App' }, { id: 'old', name: 'Old', archived: true }]);
  getSettings.mockResolvedValue({ untrustedContent: { actorPresets: [{ id: 'reply-draft' }] } });
  issueManagedUntrustedCredential.mockResolvedValue({ ...record, credential: token });
  revokeManagedUntrustedCredential.mockResolvedValue({ revoked: true });
});

describe('managed app credentials card', () => {
  it('issues a scoped credential and shows the token once until dismissed', async () => {
    render(<ManagedUntrustedCredentialsCard />);
    expect(screen.getByTestId('managed-untrusted-credentials')).not.toHaveAttribute('open');
    await openDisclosure('Managed app credentials');
    const app = await screen.findByTestId('managed-untrusted-app');
    expect(screen.queryByRole('option', { name: 'Old' })).not.toBeInTheDocument();
    fireEvent.change(app, { target: { value: 'example-app' } });
    fireEvent.click(screen.getByTestId('managed-untrusted-preset-reply-draft'));
    fireEvent.click(screen.getByTestId('managed-untrusted-repo-scan'));
    fireEvent.click(screen.getByTestId('managed-untrusted-issue'));
    await waitFor(() => expect(issueManagedUntrustedCredential).toHaveBeenCalledWith('example-app', {
      sources: ['social-message', 'social-reply'], actorPresets: ['reply-draft'], repoScan: true, ttlDays: 30, expectedCreatedAt: null,
    }));
    expect(await screen.findByTestId('managed-untrusted-token')).toHaveTextContent(token);
    fireEvent.click(screen.getByTestId('managed-untrusted-copy'));
    expect(copyToClipboard).toHaveBeenCalledWith(token, 'Credential copied');
    expect(screen.getByTestId('managed-untrusted-list')).toHaveTextContent('Example App');
    fireEvent.click(screen.getByTestId('managed-untrusted-dismiss'));
    expect(screen.queryByText(token)).not.toBeInTheDocument();
  });

  it('offers presets the policy panel saved after this card loaded, and drops a removed one from the grant', async () => {
    getSettings.mockResolvedValue({ untrustedContent: {} });
    const { rerender } = render(<ManagedUntrustedCredentialsCard savedPresetIds={null} />);
    await openDisclosure('Managed app credentials');
    const app = await screen.findByTestId('managed-untrusted-app');
    expect(screen.getByText(/No saved actor presets/)).toHaveTextContent('select Save');

    rerender(<ManagedUntrustedCredentialsCard savedPresetIds={['reply-draft', 'summary']} />);
    fireEvent.click(await screen.findByTestId('managed-untrusted-preset-reply-draft'));
    fireEvent.click(screen.getByTestId('managed-untrusted-preset-summary'));
    expect(getSettings).toHaveBeenCalledTimes(1);

    rerender(<ManagedUntrustedCredentialsCard savedPresetIds={['summary']} />);
    await waitFor(() => expect(screen.queryByTestId('managed-untrusted-preset-reply-draft')).not.toBeInTheDocument());
    fireEvent.change(app, { target: { value: 'example-app' } });
    fireEvent.click(screen.getByTestId('managed-untrusted-issue'));
    await waitFor(() => expect(issueManagedUntrustedCredential).toHaveBeenCalledWith('example-app', expect.objectContaining({ actorPresets: ['summary'] })));
  });

  it('keeps newer saved presets when the original credential read finishes late', async () => {
    let finish;
    getManagedUntrustedCredentials.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(<ManagedUntrustedCredentialsCard savedPresetIds={null} />);
    await openDisclosure('Managed app credentials');
    rerender(<ManagedUntrustedCredentialsCard savedPresetIds={['summary']} />);
    finish({ credentials: [] });
    await screen.findByTestId('managed-untrusted-list');
    expect(screen.getByTestId('managed-untrusted-preset-summary')).toBeInTheDocument();
    expect(screen.queryByTestId('managed-untrusted-preset-reply-draft')).not.toBeInTheDocument();
  });

  it('revokes only after an inline confirmation and supports Escape dismissal', async () => {
    getManagedUntrustedCredentials.mockResolvedValue({ credentials: [record] });
    render(<ManagedUntrustedCredentialsCard />);
    expect(screen.getByTestId('managed-untrusted-credentials')).not.toHaveAttribute('open');
    await openDisclosure('Managed app credentials');
    fireEvent.click(await screen.findByTestId('managed-untrusted-revoke-example-app'));
    expect(revokeManagedUntrustedCredential).not.toHaveBeenCalled();
    const confirmRow = screen.getByTestId('managed-untrusted-revoke-confirm-example-app');
    expect(confirmRow).toHaveAttribute('role', 'group');
    fireEvent.keyDown(confirmRow, { key: 'Escape' });
    expect(screen.queryByTestId('managed-untrusted-revoke-confirm-example-app')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('managed-untrusted-revoke-example-app'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke' }));
    await waitFor(() => expect(revokeManagedUntrustedCredential).toHaveBeenCalledWith('example-app'));
    await waitFor(() => expect(screen.getByTestId('managed-untrusted-list')).toHaveTextContent('No managed app credentials.'));
  });

  it('prefills active scopes when selecting a credentialed app, resets on an uncredentialed app, and confirms rotation', async () => {
    getApps.mockResolvedValue([
      { id: 'example-app', name: 'Example App' },
      { id: 'other-app', name: 'Other App' },
    ]);
    getManagedUntrustedCredentials.mockResolvedValue({
      credentials: [{
        ...record,
        sources: ['github-pr'],
        actorPresets: ['reply-draft'],
        repoScan: true,
      }],
    });
    render(<ManagedUntrustedCredentialsCard />);
    await openDisclosure('Managed app credentials');
    const app = await screen.findByTestId('managed-untrusted-app');

    fireEvent.change(app, { target: { value: 'example-app' } });
    expect(screen.getByTestId('managed-untrusted-source-github-pr')).toBeChecked();
    expect(screen.getByTestId('managed-untrusted-source-social-message')).not.toBeChecked();
    expect(screen.getByTestId('managed-untrusted-preset-reply-draft')).toBeChecked();
    expect(screen.getByTestId('managed-untrusted-repo-scan')).toBeChecked();

    // Switching to an app without an active credential resets to defaults.
    fireEvent.change(app, { target: { value: 'other-app' } });
    expect(screen.getByTestId('managed-untrusted-source-github-pr')).not.toBeChecked();
    expect(screen.getByTestId('managed-untrusted-source-social-message')).toBeChecked();
    expect(screen.getByTestId('managed-untrusted-preset-reply-draft')).not.toBeChecked();
    expect(screen.getByTestId('managed-untrusted-repo-scan')).not.toBeChecked();

    // Selecting the credentialed app again prefills its scopes and gates rotation behind InlineConfirmRow.
    fireEvent.change(app, { target: { value: 'example-app' } });
    fireEvent.click(screen.getByTestId('managed-untrusted-source-social-message'));
    fireEvent.click(screen.getByTestId('managed-untrusted-repo-scan'));
    fireEvent.click(screen.getByTestId('managed-untrusted-issue'));
    expect(issueManagedUntrustedCredential).not.toHaveBeenCalled();

    const rotateConfirm = screen.getByTestId('managed-untrusted-rotate-confirm');
    expect(rotateConfirm).toHaveTextContent(/stops working immediately/i);
    expect(rotateConfirm).toHaveTextContent(/Added: Social private messages\./);
    expect(rotateConfirm).toHaveTextContent(/Removed: repository scans\./);

    fireEvent.keyDown(rotateConfirm, { key: 'Escape' });
    expect(screen.queryByTestId('managed-untrusted-rotate-confirm')).not.toBeInTheDocument();
    expect(issueManagedUntrustedCredential).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('managed-untrusted-issue'));
    fireEvent.click(screen.getByRole('button', { name: 'Rotate credential' }));
    await waitFor(() => expect(issueManagedUntrustedCredential).toHaveBeenCalledWith('example-app', {
      sources: ['github-pr', 'social-message'], actorPresets: ['reply-draft'], repoScan: false, ttlDays: 30, expectedCreatedAt: 1,
    }));
  });

  it('refreshes and requires rotation confirmation when a stale issue collides with another tab (409)', async () => {
    const tabBRecord = { ...record, sources: ['github-pr'], actorPresets: [], repoScan: false, createdAt: 42 };
    getManagedUntrustedCredentials
      .mockResolvedValueOnce({ credentials: [] })
      .mockResolvedValueOnce({ credentials: [tabBRecord] });
    const conflictError = Object.assign(new Error('A credential for this app already exists. Refresh to review and confirm rotation.'), {
      status: 409,
      code: 'MANAGED_UNTRUSTED_CREDENTIAL_CONFLICT',
    });
    issueManagedUntrustedCredential
      .mockRejectedValueOnce(conflictError)
      .mockResolvedValueOnce({ ...record, createdAt: 43, credential: token });

    render(<ManagedUntrustedCredentialsCard />);
    await openDisclosure('Managed app credentials');
    const app = await screen.findByTestId('managed-untrusted-app');
    fireEvent.change(app, { target: { value: 'example-app' } });
    fireEvent.click(screen.getByTestId('managed-untrusted-issue'));

    await waitFor(() => expect(issueManagedUntrustedCredential).toHaveBeenCalledWith('example-app', {
      sources: ['social-message', 'social-reply'], actorPresets: [], repoScan: false, ttlDays: 30, expectedCreatedAt: null,
    }));
    expect(await screen.findByTestId('managed-untrusted-conflict')).toHaveTextContent(/already exists/i);
    expect(screen.getByTestId('managed-untrusted-list')).toHaveTextContent('Example App');
    expect(screen.getByTestId('managed-untrusted-issue')).toHaveTextContent('Rotate credential');

    // Now submitting opens rotation confirmation against the refreshed credential's createdAt.
    fireEvent.click(screen.getByTestId('managed-untrusted-issue'));
    expect(screen.getByTestId('managed-untrusted-rotate-confirm')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rotate credential' }));
    await waitFor(() => expect(issueManagedUntrustedCredential).toHaveBeenLastCalledWith('example-app', {
      sources: ['social-message', 'social-reply'], actorPresets: [], repoScan: false, ttlDays: 30, expectedCreatedAt: 42,
    }));
    expect(screen.queryByTestId('managed-untrusted-conflict')).not.toBeInTheDocument();
  });

  it('offers a retry when the credential list cannot load', async () => {
    getManagedUntrustedCredentials.mockRejectedValueOnce(new Error('unavailable'));
    render(<ManagedUntrustedCredentialsCard />);
    expect(screen.getByTestId('managed-untrusted-credentials')).not.toHaveAttribute('open');
    await openDisclosure('Managed app credentials');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load managed app credentials.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('managed-untrusted-list')).toBeInTheDocument();
  });
});
