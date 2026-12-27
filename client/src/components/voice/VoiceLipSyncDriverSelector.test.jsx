import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceLipSyncDriverSelector from './VoiceLipSyncDriverSelector.jsx';
import { fetchCallableRuntime, installCallableRuntime } from '../../services/apiVoiceAvatar.js';
import { supportsCallableBrowser } from '../../services/voiceRigCallablePolicy.js';
import { reloadVoiceRigCallable } from '../../services/voiceRigAudio.js';

vi.mock('../../services/apiVoiceAvatar.js', () => ({ fetchCallableRuntime: vi.fn(), installCallableRuntime: vi.fn() }));
vi.mock('../../services/voiceRigAudio.js', () => ({ reloadVoiceRigCallable: vi.fn() }));
vi.mock('../../services/voiceRigCallablePolicy.js', () => ({ supportsCallableBrowser: vi.fn() }));
beforeEach(() => { vi.resetAllMocks(); supportsCallableBrowser.mockReturnValue(true); });

it('does not access the optional runtime for the default and installs only after an explicit click', async () => {
  const onChange = vi.fn();
  fetchCallableRuntime.mockResolvedValue({ installed: false, version: '0.9.0' });
  installCallableRuntime.mockResolvedValue({ installed: true, version: '0.9.0' });
  const { rerender } = render(<VoiceLipSyncDriverSelector value="baseline" onChange={onChange} />);
  expect(fetchCallableRuntime).not.toHaveBeenCalled();
  expect(installCallableRuntime).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Lip-sync driver'), { target: { value: 'callable-tiny' } });
  expect(onChange).toHaveBeenCalledWith('callable-tiny');
  rerender(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={onChange} />);
  await waitFor(() => expect(fetchCallableRuntime).toHaveBeenCalledOnce());
  expect(installCallableRuntime).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Install \/ repair/ }));
  await screen.findByText(/Verified files installed/);
  expect(installCallableRuntime).toHaveBeenCalledOnce();
  expect(reloadVoiceRigCallable).toHaveBeenCalledOnce();
});

it('keeps a failed setup recoverable without enabling any other runtime', async () => {
  fetchCallableRuntime.mockResolvedValue({ installed: false });
  installCallableRuntime.mockRejectedValue(new Error('integrity failure'));
  render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={vi.fn()} />);
  await waitFor(() => expect(fetchCallableRuntime).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', { name: /Install \/ repair/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('default driver remains available');
  expect(reloadVoiceRigCallable).not.toHaveBeenCalled();
});


it('keeps the saved experimental setting on unsupported browsers without probing or installing the runtime', () => {
  supportsCallableBrowser.mockReturnValue(false);
  const onChange = vi.fn();
  render(<VoiceLipSyncDriverSelector value="callable-tiny" onChange={onChange} />);
  expect(screen.getByRole('option', { name: 'Callable Tiny (experimental)' })).toBeDisabled();
  expect(screen.getByText(/This browser uses the default driver/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Install \/ repair/ })).toBeNull();
  expect(fetchCallableRuntime).not.toHaveBeenCalled();
  expect(installCallableRuntime).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Lip-sync driver'), { target: { value: 'baseline' } });
  expect(onChange).toHaveBeenCalledWith('baseline');
});
