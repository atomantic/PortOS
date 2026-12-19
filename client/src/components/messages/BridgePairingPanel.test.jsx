import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  pairBridgeAccount: vi.fn(),
  cancelBridgePairing: vi.fn(),
  connectBridgeAccount: vi.fn(),
  unpairBridgeAccount: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('../../services/apiMessages.js', () => api);
vi.mock('../ui/Toast', () => ({ default: toast }));

const BridgePairingPanel = (await import('./BridgePairingPanel')).default;

const account = (overrides = {}) => ({
  id: '11111111-1111-1111-1111-111111111111', name: 'Home', type: 'telegram', enabled: true, isBridge: true,
  bridge: { paired: false }, bridgeStatus: { status: 'unpaired' }, ...overrides,
});

const renderPanel = (acct, onAccountChange = vi.fn()) => {
  render(<MemoryRouter><BridgePairingPanel account={acct} onAccountChange={onAccountChange} /></MemoryRouter>);
  return onAccountChange;
};

describe('BridgePairingPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('walks phone, code and password, clearing each value and applying the paired account', async () => {
    const paired = account({ bridge: { paired: true, identity: { name: 'Example Person' } }, bridgeStatus: { status: 'connected' } });
    api.pairBridgeAccount
      .mockResolvedValueOnce({ step: 'code', account: account({ bridgeStatus: { status: 'pairing' } }) })
      .mockResolvedValueOnce({ step: 'password', account: account({ bridgeStatus: { status: 'pairing' } }) })
      .mockResolvedValueOnce({ step: 'done', identity: { name: 'Example Person' }, account: paired });
    const onChange = renderPanel(account());

    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+15551234567' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    const code = await screen.findByLabelText('Login code from Telegram');
    expect(code.value).toBe('');
    fireEvent.change(code, { target: { value: '12345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify code' }));
    fireEvent.change(await screen.findByLabelText('Two-step verification password'), { target: { value: 'example-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(paired));
    expect(api.pairBridgeAccount.mock.calls.map(([, step]) => step)).toEqual([
      { step: 'start', phone: '+15551234567' }, { step: 'code', code: '12345' }, { step: 'password', password: 'example-password' },
    ]);
    expect(toast.success).toHaveBeenCalledWith('Paired as Example Person');
  });

  it.each(['Signal', 'WhatsApp'])('renders the %s link QR locally and finishes pairing without echoing the link', async (label) => {
    const device = account({ type: label.toLowerCase() });
    const paired = { ...device, bridge: { paired: true }, bridgeStatus: { status: 'connected' } };
    api.pairBridgeAccount
      .mockResolvedValueOnce({ step: 'qr', uri: 'example-device-link', account: device })
      .mockResolvedValueOnce({ step: 'done', account: paired });
    const onChange = renderPanel(device);
    fireEvent.click(screen.getByRole('button', { name: `Link ${label}` }));
    expect(await screen.findByRole('img', { name: `${label} linked-device QR code` })).toHaveAttribute('src', expect.stringMatching(/^data:image\/svg/));
    fireEvent.click(screen.getByRole('button', { name: 'Finish linking' }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(paired));
    expect(api.pairBridgeAccount.mock.calls.map(([, step]) => step)).toEqual([{ step: 'qr' }, { step: 'finish' }]);
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('shows the SDK preparing text while the runtime installs', () => {
    renderPanel(account({ bridge: { paired: true }, bridgeStatus: { status: 'installing' } }));
    expect(screen.getByText('Preparing Telegram SDK…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  it('points to the credential setting in place when the API ID is missing', async () => {
    api.pairBridgeAccount.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'TELEGRAM_API_CREDENTIAL_MISSING' }));
    renderPanel(account());
    fireEvent.change(screen.getByLabelText('Phone number'), { target: { value: '+15551234567' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    expect(await screen.findByRole('link', { name: /Settings › Credentials/ })).toHaveAttribute('href', '/settings/credentials');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('offers reconnect and confirmed unpair for a paired account that needs attention', async () => {
    const acct = account({ bridge: { paired: true, identity: { name: 'Example Person', handle: '@example' } }, bridgeStatus: { status: 'error', error: 'Could not reach Telegram. PortOS will retry.' } });
    api.connectBridgeAccount.mockResolvedValueOnce({ ...acct, bridgeStatus: { status: 'connected' } });
    api.unpairBridgeAccount.mockResolvedValueOnce(account());
    const onChange = renderPanel(acct);
    expect(screen.getByText('Could not reach Telegram. PortOS will retry.')).toBeTruthy();
    expect(screen.queryByLabelText('Phone number')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ bridgeStatus: { status: 'connected' } })));
    fireEvent.click(screen.getByRole('button', { name: 'Unpair' }));
    expect(api.unpairBridgeAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle('Unpair account'));
    await waitFor(() => expect(api.unpairBridgeAccount).toHaveBeenCalledWith(acct.id, { silent: true }));
  });
});
