import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceLipSyncDriverSelector from './VoiceLipSyncDriverSelector.jsx';
import { fetchCallableRuntime, installCallableRuntime, removeCallableRuntime } from '../../services/apiVoiceAvatar.js';
import { supportsCallableBrowser } from '../../services/voiceRigCallablePolicy.js';
import { reloadVoiceRigCallable } from '../../services/voiceRigAudio.js';

vi.mock('../../services/apiVoiceAvatar.js', () => ({
  fetchCallableRuntime: vi.fn(),
  installCallableRuntime: vi.fn(),
  removeCallableRuntime: vi.fn(),
}));
vi.mock('../../services/voiceRigAudio.js', () => ({ reloadVoiceRigCallable: vi.fn() }));
vi.mock('../../services/voiceRigCallablePolicy.js', () => ({ supportsCallableBrowser: vi.fn() }));
beforeEach(() => { vi.resetAllMocks(); supportsCallableBrowser.mockReturnValue(true); });

it('shows a checking status without an install button while runtime status is in flight, then installs only after an explicit click', async () => {
  const onChange = vi.fn();
  let resolveStatus;
  fetchCallableRuntime.mockReturnValue(new Promise(resolve => { resolveStatus = resolve; }));
  installCallableRuntime.mockResolvedValue({ available: true, installed: true, version: '0.9.0' });

  const { rerender } = render(<VoiceLipSyncDriverSelector value="baseline" onChange={onChange} />);
  expect(fetchCallableRuntime).not.toHaveBeenCalled();
  expect(installCallableRuntime).not.toHaveBeenCalled();
  expect(screen.getByRole('option', { name: 'Standard (default)' })).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Mouth movement'), { target: { value: 'callable-tiny' } });
  expect(onChange).toHaveBeenCalledWith('callable-tiny');

  rerender(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={onChange} />);
  expect(screen.getByRole('status')).toHaveTextContent(/Checking enhanced mouth movement runtime/);
  expect(screen.queryByRole('button', { name: /Install/i })).toBeNull();
  expect(installCallableRuntime).not.toHaveBeenCalled();

  resolveStatus({ available: true, installed: false, version: '0.9.0' });
  const installButton = await screen.findByRole('button', { name: /Install enhanced model/ });
  expect(fetchCallableRuntime).toHaveBeenCalledOnce();
  expect(installCallableRuntime).not.toHaveBeenCalled();

  fireEvent.click(installButton);
  await screen.findByText(/Installed and verified · v0\.9\.0/);
  expect(installCallableRuntime).toHaveBeenCalledOnce();
  expect(reloadVoiceRigCallable).toHaveBeenCalledOnce();
});

it('hides the install button and shows a retry check button when status check fails', async () => {
  fetchCallableRuntime
    .mockRejectedValueOnce(new Error('Server unreachable'))
    .mockResolvedValueOnce({ available: true, installed: false, version: '0.9.0' });

  render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={vi.fn()} />);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Server unreachable.');
  expect(alert).toHaveTextContent('Standard mouth movement remains available.');
  expect(screen.queryByRole('button', { name: /Install/i })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Retry check' }));
  await screen.findByRole('button', { name: /Install enhanced model/ });
  expect(fetchCallableRuntime).toHaveBeenCalledTimes(2);
});

it('surfaces the specific server error on install failure alongside fallback reassurance and allows retry', async () => {
  fetchCallableRuntime.mockResolvedValue({ available: true, installed: false, version: '0.9.0' });
  installCallableRuntime
    .mockRejectedValueOnce(new Error('Callable Tiny download integrity check failed'))
    .mockResolvedValueOnce({ available: true, installed: true, version: '0.9.0' });

  render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: /Install enhanced model/ }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Callable Tiny download integrity check failed.');
  expect(alert).toHaveTextContent('Standard mouth movement remains available.');
  expect(reloadVoiceRigCallable).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: /Install enhanced model/ }));
  await screen.findByText(/Installed and verified · v0\.9\.0/);
  expect(installCallableRuntime).toHaveBeenCalledTimes(2);
  expect(reloadVoiceRigCallable).toHaveBeenCalledOnce();
});

it('exposes verify/repair and confirmed removal controls when installed and reloads the voice rig', async () => {
  fetchCallableRuntime.mockResolvedValue({ available: true, installed: true, version: '0.9.0' });
  installCallableRuntime.mockResolvedValue({ available: true, installed: true, version: '0.9.0' });
  removeCallableRuntime.mockResolvedValue({ available: true, installed: false, version: '0.9.0' });

  render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={vi.fn()} />);
  await screen.findByText(/Installed and verified · v0\.9\.0/);

  fireEvent.click(screen.getByRole('button', { name: 'Verify and repair' }));
  await waitFor(() => expect(installCallableRuntime).toHaveBeenCalledOnce());
  expect(reloadVoiceRigCallable).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: 'Remove (~53 MB)' }));
  expect(screen.getByText(/Remove local model files \(~53 MB\)\?/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(removeCallableRuntime).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Remove (~53 MB)' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm remove' }));
  await screen.findByRole('button', { name: /Install enhanced model/ });
  expect(removeCallableRuntime).toHaveBeenCalledOnce();
  expect(reloadVoiceRigCallable).toHaveBeenCalledTimes(2);
});

it('surfaces server error details when removal fails', async () => {
  fetchCallableRuntime.mockResolvedValue({ available: true, installed: true, version: '0.9.0' });
  removeCallableRuntime.mockRejectedValue(new Error('Permission denied'));

  render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={vi.fn()} />);
  await screen.findByText(/Installed and verified · v0\.9\.0/);

  fireEvent.click(screen.getByRole('button', { name: 'Remove (~53 MB)' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm remove' }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Permission denied.');
  expect(alert).toHaveTextContent('Standard mouth movement remains available.');
  expect(reloadVoiceRigCallable).not.toHaveBeenCalled();
});

it('refreshes the loaded voice rig worker after successful removal even if the selector unmounts first', async () => {
  let resolveRemove;
  fetchCallableRuntime.mockResolvedValue({ available: true, installed: true, version: '0.9.0' });
  removeCallableRuntime.mockReturnValue(new Promise(resolve => { resolveRemove = resolve; }));

  const { unmount } = render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={vi.fn()} />);
  await screen.findByText(/Installed and verified · v0\.9\.0/);

  fireEvent.click(screen.getByRole('button', { name: 'Remove (~53 MB)' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm remove' }));
  unmount();

  resolveRemove({ available: true, installed: false, version: '0.9.0' });
  await waitFor(() => expect(reloadVoiceRigCallable).toHaveBeenCalledOnce());
});

it('keeps the saved experimental setting on unsupported browsers without probing or installing the runtime', () => {
  supportsCallableBrowser.mockReturnValue(false);
  const onChange = vi.fn();
  render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={onChange} />);
  expect(screen.getByRole('option', { name: 'Callable Tiny (enhanced, experimental)' })).toBeDisabled();
  expect(screen.getByText(/This browser uses standard mouth movement/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Install/i })).toBeNull();
  expect(fetchCallableRuntime).not.toHaveBeenCalled();
  expect(installCallableRuntime).not.toHaveBeenCalled();
  expect(removeCallableRuntime).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Mouth movement'), { target: { value: 'baseline' } });
  expect(onChange).toHaveBeenCalledWith('baseline');
});
