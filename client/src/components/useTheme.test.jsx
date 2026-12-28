import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { renderHook, render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import useTheme from './useTheme.js';
import { ThemeProvider } from './ThemeContext.jsx';
import ThemePickerPanel from './ThemePickerPanel.jsx';
import ThemeModeToggle from './ThemeModeToggle.jsx';
import { DEFAULT_THEME_ID, THEME_IDS, THEMES } from '../themes/portosThemes.js';

// Pick any non-default valid theme to prove in-memory switching still works.
const OTHER_THEME_ID = THEME_IDS.find((id) => id !== DEFAULT_THEME_ID);

beforeEach(() => {
  // Neutralize the server-sync effect so tests exercise localStorage paths only.
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, json: async () => ({}) });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('style');
  document.documentElement.removeAttribute('data-port-theme');
  document.documentElement.removeAttribute('data-port-theme-effects');
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

describe('useTheme applies the manifest to <html>', () => {
  const withEffects = THEMES['black-ice-terminal'];
  const withoutEffects = THEMES['classic-midnight'];
  // Declared only by the effects theme — it must not survive the switch.
  const privateToken = '--port-fx-overlay-blend';

  it('publishes the effects list and clears it again for a theme with none', async () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme(withEffects.id));
    await waitFor(() => expect(document.documentElement.dataset.portThemeEffects).toBe(withEffects.effects.join(' ')));

    act(() => result.current.setTheme(withoutEffects.id));
    await waitFor(() => expect(document.documentElement.dataset.portThemeEffects).toBeUndefined());
  });

  it('removes custom properties the next theme does not declare', async () => {
    expect(privateToken in withEffects.tokens).toBe(true);
    expect(privateToken in withoutEffects.tokens).toBe(false);
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme(withEffects.id));
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue(privateToken)).not.toBe('');
    });

    act(() => result.current.setTheme(withoutEffects.id));
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue(privateToken)).toBe('');
      expect(document.documentElement.style.getPropertyValue('--port-accent'))
        .toBe(withoutEffects.colors['--port-accent']);
    });
  });

  it('applies cached saved theme variables synchronously on cold boot with zero flash', () => {
    const vars = { ...withoutEffects.colors, ...withoutEffects.tokens };
    window.localStorage.setItem('portos-theme', withoutEffects.id);
    window.localStorage.setItem('portos-theme-cache', JSON.stringify({
      id: withoutEffects.id,
      version: null,
      vars,
    }));

    const { result } = renderHook(() => useTheme());
    expect(result.current.themeId).toBe(withoutEffects.id);
    expect(document.documentElement.dataset.portTheme).toBe(withoutEffects.id);
    expect(document.documentElement.style.getPropertyValue('--port-accent'))
      .toBe(withoutEffects.colors['--port-accent']);
  });

  it('hydrates an uncached saved non-default theme dynamically and caches it', async () => {
    window.localStorage.setItem('portos-theme', withoutEffects.id);
    const { result } = renderHook(() => useTheme());
    await waitFor(() => {
      expect(result.current.themeId).toBe(withoutEffects.id);
      expect(document.documentElement.dataset.portTheme).toBe(withoutEffects.id);
      expect(document.documentElement.style.getPropertyValue('--port-accent'))
        .toBe(withoutEffects.colors['--port-accent']);
    });
    const cached = JSON.parse(window.localStorage.getItem('portos-theme-cache'));
    expect(cached.id).toBe(withoutEffects.id);
    expect(cached.vars['--port-accent']).toBe(withoutEffects.colors['--port-accent']);
  });
});

