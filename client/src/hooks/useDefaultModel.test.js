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

vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn() },
}));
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
});
