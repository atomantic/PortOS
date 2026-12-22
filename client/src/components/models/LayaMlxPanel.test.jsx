import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
const mocks = vi.hoisted(() => ({ status: vi.fn(), install: vi.fn(), score: vi.fn() }));
vi.mock('../../services/apiLocalLlm.js', () => ({
  getLayaStatus: mocks.status,
  installLaya: mocks.install,
  scoreLaya: mocks.score,
}));
vi.mock('../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
import socket from '../../services/socket';
import LayaMlxPanel from './LayaMlxPanel';
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.status.mockResolvedValue({ supported: true, ready: true });
  mocks.score.mockResolvedValue({ ok: true, choice: 'billing', margin: 0.8, entropyConfidence: 0.53, elapsedMs: 1200, scores: [{ option: 'billing', probability: 0.9 }, { option: 'sales', probability: 0.1 }] });
});
it('scores only on explicit action and clears stale results when input changes', async () => {
  render(<LayaMlxPanel />);
  await screen.findByText(/Runtime: installed/);
  expect(mocks.score).not.toHaveBeenCalled(); expect(mocks.install).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Premise'), { target: { value: 'Duplicate invoice' } });
  fireEvent.change(screen.getByLabelText(/Options/), { target: { value: 'billing\nsales' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  expect(await screen.findByText('Choice: billing')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled());
  expect(mocks.score).toHaveBeenCalledWith(expect.objectContaining({ premise: 'Duplicate invoice', options: ['billing', 'sales'] }), { silent: true });
  fireEvent.change(screen.getByLabelText('Premise'), { target: { value: 'Another input' } });
  expect(screen.queryByText('Choice: billing')).not.toBeInTheDocument();
});
it('fills a sample without scoring until the operator runs it', async () => {
  render(<LayaMlxPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Use a sample' }));
  expect(screen.getByLabelText('Premise')).toHaveValue('A customer was charged twice for the same invoice.');
  expect(mocks.score).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled();
});
it('explains an HTTP refusal when starting an install', async () => {
  mocks.status.mockResolvedValue({ supported: true, ready: false });
  mocks.install.mockRejectedValueOnce(Object.assign(new Error('Installation could not start.'), { code: 'laya-unsupported' }));
  render(<LayaMlxPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Install Fast Local Model' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Fast Local Model requires Apple Silicon and macOS 14 or newer.');
});
it('explains an HTTP scoring failure using its code', async () => {
  mocks.score.mockRejectedValueOnce(Object.assign(new Error('Scoring failed.'), { code: 'laya-context-too-long' }));
  render(<LayaMlxPanel />);
  await screen.findByText(/Runtime: installed/);
  fireEvent.change(screen.getByLabelText('Premise'), { target: { value: 'Duplicate invoice' } });
  fireEvent.change(screen.getByLabelText(/Options/), { target: { value: 'billing\nsales' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The input exceeds this model’s token budget.');
});
it('carries no feature toggle or badge of its own and keeps the uncalibrated-probability caveat', async () => {
  render(<LayaMlxPanel />);
  await screen.findByText(/Runtime: installed/);
  expect(screen.getByRole('heading', { name: 'Fast Local Model' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /enable|disable/i })).not.toBeInTheDocument();
  expect(screen.getByText(/not calibrated probabilities or Local Classifier scores/)).toBeInTheDocument();
});
it('explains unsupported hardware without offering installation or scoring', async () => {
  mocks.status.mockResolvedValue({ supported: false, ready: false });
  render(<LayaMlxPanel />);
  await screen.findByText(/Local Classifier remains available on other platforms/);
  expect(screen.queryByRole('button', { name: /install|repair fast local model/i })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Run' })).not.toBeInTheDocument();
});

it('updates from status events without polling and reconciles once on reconnect and tab show', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const view = render(<LayaMlxPanel />);
  await act(async () => {});
  expect(screen.getByText(/Runtime: installed/)).toBeInTheDocument();
  expect(mocks.status).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  expect(mocks.status).toHaveBeenCalledTimes(1);
  mocks.status.mockResolvedValue({ supported: true, installing: true, stage: 'model' });
  await act(async () => { socket.emit('laya:status', {}); });
  expect(screen.getByText('Runtime: installing (model).')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Installing…' })).toBeDisabled();
  mocks.status.mockResolvedValue({ supported: true, installError: 'laya-install-model-failed' });
  await act(async () => { socket.emit('laya:status', {}); });
  expect(screen.getByRole('alert')).toHaveTextContent('pinned model download failed');
  mocks.status.mockResolvedValue({ supported: true, ready: true });
  await act(async () => { socket.emit('connect'); });
  expect(mocks.status).toHaveBeenCalledTimes(4);
  expect(screen.getByText(/Runtime: installed/)).toBeInTheDocument();
  visibility.mockReturnValue('hidden');
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => { socket.emit('laya:status', {}); socket.emit('connect'); });
  expect(mocks.status).toHaveBeenCalledTimes(4);
  visibility.mockReturnValue('visible');
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(mocks.status).toHaveBeenCalledTimes(5);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(mocks.status).toHaveBeenCalledTimes(5);
  view.unmount();
  await act(async () => { socket.emit('laya:status', {}); socket.emit('connect'); });
  expect(mocks.status).toHaveBeenCalledTimes(5);
});
it('reconciles completion that arrives before the install acceptance response', async () => {
  let accept;
  mocks.status.mockResolvedValue({ supported: true, ready: false });
  mocks.install.mockReturnValue(new Promise(resolve => { accept = resolve; }));
  render(<LayaMlxPanel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Install Fast Local Model' }));
  mocks.status.mockResolvedValue({ supported: true, ready: true });
  await act(async () => { socket.emit('laya:status', {}); });
  await act(async () => { accept({ ok: true, installing: true }); });
  expect(screen.getByText(/Runtime: installed/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /install|repair fast local model/i })).not.toBeInTheDocument();
  expect(mocks.status).toHaveBeenCalledTimes(3);
});

it.each([true, false])('offers no repair for a healthy runtime with resident=%s', async (resident) => {
  mocks.status.mockResolvedValue({ supported: true, ready: true, resident });
  render(<LayaMlxPanel />);
  expect(await screen.findByText(/Runtime: installed/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /install|repair fast local model/i })).not.toBeInTheDocument();
});

it('offers repair instead of a fresh install when existing files are incomplete', async () => {
  mocks.status.mockResolvedValue({ supported: true, ready: false, incomplete: true });
  mocks.install.mockResolvedValue({ ok: true, installing: true });
  render(<LayaMlxPanel />);
  expect(await screen.findByText('Runtime: needs repair.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Repair Fast Local Model' }));
  await waitFor(() => expect(mocks.install).toHaveBeenCalledExactlyOnceWith({ silent: true }));
});

it('offers repair when the worker fails to start despite installed files and removes it after successful scoring', async () => {
  mocks.score.mockResolvedValueOnce({ ok: false, code: 'laya-start-failed' });
  render(<LayaMlxPanel />);
  await screen.findByText(/Runtime: installed/);
  fireEvent.change(screen.getByLabelText('Premise'), { target: { value: 'Duplicate invoice' } });
  fireEvent.change(screen.getByLabelText(/Options/), { target: { value: 'billing\nsales' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  expect(await screen.findByRole('button', { name: 'Repair Fast Local Model' })).toBeVisible();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Run' }));
  expect(await screen.findByText('Choice: billing')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Repair Fast Local Model' })).not.toBeInTheDocument();
});
