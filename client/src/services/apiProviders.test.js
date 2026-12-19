// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { request, socket } = vi.hoisted(() => {
  const listeners = new Map();
  return { request: vi.fn(), socket: {
    on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); },
    emit(event) { for (const fn of listeners.get(event) || []) fn(); },
    removeAllListeners() { listeners.clear(); },
  } };
});
vi.mock('./apiCore.js', () => ({ request }));
vi.mock('./socket.js', () => ({ default: socket }));
vi.mock('../components/ui/Toast');

let getProviders;
let updateProvider;
beforeEach(async () => {
  vi.resetModules();
  socket.removeAllListeners();
  request.mockReset();
  ({ getProviders, updateProvider } = await import('./apiProviders.js'));
});

describe('shared providers snapshot', () => {
  it('shares one read, isolates results, and refetches on event and reconnect', async () => {
    request.mockResolvedValue({ providers: [{ id: 'example' }] });
    const [first, second] = await Promise.all([getProviders(), getProviders()]);
    expect(request).toHaveBeenCalledTimes(1);
    first.providers[0].id = 'changed';
    expect(second.providers[0].id).toBe('example');
    expect((await getProviders()).providers[0].id).toBe('example');
    socket.emit('providers:changed');
    await getProviders();
    socket.emit('connect');
    await getProviders();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('detaches one aborted caller without cancelling another or the shared fetch', async () => {
    let resolve;
    request.mockImplementation(() => new Promise(done => { resolve = done; }));
    const controller = new AbortController();
    const aborted = getProviders({ signal: controller.signal, silent: true });
    const active = getProviders();
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    resolve({ providers: [] });
    await expect(active).resolves.toEqual({ providers: [] });
    expect(request.mock.calls[0][1].signal).toBeUndefined();
  });

  it('forces a fresh read and invalidates after a successful mutation', async () => {
    request.mockResolvedValue({ providers: [] });
    await getProviders();
    await getProviders({ fresh: true });
    await updateProvider('example', { name: 'Example' });
    await getProviders();
    expect(request.mock.calls.filter(([path]) => path === '/providers')).toHaveLength(3);
  });
  it('refreshes the list and remembers a successfully saved execution selection', async () => {
    const { saveExecutionOptionSelection } = await import('./apiProviders.js');
    const { getCreatedExecutionSelection } = await import('./executionSelectionCache.js');
    const selection = { id: 'example-selection' };
    request.mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce(selection).mockResolvedValueOnce({ providers: [selection] });

    await getProviders();
    await expect(saveExecutionOptionSelection('example', 'example-model', {})).resolves.toEqual(selection);
    expect(getCreatedExecutionSelection(selection.id)).toEqual(selection);
    await expect(getProviders()).resolves.toEqual({ providers: [selection] });
  });
});

describe('provider id paths', () => {
  it('encodes reserved characters in every id-addressed mutation', async () => {
    request.mockResolvedValue({});
    const api = await import('./apiProviders.js');
    const id = 'a/b?c#d';
    await api.updateProvider(id, {});
    await api.deleteProvider(id);
    await api.addProviderTuiMode(id);
    await api.testProvider(id);
    await api.refreshProviderModels(id);
    await api.recoverProvider(id);
    const base = '/providers/a%2Fb%3Fc%23d';
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      base, base, `${base}/modes/tui`, `${base}/test`, `${base}/refresh-models`, `${base}/status/recover`,
    ]);
  });
});

describe('option forwarding (#24436)', () => {
  it('forwards options from deleteProvider, testProvider and setActiveProvider to request', async () => {
    request.mockResolvedValue({});
    const api = await import('./apiProviders.js');
    const signal = new AbortController().signal;
    await api.deleteProvider('p1', { silent: true, signal });
    await api.testProvider('p1', { silent: true });
    await api.setActiveProvider('p1', { silent: true });
    expect(request.mock.calls[0][1]).toMatchObject({ method: 'DELETE', silent: true, signal });
    expect(request.mock.calls[1][1]).toMatchObject({ method: 'POST', silent: true });
    expect(request.mock.calls[2][1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ id: 'p1' }), silent: true });
  });
});
