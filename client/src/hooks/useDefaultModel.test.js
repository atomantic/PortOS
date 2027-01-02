import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import useDefaultModel, {
  BROWSER_PICK_KEY,
  clearBrowserPick,
  hydrateBrowserPickToolFree,
  saveDefaultModel,
} from './useDefaultModel.js';
import { getActiveProvider, setActiveProvider, updateProvider } from '../services/apiDefaultModel.js';
import { getProviders, invalidateProviders, peekCachedProviders } from '../services/apiProviderListCache.js';

import socket from '../services/socket';

vi.mock('../services/socket', () => {
  const handlers = new Map();
  return {
    default: {
      on: vi.fn((event, fn) => {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(fn);
      }),
      off: vi.fn((event, fn) => {
        handlers.get(event)?.delete(fn);
      }),
      emitLocal: (event, ...args) => {
        for (const fn of [...(handlers.get(event) || [])]) fn(...args);
      },
    },
  };
});
vi.mock('../services/apiDefaultModel.js', () => ({
  getActiveProvider: vi.fn(),
  setActiveProvider: vi.fn(async (id) => ({ id })),
  updateProvider: vi.fn(async (id, data) => ({ id, ...data })),
}));
vi.mock('../services/apiProviderListCache.js', () => ({
  getProviders: vi.fn(),
  peekCachedProviders: vi.fn(() => null),
  invalidateProviders: vi.fn(),
}));

