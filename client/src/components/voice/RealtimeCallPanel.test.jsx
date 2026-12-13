import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ getVoiceRealtimeStatus: vi.fn(), installVoiceRealtime: vi.fn(), cancelVoiceRealtimeInstall: vi.fn(), updateVoiceConfig: vi.fn(), startRealtimeCall: vi.fn() }));
vi.mock('../../services/apiVoice', () => ({ getVoiceRealtimeStatus: mocks.getVoiceRealtimeStatus, installVoiceRealtime: mocks.installVoiceRealtime, cancelVoiceRealtimeInstall: mocks.cancelVoiceRealtimeInstall, updateVoiceConfig: mocks.updateVoiceConfig }));
vi.mock('../../services/voiceRealtime', () => ({ startRealtimeCall: mocks.startRealtimeCall }));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, handler) => { if (!socketHandlers.has(event)) socketHandlers.set(event, new Set()); socketHandlers.get(event).add(handler); },
    off: (event, handler) => socketHandlers.get(event)?.delete(handler),
    emit: () => {},
  },
}));
const emitSocket = (event, payload) => {
  for (const handler of [...(socketHandlers.get(event) || [])]) handler(payload);
};

import RealtimeCallPanel from './RealtimeCallPanel';

const installed = { enabled: true, installed: true, size: '32B', home: '/models/sophon', parts: { python: true, engine: true, weights: true } };