describe('useTheme localStorage resilience', () => {
  it('starts a fresh instance with Kestrel Neon', () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.themeId).toBe('kestrel-neon');
    expect(result.current.themeMode).toBe('manual');
    expect(document.documentElement.dataset.portTheme).toBe('kestrel-neon');
  });

  it('initializes to the default theme when reads throw (blocked storage)', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    });

    let result;
    // Initial render must not throw even though getItem throws.
    expect(() => {
      ({ result } = renderHook(() => useTheme()));
    }).not.toThrow();

    expect(result.current.themeId).toBe(DEFAULT_THEME_ID);
  });

  it.each(['not-a-real-theme', '__proto__', 'constructor'])('falls back to the default for unknown theme %s', invalid => {
    window.localStorage.setItem('portos-theme', invalid);
    const { result } = renderHook(() => useTheme());
    expect(result.current.themeId).toBe(DEFAULT_THEME_ID);
  });

  it('keeps in-memory theme switching functional when writes throw', () => {
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    const { result } = renderHook(() => useTheme());

    // setTheme writes to localStorage (which throws) but must still update state.
    expect(() => {
      act(() => {
        result.current.setTheme(OTHER_THEME_ID);
      });
    }).not.toThrow();

    expect(result.current.themeId).toBe(OTHER_THEME_ID);
    expect(result.current.theme.id).toBe(OTHER_THEME_ID);
  });

  it.each([
    ['classic-midnight', 'classic-midnight'],
    ['midnight', 'classic-midnight'],
  ])('preserves stored theme %s as %s', (saved, expected) => {
    window.localStorage.setItem('portos-theme', saved);
    const { result } = renderHook(() => useTheme());
    expect(result.current.themeId).toBe(expected);
    expect(document.documentElement.dataset.portTheme).toBe(expected);
  });

  it('does not warn when the login screen receives the expected auth challenge', async () => {
    window.history.replaceState({}, '', '/login');
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Authentication required', code: 'AUTH_REQUIRED' })
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    renderHook(() => useTheme());

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(warn).not.toHaveBeenCalled();
  });
});