describe('useDefaultModel toolFreeOneShot', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(peekCachedProviders).mockReturnValue(null);
    invalidateProviders();
  });

  it('preserves toolFreeOneShot from the active system provider', async () => {
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'codex-cli',
      name: 'Codex CLI',
      defaultModel: 'gpt-5',
      effort: 'high',
      toolFreeOneShot: false,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(result.current.system.toolFreeOneShot).toBe(false);
    unmount();
  });

  it('defaults toolFreeOneShot to null when active provider metadata omits it', async () => {
    vi.mocked(getActiveProvider).mockResolvedValue({ id: 'legacy-provider', name: 'Legacy' });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBeNull();
    unmount();
  });

  it('preserves toolFreeOneShot when saving browser picks and system defaults', async () => {
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'codex-cli',
      name: 'Codex CLI',
      defaultModel: 'gpt-5',
      toolFreeOneShot: false,
    });
    vi.mocked(peekCachedProviders).mockReturnValue([
      { id: 'codex-cli', name: 'Codex CLI', defaultModel: 'gpt-5', toolFreeOneShot: false },
      { id: 'claude-api', name: 'Claude API', defaultModel: 'claude-sonnet', toolFreeOneShot: true },
    ]);
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'claude-api', providerName: 'Claude API', model: 'claude-sonnet', effort: '', toolFreeOneShot: true },
        { system: false },
      );
    });
    expect(result.current.source).toBe('browser');
    expect(result.current.toolFreeOneShot).toBe(true);
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({
      providerId: 'claude-api',
      toolFreeOneShot: true,
    });

    await act(async () => {
      clearBrowserPick();
    });
    expect(result.current.source).toBe('system');
    expect(result.current.toolFreeOneShot).toBe(false);

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'claude-api', providerName: 'Claude API', model: 'claude-sonnet', effort: '', toolFreeOneShot: true },
        { system: true, stored: { id: 'claude-api', defaultModel: 'claude-sonnet', toolFreeOneShot: true } },
      );
    });
    expect(setActiveProvider).toHaveBeenCalledWith('claude-api');
    expect(updateProvider).not.toHaveBeenCalled();
    expect(result.current.source).toBe('system');
    expect(result.current.toolFreeOneShot).toBe(true);
    unmount();
  });

  it('resolves legacy browser picks from active provider metadata when provider ids match', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'codex-cli',
      providerName: 'Codex CLI',
      model: 'gpt-5',
      effort: '',
    }));
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'codex-cli',
      name: 'Codex CLI',
      defaultModel: 'gpt-5',
      toolFreeOneShot: false,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.source).toBe('browser');
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(getProviders).not.toHaveBeenCalled();
    unmount();
  });

  it('resolves legacy browser picks from the cached provider list synchronously', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'codex-cli',
      providerName: 'Codex CLI',
      model: 'gpt-5',
      effort: '',
    }));
    vi.mocked(peekCachedProviders).mockReturnValue([
      { id: 'codex-cli', name: 'Codex CLI', toolFreeOneShot: false },
    ]);
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'claude-api',
      name: 'Claude API',
      toolFreeOneShot: true,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(getProviders).not.toHaveBeenCalled();
    unmount();
  });

  it('treats legacy MoA and composite browser picks as tool-free', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'moa:council',
      providerName: 'Council',
      model: 'big',
      effort: '',
    }));
    vi.mocked(getActiveProvider).mockResolvedValue({ id: 'codex-cli', name: 'Codex CLI', toolFreeOneShot: false });
    const first = renderHook(() => useDefaultModel());
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    expect(first.result.current.toolFreeOneShot).toBe(true);
    first.unmount();

    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'claude.cli@example',
      providerName: 'Composite',
      model: 'sonnet',
      effort: '',
    }));
    const second = renderHook(() => useDefaultModel());
    await waitFor(() => expect(second.result.current.status).toBe('ready'));
    expect(second.result.current.toolFreeOneShot).toBe(true);
    second.unmount();
  });

  it('defaults unresolved legacy browser picks to null until hydrateBrowserPickToolFree resolves them', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'codex-cli',
      providerName: 'Codex CLI',
      model: 'gpt-5',
      effort: '',
    }));
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'claude-api',
      name: 'Claude API',
      toolFreeOneShot: true,
    });
    vi.mocked(getProviders).mockResolvedValue({
      providers: [
        { id: 'claude-api', name: 'Claude API', toolFreeOneShot: true },
        { id: 'codex-cli', name: 'Codex CLI', toolFreeOneShot: false },
      ],
    });

    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(getProviders).toHaveBeenCalledWith({ silent: true });
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({
      providerId: 'codex-cli',
      toolFreeOneShot: false,
    });
    unmount();
  });

  it('overrides stale persisted false->true and true->false browser picks from the live active provider', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'editable-provider',
      providerName: 'Editable Provider',
      model: 'm1',
      effort: '',
      toolFreeOneShot: false,
    }));
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'editable-provider',
      name: 'Editable Provider',
      defaultModel: 'm1',
      toolFreeOneShot: true,
    });

    const first = renderHook(() => useDefaultModel());
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    expect(first.result.current.source).toBe('browser');
    expect(first.result.current.toolFreeOneShot).toBe(true);
    first.unmount();

    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'editable-provider',
      providerName: 'Editable Provider',
      model: 'm1',
      effort: '',
      toolFreeOneShot: true,
    }));
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'editable-provider',
      name: 'Editable Provider',
      defaultModel: 'm1',
      toolFreeOneShot: false,
    });

    const second = renderHook(() => useDefaultModel());
    await waitFor(() => expect(second.result.current.status).toBe('ready'));
    expect(second.result.current.source).toBe('browser');
    expect(second.result.current.toolFreeOneShot).toBe(false);
    second.unmount();
  });

  it('treats persisted browser-pick booleans as hints only, stays unknown until verified, and resolves both false->true and true->false', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'secondary-provider',
      providerName: 'Secondary',
      model: 'm1',
      effort: '',
      toolFreeOneShot: false,
    }));
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'primary-provider',
      name: 'Primary',
      toolFreeOneShot: true,
    });
    vi.mocked(getProviders).mockResolvedValue({
      providers: [
        { id: 'primary-provider', name: 'Primary', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary', toolFreeOneShot: true },
      ],
    });

    const first = renderHook(() => useDefaultModel());
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    expect(first.result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(first.result.current.toolFreeOneShot).toBe(true);
    first.unmount();

    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'secondary-provider',
      providerName: 'Secondary',
      model: 'm1',
      effort: '',
      toolFreeOneShot: true,
    }));
    vi.mocked(getProviders).mockResolvedValue({
      providers: [
        { id: 'primary-provider', name: 'Primary', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary', toolFreeOneShot: false },
      ],
    });

    const second = renderHook(() => useDefaultModel());
    await waitFor(() => expect(second.result.current.status).toBe('ready'));
    expect(second.result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(second.result.current.toolFreeOneShot).toBe(false);
    second.unmount();
  });

  it('invalidates cached/verified capability on providers:changed and re-resolves both false->true and true->false', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'secondary-provider',
      providerName: 'Secondary',
      model: 'm1',
      effort: '',
      toolFreeOneShot: false,
    }));
    vi.mocked(getActiveProvider).mockResolvedValue({
      id: 'primary-provider',
      name: 'Primary',
      toolFreeOneShot: true,
    });
    vi.mocked(getProviders).mockResolvedValueOnce({
      providers: [
        { id: 'primary-provider', name: 'Primary', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary', toolFreeOneShot: false },
      ],
    });

    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(result.current.toolFreeOneShot).toBe(false);

    vi.mocked(invalidateProviders).mockClear();
    vi.mocked(getProviders).mockResolvedValueOnce({
      providers: [
        { id: 'primary-provider', name: 'Primary', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary', toolFreeOneShot: true },
      ],
    });

    await act(async () => {
      socket.emitLocal('providers:changed');
    });
    expect(invalidateProviders).toHaveBeenCalled();
    await waitFor(() => expect(result.current.toolFreeOneShot).toBeNull());

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(result.current.toolFreeOneShot).toBe(true);

    vi.mocked(getProviders).mockResolvedValueOnce({
      providers: [
        { id: 'primary-provider', name: 'Primary', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary', toolFreeOneShot: false },
      ],
    });

    await act(async () => {
      socket.emitLocal('providers:changed');
    });
    await waitFor(() => expect(result.current.toolFreeOneShot).toBeNull());

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(result.current.toolFreeOneShot).toBe(false);
    unmount();
  });

  it('publishes unknown capability synchronously while providers:changed refresh is pending in both false->true and true->false directions', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'editable-provider',
      providerName: 'Editable Provider',
      model: 'm1',
      effort: '',
      toolFreeOneShot: false,
    }));
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'editable-provider',
      name: 'Editable Provider',
      defaultModel: 'm1',
      toolFreeOneShot: false,
    });

    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(result.current.system.toolFreeOneShot).toBe(false);
    expect(result.current.refreshing).toBe(false);

    // Direction 1: false -> true with deferred getActiveProvider
    let resolveToTrue;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveToTrue = resolve; }));
    vi.mocked(getProviders).mockClear();

    act(() => {
      socket.emitLocal('providers:changed');
    });
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.system.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    // Hydration must not race an in-flight active-provider refresh
    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(getProviders).not.toHaveBeenCalled();
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveToTrue({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'm1',
        toolFreeOneShot: true,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.toolFreeOneShot).toBe(true);
    expect(result.current.system.toolFreeOneShot).toBe(true);

    // Direction 2: true -> false with deferred getActiveProvider
    let resolveToFalse;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveToFalse = resolve; }));

    act(() => {
      socket.emitLocal('providers:changed');
    });
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.system.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveToFalse({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'm1',
        toolFreeOneShot: false,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(result.current.system.toolFreeOneShot).toBe(false);
    unmount();
  });

  it('immediately updates selection and clears stale capability on cross-tab storage events while refresh is pending', async () => {
    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'provider-a',
      providerName: 'Provider A',
      model: 'm-a',
      effort: '',
      toolFreeOneShot: true,
    }));
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'provider-a',
      name: 'Provider A',
      defaultModel: 'm-a',
      toolFreeOneShot: true,
    });

    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.providerId).toBe('provider-a');
    expect(result.current.toolFreeOneShot).toBe(true);

    localStorage.setItem(BROWSER_PICK_KEY, JSON.stringify({
      providerId: 'provider-b',
      providerName: 'Provider B',
      model: 'm-b',
      effort: '',
      toolFreeOneShot: true,
    }));
    let resolveStorageRefresh;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveStorageRefresh = resolve; }));

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: BROWSER_PICK_KEY }));
    });
    expect(result.current.providerId).toBe('provider-b');
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.system.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveStorageRefresh({
        id: 'provider-b',
        name: 'Provider B',
        defaultModel: 'm-b',
        toolFreeOneShot: false,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.providerId).toBe('provider-b');
    expect(result.current.toolFreeOneShot).toBe(false);
    unmount();
  });

  it('does not certify stale picker metadata on browser save while providers:changed refresh is pending in both directions', async () => {
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'editable-provider',
      name: 'Editable Provider',
      defaultModel: 'm1',
      toolFreeOneShot: false,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBe(false);

    // Direction 1: false -> true; already-open picker still holds stale toolFreeOneShot: false
    let resolveToTrue;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveToTrue = resolve; }));
    act(() => {
      socket.emitLocal('providers:changed');
    });
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'editable-provider', providerName: 'Editable Provider', model: 'm1', effort: '', toolFreeOneShot: false },
        { system: false, stored: { id: 'editable-provider', defaultModel: 'm1', toolFreeOneShot: false } },
      );
    });
    expect(result.current.source).toBe('browser');
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);
    expect(JSON.parse(localStorage.getItem(BROWSER_PICK_KEY))).toMatchObject({
      providerId: 'editable-provider',
      toolFreeOneShot: null,
    });

    await act(async () => {
      resolveToTrue({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'm1',
        toolFreeOneShot: true,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.toolFreeOneShot).toBe(true);
    expect(result.current.system.toolFreeOneShot).toBe(true);

    // Direction 2: true -> false; already-open picker still holds stale toolFreeOneShot: true
    let resolveToFalse;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveToFalse = resolve; }));
    act(() => {
      socket.emitLocal('providers:changed');
    });
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'editable-provider', providerName: 'Editable Provider', model: 'm1', effort: '', toolFreeOneShot: true },
        { system: false, stored: { id: 'editable-provider', defaultModel: 'm1', toolFreeOneShot: true } },
      );
    });
    expect(result.current.source).toBe('browser');
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveToFalse({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'm1',
        toolFreeOneShot: false,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(result.current.system.toolFreeOneShot).toBe(false);
    unmount();
  });

  it('keeps non-active stale picker browser save unknown until active refresh finishes and hydrateBrowserPickToolFree resolves fresh metadata', async () => {
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'primary-provider',
      name: 'Primary Provider',
      defaultModel: 'p1',
      toolFreeOneShot: true,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));

    let resolveActive;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveActive = resolve; }));
    vi.mocked(getProviders).mockResolvedValueOnce({
      providers: [
        { id: 'primary-provider', name: 'Primary Provider', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary Provider', toolFreeOneShot: false },
      ],
    });

    act(() => {
      socket.emitLocal('providers:changed');
    });

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'secondary-provider', providerName: 'Secondary Provider', model: 's1', effort: '', toolFreeOneShot: true },
        { system: false, stored: { id: 'secondary-provider', defaultModel: 's1', toolFreeOneShot: true } },
      );
    });
    expect(result.current.providerId).toBe('secondary-provider');
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveActive({
        id: 'primary-provider',
        name: 'Primary Provider',
        defaultModel: 'p1',
        toolFreeOneShot: true,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(result.current.toolFreeOneShot).toBe(false);
    unmount();
  });

  it('does not abandon pending authoritative refresh on system default save in both directions', async () => {
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'editable-provider',
      name: 'Editable Provider',
      defaultModel: 'm1',
      toolFreeOneShot: false,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.toolFreeOneShot).toBe(false);

    // Direction 1: false -> true; already-open picker still holds stale toolFreeOneShot: false
    let resolveToTrue;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveToTrue = resolve; }));
    act(() => {
      socket.emitLocal('providers:changed');
    });
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'editable-provider', providerName: 'Editable Provider', model: 'm1', effort: '', toolFreeOneShot: false },
        { system: true, stored: { id: 'editable-provider', defaultModel: 'm1', toolFreeOneShot: false } },
      );
    });
    expect(result.current.source).toBe('system');
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveToTrue({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'm1',
        toolFreeOneShot: true,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.toolFreeOneShot).toBe(true);
    expect(result.current.system.toolFreeOneShot).toBe(true);

    // Direction 2: true -> false; already-open picker still holds stale toolFreeOneShot: true
    let resolveToFalse;
    vi.mocked(getActiveProvider).mockImplementationOnce(() => new Promise((resolve) => { resolveToFalse = resolve; }));
    act(() => {
      socket.emitLocal('providers:changed');
    });
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'editable-provider', providerName: 'Editable Provider', model: 'm1', effort: '', toolFreeOneShot: true },
        { system: true, stored: { id: 'editable-provider', defaultModel: 'm1', toolFreeOneShot: true } },
      );
    });
    expect(result.current.source).toBe('system');
    expect(result.current.toolFreeOneShot).toBeNull();
    expect(result.current.refreshing).toBe(true);

    await act(async () => {
      resolveToFalse({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'm1',
        toolFreeOneShot: false,
      });
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.toolFreeOneShot).toBe(false);
    expect(result.current.system.toolFreeOneShot).toBe(false);
    unmount();
  });

  it('does not certify stale picker metadata on browser save after cache invalidation in both directions', async () => {
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'primary-provider',
      name: 'Primary Provider',
      defaultModel: 'p1',
      toolFreeOneShot: true,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));

    // Cache is invalidated (peekCachedProviders returns null); picker holds stale true while server has false
    vi.mocked(peekCachedProviders).mockReturnValue(null);
    vi.mocked(getProviders).mockResolvedValueOnce({
      providers: [
        { id: 'primary-provider', name: 'Primary Provider', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary Provider', toolFreeOneShot: false },
      ],
    });
    await act(async () => {
      await saveDefaultModel(
        { providerId: 'secondary-provider', providerName: 'Secondary Provider', model: 's1', effort: '', toolFreeOneShot: true },
        { system: false, stored: { id: 'secondary-provider', defaultModel: 's1', toolFreeOneShot: true } },
      );
    });
    expect(result.current.source).toBe('browser');
    expect(result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(result.current.toolFreeOneShot).toBe(false);

    // Reverse direction: cache invalidated again; picker holds stale false while server has true
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'primary-provider',
      name: 'Primary Provider',
      defaultModel: 'p1',
      toolFreeOneShot: true,
    });
    vi.mocked(getProviders).mockResolvedValueOnce({
      providers: [
        { id: 'primary-provider', name: 'Primary Provider', toolFreeOneShot: true },
        { id: 'secondary-provider', name: 'Secondary Provider', toolFreeOneShot: true },
      ],
    });
    act(() => {
      socket.emitLocal('providers:changed');
    });
    await waitFor(() => expect(result.current.refreshing).toBe(false));

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'secondary-provider', providerName: 'Secondary Provider', model: 's1', effort: '', toolFreeOneShot: false },
        { system: false, stored: { id: 'secondary-provider', defaultModel: 's1', toolFreeOneShot: false } },
      );
    });
    expect(result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await hydrateBrowserPickToolFree();
    });
    expect(result.current.toolFreeOneShot).toBe(true);
    unmount();
  });

  it('does not certify stale picker metadata on system default save after cache invalidation in both directions', async () => {
    vi.mocked(getActiveProvider).mockResolvedValueOnce({
      id: 'primary-provider',
      name: 'Primary Provider',
      defaultModel: 'p1',
      toolFreeOneShot: false,
    });
    const { result, unmount } = renderHook(() => useDefaultModel());
    await waitFor(() => expect(result.current.status).toBe('ready'));

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'secondary-provider', providerName: 'Secondary Provider', model: 's1', effort: '', toolFreeOneShot: true },
        { system: true, stored: { id: 'secondary-provider', defaultModel: 's1', toolFreeOneShot: true } },
      );
    });
    expect(result.current.source).toBe('system');
    expect(result.current.providerId).toBe('secondary-provider');
    expect(result.current.toolFreeOneShot).toBeNull();

    await act(async () => {
      await saveDefaultModel(
        { providerId: 'tertiary-provider', providerName: 'Tertiary Provider', model: 't1', effort: '', toolFreeOneShot: false },
        { system: true, stored: { id: 'tertiary-provider', defaultModel: 't1', toolFreeOneShot: false } },
      );
    });
    expect(result.current.source).toBe('system');
    expect(result.current.providerId).toBe('tertiary-provider');
    expect(result.current.toolFreeOneShot).toBeNull();
    unmount();
  });
});