describe('RealtimeCallPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('installs the saved size in one click and shows cancellable progress without starting a call', async () => {
    const missing = { ...installed, installed: false, size: '4B', parts: { python: true, engine: false, weights: false } };
    mocks.getVoiceRealtimeStatus.mockResolvedValueOnce({ ...missing, install: { supported: true, phase: 'idle' } })
      .mockResolvedValueOnce({ ...missing, install: {
        supported: true, phase: 'installing', busy: true, detail: 'Downloading model file 6 of 24…', percent: 22,
      } }).mockResolvedValueOnce({ ...missing, install: { supported: true, phase: 'canceled' } });
    mocks.installVoiceRealtime.mockResolvedValue({});
    mocks.cancelVoiceRealtimeInstall.mockResolvedValue({});
    render(<RealtimeCallPanel />);
    expect(await screen.findByText(/missing engine, weights/)).toBeInTheDocument();
    expect(screen.queryByText(/git clone/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Install Sophon 4B' }));
    expect(await screen.findByRole('progressbar', { name: 'Model files downloaded' })).toHaveAttribute('value', '22');
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel install' }));
    expect(await screen.findByRole('button', { name: 'Install Sophon 4B' })).toBeEnabled();
    expect(mocks.installVoiceRealtime).toHaveBeenCalledWith({ silent: true });
    expect(mocks.cancelVoiceRealtimeInstall).toHaveBeenCalledWith({ silent: true });
    expect(mocks.startRealtimeCall).not.toHaveBeenCalled();
  });

  it('allows switching to 4B and changing install path even when the default 32B weights are missing', async () => {
    mocks.getVoiceRealtimeStatus
      .mockResolvedValueOnce({ ...installed, installed: false, size: '32B', parts: { python: true, engine: true, weights: false } })
      .mockResolvedValueOnce({ ...installed, installed: true, size: '4B', enabled: false })
      .mockResolvedValueOnce({ ...installed, installed: true, size: '4B', home: '/custom/sophon', enabled: false });
    mocks.updateVoiceConfig.mockResolvedValue({});
    render(<RealtimeCallPanel />);
    expect(await screen.findByText(/missing weights/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Enable realtime calls' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: '4B' } });
    await waitFor(() => expect(mocks.updateVoiceConfig).toHaveBeenCalledWith({ realtime: { size: '4B' } }, { silent: true }));
    expect(await screen.findByRole('checkbox', { name: 'Enable realtime calls' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Install path'), { target: { value: '/custom/sophon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save path' }));
    await waitFor(() => expect(mocks.updateVoiceConfig).toHaveBeenCalledWith({ realtime: { home: '/custom/sophon' } }, { silent: true }));
  });

  it('preserves an unsaved install-path draft when model size or refresh updates status', async () => {
    mocks.getVoiceRealtimeStatus
      .mockResolvedValueOnce({ ...installed, enabled: false, size: '32B' })
      .mockResolvedValueOnce({ ...installed, enabled: false, size: '4B' });
    mocks.updateVoiceConfig.mockResolvedValue({});
    render(<RealtimeCallPanel />);
    const input = await screen.findByLabelText('Install path');
    fireEvent.change(input, { target: { value: '/unsaved/custom/path' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: '4B' } });
    await waitFor(() => expect(mocks.updateVoiceConfig).toHaveBeenCalledWith({ realtime: { size: '4B' } }, { silent: true }));
    expect(screen.getByLabelText('Install path')).toHaveValue('/unsaved/custom/path');
  });

  it('refetches status on voice:config:changed and keeps an unsaved install-path draft', async () => {
    mocks.getVoiceRealtimeStatus
      .mockResolvedValueOnce({ ...installed, enabled: false, size: '32B', home: '/models/sophon' })
      .mockResolvedValueOnce({ ...installed, enabled: true, size: '4B', home: '/models/sophon' });
    render(<RealtimeCallPanel />);
    const checkbox = await screen.findByRole('checkbox', { name: 'Enable realtime calls' });
    expect(checkbox).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('Install path'), { target: { value: '/unsaved/custom/path' } });
    act(() => emitSocket('voice:config:changed', { enabled: true, llm: {}, tts: {}, stt: {} }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Enable realtime calls' })).toBeChecked());
    expect(mocks.getVoiceRealtimeStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Install path')).toHaveValue('/unsaved/custom/path');
  });

  it('saves the enable switch and the model size', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue({ ...installed, enabled: false });
    mocks.updateVoiceConfig.mockResolvedValue({});
    render(<RealtimeCallPanel />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Enable realtime calls' }));
    await waitFor(() => expect(mocks.updateVoiceConfig).toHaveBeenCalledWith({ realtime: { enabled: true } }, { silent: true }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '4B' } });
    await waitFor(() => expect(mocks.updateVoiceConfig).toHaveBeenCalledWith({ realtime: { size: '4B' } }, { silent: true }));
  });

  it('clears a failed save as soon as the user retries and unlocks settings after refreshing status', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValueOnce(installed)
      .mockResolvedValueOnce({ ...installed, size: '4B' });
    let finishSave;
    mocks.updateVoiceConfig.mockRejectedValueOnce(new Error('Could not save settings.'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    render(<RealtimeCallPanel />);
    const model = await screen.findByRole('combobox', { name: 'Model' });
    fireEvent.change(model, { target: { value: '4B' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save settings.');
    fireEvent.change(model, { target: { value: '4B' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(model).toBeDisabled();
    await act(async () => finishSave({}));
    expect(model).toHaveValue('4B');
    expect(model).toBeEnabled();
  });

  it('starts a call, shows live captions, interrupts on demand, and hangs up', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue(installed);
    const stop = vi.fn();
    const interrupt = vi.fn();
    let handlers;
    mocks.startRealtimeCall.mockImplementation(async (h) => { handlers = h; return { stop, interrupt }; });
    render(<RealtimeCallPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start realtime call' }));
    await waitFor(() => expect(handlers).toBeTruthy());
    await act(async () => {});
    act(() => {
      handlers.onState({ active: true });
      handlers.onDelegate({ task: 'What time is it?' });
      handlers.onResult({ text: 'It is 9 PM.' });
      handlers.onReply({ text: "It's 9 PM.", cancelled: false });
    });
    expect(await screen.findByText('Realtime call live')).toBeInTheDocument();
    const captionLog = screen.getByRole('log', { name: 'Realtime captions' });
    expect(captionLog).toHaveAttribute('aria-live', 'polite');
    expect(captionLog).toHaveTextContent('Looking up: What time is it?');
    expect(captionLog).toHaveTextContent('Result: It is 9 PM.');
    expect(screen.getByRole('heading', { level: 2, name: 'Realtime call live' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt' }));
    expect(interrupt).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hang up' }));
    expect(stop).toHaveBeenCalled();
  });

  it('shows a start failure from the server and ends the call', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue(installed);
    const stop = vi.fn();
    let handlers;
    mocks.startRealtimeCall.mockImplementation(async (h) => { handlers = h; return { stop }; });
    render(<RealtimeCallPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start realtime call' }));
    await waitFor(() => expect(handlers).toBeTruthy());
    await act(async () => {});
    act(() => handlers.onState({ active: false, error: 'Realtime voice did not finish loading.' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('did not finish loading');
    expect(stop).toHaveBeenCalled();
  });
  it('stops a call that finishes starting after the user hung up', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue(installed);
    const stop = vi.fn();
    let resolveStart;
    mocks.startRealtimeCall.mockImplementation(() => new Promise((resolve) => { resolveStart = resolve; }));
    render(<RealtimeCallPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start realtime call' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Hang up' }));
    await act(async () => resolveStart({ stop }));
    expect(stop).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Start realtime call' })).toBeInTheDocument();
  });

  it.each([
    { state: { active: false }, message: '' },
    { state: { active: false, reason: 'sidecar-closed' }, message: 'The realtime voice stopped.' },
  ])('returns to idle when the transport stops with $state', async ({ state, message }) => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue(installed);
    const stop = vi.fn();
    let handlers;
    mocks.startRealtimeCall.mockImplementation(async (h) => { handlers = h; return { stop }; });
    render(<RealtimeCallPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start realtime call' }));
    await act(async () => handlers.onState({ active: true }));
    expect(screen.getByRole('button', { name: 'Hang up' })).toBeInTheDocument();
    act(() => {
      handlers.onState(state);
      handlers.onState({ active: true });
      handlers.onReply({ text: 'Stale reply' });
    });
    expect(screen.getByRole('button', { name: 'Start realtime call' })).toBeEnabled();
    expect(screen.getByRole('log', { name: 'Realtime captions' })).toBeEmptyDOMElement();
    if (message) expect(screen.getByRole('alert')).toHaveTextContent(message);
    else expect(screen.queryByRole('alert')).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('stops a call handle returned after the panel has unmounted', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue(installed);
    const stop = vi.fn();
    let finishStart;
    mocks.startRealtimeCall.mockImplementation(() => new Promise((resolve) => { finishStart = resolve; }));
    const { unmount } = render(<RealtimeCallPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start realtime call' }));
    unmount();
    await act(async () => finishStart({ stop }));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('hides the start button and explains why when Voice mode is turned off', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue({ ...installed, voiceEnabled: false });
    render(<RealtimeCallPanel />);
    expect(await screen.findByText(/Turn on Voice mode in Voice settings/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start realtime call' })).toBeNull();
  });

  it('stops the returned handle if an error state arrives before startRealtimeCall resolves', async () => {
    mocks.getVoiceRealtimeStatus.mockResolvedValue(installed);
    const stop = vi.fn();
    mocks.startRealtimeCall.mockImplementation(async (h) => {
      h.onState({ active: false, error: 'Realtime voice is turned off in Voice settings.' });
      return { stop };
    });
    render(<RealtimeCallPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start realtime call' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('turned off in Voice settings');
    await waitFor(() => expect(stop).toHaveBeenCalled());
  });
});