describe('system color scheme following', () => {
  function mockColorScheme(dark) {
    const media = new EventTarget();
    media.matches = dark;
    Object.assign(media, {
      addEventListener: vi.spyOn(media, 'addEventListener'),
      removeEventListener: vi.spyOn(media, 'removeEventListener'),
    });
    vi.stubGlobal('matchMedia', vi.fn(() => media));
    return {
      media,
      change(matches) {
        act(() => {
          media.matches = matches;
          media.dispatchEvent(new Event('change'));
        });
      },
    };
  }

  function mockSettings(settings = {}) {
    globalThis.fetch.mockImplementation(async (_, options) => {
      if (options?.method === 'PUT') Object.assign(settings, JSON.parse(options.body));
      return { ok: true, json: async () => ({ ...settings }) };
    });
    return settings;
  }

  it('follows live system changes, keeps the family on selection, and removes the listener', async () => {
    const scheme = mockColorScheme(false);
    const settings = mockSettings();
    const { result, unmount } = renderHook(() => useTheme());
    act(() => result.current.setThemeMode('system'));
    await waitFor(() => expect(result.current.themeId).toBe('kestrel-neon-day'));
    await waitFor(() => expect(settings).toEqual({ theme: 'kestrel-neon-day', themeMode: 'system' }));

    scheme.change(true);
    await waitFor(() => expect(result.current.themeId).toBe('kestrel-neon'));
    expect(settings.theme).toBe('kestrel-neon-day');

    act(() => result.current.selectFamily('classic-midnight'));
    await waitFor(() => expect(result.current.themeId).toBe('classic-midnight'));
    scheme.change(false);
    await waitFor(() => expect(result.current.theme.mode).toBe('day'));
    expect(result.current.theme.family).toBe('classic');
    expect(result.current.themeMode).toBe('system');

    const listener = scheme.media.addEventListener.mock.calls.find(([name]) => name === 'change')[1];
    unmount();
    expect(scheme.media.removeEventListener).toHaveBeenCalledWith('change', listener);
  });

  it('restores saved local mode on reload and resolves against the current system scheme', async () => {
    const scheme = mockColorScheme(true);
    const settings = mockSettings();
    const first = renderHook(() => useTheme());
    act(() => first.result.current.setThemeMode('system'));
    await waitFor(() => expect(localStorage.getItem('portos-theme-mode')).toBe('system'));
    await waitFor(() => expect(settings.themeMode).toBe('system'));
    first.unmount();

    scheme.change(false);
    const second = renderHook(() => useTheme());
    await waitFor(() => expect(second.result.current.themeId).toBe('kestrel-neon-day'));
    expect(second.result.current.themeMode).toBe('system');
  });

  it('hydrates the synchronized mode and family without writing the OS variant back to the server', async () => {
    mockColorScheme(false);
    mockSettings({ theme: 'classic-midnight', themeMode: 'system' });
    const { result } = renderHook(() => useTheme());
    await waitFor(() => expect(result.current.theme.family).toBe('classic'));
    expect(result.current.theme.mode).toBe('day');
    expect(result.current.themeMode).toBe('system');
    expect(localStorage.getItem('portos-theme-mode')).toBe('system');
    expect(globalThis.fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  });

  it('supports the picker family button and both manual override controls', async () => {
    const scheme = mockColorScheme(false);
    const settings = mockSettings();
    render(<ThemeProvider><ThemePickerPanel /><ThemeModeToggle /></ThemeProvider>);
    const familyGroups = screen.getAllByRole('group', { name: /day\/night mode$/ });
    expect(familyGroups.length).toBeGreaterThan(1);
    expect(screen.getByRole('group', { name: 'classic day/night mode' })).toBeInTheDocument();
    const follow = screen.getByRole('checkbox', { name: 'Follow system light/dark mode' });
    fireEvent.click(follow);
    await waitFor(() => expect(follow).toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: /^Classic Noon/i, pressed: false }));
    await waitFor(() => expect(document.documentElement.dataset.portThemeFamily).toBe('classic'));
    expect(document.documentElement.dataset.portThemeMode).toBe('day');

    fireEvent.click(screen.getByRole('button', { name: 'Use Classic Midnight mode' }));
    await waitFor(() => expect(follow).not.toBeChecked());
    expect(document.documentElement.dataset.portTheme).toBe('classic-midnight');
    await waitFor(() => expect(settings.themeMode).toBe('manual'));
    scheme.change(true);
    scheme.change(false);
    expect(document.documentElement.dataset.portTheme).toBe('classic-midnight');

    fireEvent.click(follow);
    await waitFor(() => expect(follow).toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: 'Switch to night theme: Classic Midnight' }));
    await waitFor(() => expect(follow).not.toBeChecked());
    expect(document.documentElement.dataset.portTheme).toBe('classic-midnight');
    expect(localStorage.getItem('portos-theme-mode')).toBe('manual');
    await waitFor(() => expect(settings).toEqual({ theme: 'classic-midnight', themeMode: 'manual' }));
  });

  it('previews themes transiently without persisting storage or server settings', async () => {
    mockColorScheme(true);
    mockSettings({ theme: 'classic-midnight', themeMode: 'manual' });
    const { result } = renderHook(() => useTheme());
    await waitFor(() => expect(result.current.themeId).toBe('classic-midnight'));

    const putsBefore = globalThis.fetch.mock.calls.filter(([, options]) => options?.method === 'PUT').length;
    localStorage.setItem('portos-theme', 'classic-midnight');

    act(() => result.current.previewTheme('classic-noon'));
    await waitFor(() => expect(document.documentElement.dataset.portTheme).toBe('classic-noon'));
    expect(result.current.themeId).toBe('classic-midnight');
    expect(localStorage.getItem('portos-theme')).toBe('classic-midnight');
    expect(globalThis.fetch.mock.calls.filter(([, options]) => options?.method === 'PUT').length).toBe(putsBefore);

    act(() => result.current.clearPreview());
    await waitFor(() => expect(document.documentElement.dataset.portTheme).toBe('classic-midnight'));
    expect(localStorage.getItem('portos-theme')).toBe('classic-midnight');
    expect(globalThis.fetch.mock.calls.filter(([, options]) => options?.method === 'PUT').length).toBe(putsBefore);
  });
});

