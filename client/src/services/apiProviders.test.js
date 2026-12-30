// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { request, socket, reportDatabaseUnavailable, toast } = vi.hoisted(() => {
  const listeners = new Map();
  const toast = vi.fn();
  toast.error = vi.fn();
  return { request: vi.fn(), reportDatabaseUnavailable: vi.fn(), toast, socket: {
    on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); },
    emit(event) { for (const fn of listeners.get(event) || []) fn(); },
    removeAllListeners() { listeners.clear(); },
  } };
});
// Only `request` is replaced: the real presentRequestError runs against the toast mock.
vi.mock('./apiCore.js', async (importOriginal) => ({ ...await importOriginal(), request }));
vi.mock('./databaseStatus.js', async (importOriginal) => ({ ...await importOriginal(), reportDatabaseUnavailable }));
vi.mock('./socket.js', () => ({ default: socket }));
// Hoisted so resetModules keeps one toast instance across apiCore and the assertions.
vi.mock('../components/ui/Toast', () => ({ default: toast }));

let getProviders;
let updateProvider;
beforeEach(async () => {
  vi.resetModules();
  socket.removeAllListeners();
  request.mockReset();
  reportDatabaseUnavailable.mockReset();
  toast.mockClear();
  toast.error.mockClear();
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

// Non-silent callers share one silent request, so presentation (toast and
// `error.toasted`) must mirror performRequest exactly, once per error object.
describe('getProviders error presentation', () => {
  const apiError = (code, message = 'boom') => Object.assign(new Error(message), { code });

  it('suppresses the toast for a database outage and marks it toasted without reporting twice', async () => {
    const error = apiError('DATABASE_UNAVAILABLE', 'db down');
    // Stands in for performRequest, which reports inside the shared silent read.
    request.mockImplementation(async () => { reportDatabaseUnavailable(error.message); throw error; });
    const callers = [getProviders(), getProviders()];
    await expect(callers[0]).rejects.toBe(error);
    await expect(callers[1]).rejects.toBe(error);
    expect(toast.error).not.toHaveBeenCalled();
    expect(error.toasted).toBe(true);
    expect(reportDatabaseUnavailable).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]).toMatchObject({ silent: true });
  });

  it('toasts a shared error once and marks it toasted for concurrent non-silent callers', async () => {
    const error = apiError('SERVER_ERROR', 'server broke');
    request.mockRejectedValue(error);
    const results = await Promise.allSettled([getProviders(), getProviders()]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(results.every(r => r.status === 'rejected' && r.reason === error)).toBe(true);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('server broke');
    expect(error.toasted).toBe(true);
  });

  it('keeps a silent caller quiet and leaves the error unmarked', async () => {
    const error = apiError('SERVER_ERROR');
    request.mockRejectedValue(error);
    await expect(getProviders({ silent: true })).rejects.toBe(error);
    expect(toast.error).not.toHaveBeenCalled();
    expect(error.toasted).toBeUndefined();
  });

  it('toasts once for a mixed silent and non-silent pair', async () => {
    const error = apiError('SERVER_ERROR', 'mixed');
    request.mockRejectedValue(error);
    await Promise.allSettled([getProviders({ silent: true }), getProviders()]);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(error.toasted).toBe(true);
  });

  it('uses the warning toast for PLATFORM_UNAVAILABLE', async () => {
    const error = apiError('PLATFORM_UNAVAILABLE', 'platform off');
    request.mockRejectedValue(error);
    await expect(getProviders()).rejects.toBe(error);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('platform off', { icon: '⚠️' });
    expect(error.toasted).toBe(true);
  });

  it('does not re-toast a host-control refusal already toasted by the shared read', async () => {
    const error = apiError('HOST_CONTROL_FORBIDDEN', 'operator needed');
    error.toasted = true;
    request.mockRejectedValue(error);
    await expect(getProviders()).rejects.toBe(error);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('marks auth refusals toasted without showing anything', async () => {
    const error = apiError('AUTH_REQUIRED', 'log in');
    request.mockRejectedValue(error);
    await expect(getProviders()).rejects.toBe(error);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(error.toasted).toBe(true);
  });

  it('toasts a REQUEST_TIMEOUT even when its name is AbortError', async () => {
    const error = Object.assign(new Error('timed out'), { name: 'AbortError', code: 'REQUEST_TIMEOUT' });
    request.mockRejectedValue(error);
    await expect(getProviders()).rejects.toBe(error);
    expect(toast.error).toHaveBeenCalledWith('timed out');
    expect(error.toasted).toBe(true);
  });

  it('stays silent for a caller-initiated abort, including a custom signal reason', async () => {
    let resolve;
    request.mockImplementation(() => new Promise(done => { resolve = done; }));
    const controller = new AbortController();
    const aborted = getProviders({ signal: controller.signal });
    controller.abort('user left the page');
    await expect(aborted).rejects.toBe('user left the page');
    resolve({ providers: [] });
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('stays silent for a caller-initiated AbortError', async () => {
    const controller = new AbortController();
    request.mockImplementation(() => new Promise(() => {}));
    const aborted = getProviders({ signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(toast.error).not.toHaveBeenCalled();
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