describe('independent theme visual effects preference', () => {
  const effectsTheme = THEMES['black-ice-terminal'];

  function mockSettings(settings = {}) {
    globalThis.fetch.mockImplementation(async (_, options) => {
      if (options?.method === 'PUT') Object.assign(settings, JSON.parse(options.body));
      return { ok: true, json: async () => ({ ...settings }) };
    });
    return settings;
  }

  it('defaults to on and toggles the attribute without touching the palette', async () => {
    const settings = mockSettings();
    render(<ThemeProvider><ThemePickerPanel /></ThemeProvider>);
    const toggle = screen.getByRole('checkbox', { name: 'Theme visual effects' });
    expect(toggle).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: `Use ${effectsTheme.label} mode` }));
    await waitFor(() => expect(document.documentElement.dataset.portThemeEffects).toBe(effectsTheme.effects.join(' ')));
    const accent = document.documentElement.style.getPropertyValue('--port-accent');

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(document.documentElement.dataset.portThemeEffects).toBeUndefined();
    expect(document.documentElement.dataset.portTheme).toBe(effectsTheme.id);
    expect(document.documentElement.style.getPropertyValue('--port-accent')).toBe(accent);
    expect(localStorage.getItem('portos-theme-effects')).toBe('false');
    await waitFor(() => expect(settings.themeEffects).toBe(false));

    fireEvent.click(toggle);
    expect(document.documentElement.dataset.portThemeEffects).toBe(effectsTheme.effects.join(' '));
    await waitFor(() => expect(settings.themeEffects).toBe(true));
  });

  it('keeps effects off across a theme switch and a reload', async () => {
    window.localStorage.setItem('portos-theme', effectsTheme.id);
    window.localStorage.setItem('portos-theme-effects', 'false');
    const first = renderHook(() => useTheme());
    expect(first.result.current.themeEffects).toBe(false);
    await waitFor(() => expect(document.documentElement.dataset.portTheme).toBe(effectsTheme.id));
    expect(document.documentElement.dataset.portThemeEffects).toBeUndefined();

    act(() => first.result.current.setTheme(THEMES['kestrel-neon'].id));
    await waitFor(() => expect(document.documentElement.dataset.portTheme).toBe('kestrel-neon'));
    expect(document.documentElement.dataset.portThemeEffects).toBeUndefined();
    first.unmount();

    const second = renderHook(() => useTheme());
    expect(second.result.current.themeEffects).toBe(false);
    await waitFor(() => expect(document.documentElement.dataset.portTheme).toBe('kestrel-neon'));
    expect(document.documentElement.dataset.portThemeEffects).toBeUndefined();
  });

  it('hydrates the synchronized preference without writing it back', async () => {
    window.localStorage.setItem('portos-theme', effectsTheme.id);
    mockSettings({ theme: effectsTheme.id, themeEffects: false });
    const { result } = renderHook(() => useTheme());
    await waitFor(() => expect(result.current.themeEffects).toBe(false));
    expect(document.documentElement.dataset.portThemeEffects).toBeUndefined();
    expect(window.localStorage.getItem('portos-theme-effects')).toBe('false');
    expect(globalThis.fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  });

  it('ignores a non-boolean server value', async () => {
    window.localStorage.setItem('portos-theme', effectsTheme.id);
    mockSettings({ theme: effectsTheme.id, themeEffects: 'off' });
    const { result } = renderHook(() => useTheme());
    await waitFor(() => expect(document.documentElement.dataset.portTheme).toBe(effectsTheme.id));
    expect(result.current.themeEffects).toBe(true);
    expect(document.documentElement.dataset.portThemeEffects).toBe(effectsTheme.effects.join(' '));
  });
});
