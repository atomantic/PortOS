import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';

const boot = vi.hoisted(() => ({ preloadSavedTheme: vi.fn(), startShellBootstrap: vi.fn(), themeProvider: vi.fn() }));

vi.mock('./App', () => ({ default: () => <main>App</main> }));
vi.mock('./components/DownloadManager', () => ({ default: () => null }));
vi.mock('./components/ThemeContext', () => ({
  ThemeProvider: ({ children }) => { boot.themeProvider(); return children; },
}));
vi.mock('./components/useTheme', () => ({ preloadSavedTheme: boot.preloadSavedTheme }));
vi.mock('./services/shellBootstrap.js', () => ({ startShellBootstrap: boot.startShellBootstrap }));
vi.mock('./services/apiAppShell.js', () => ({ getShellBootstrap: vi.fn() }));
vi.mock('./services/actionFeedback', () => ({ installActionFeedback: vi.fn() }));
vi.mock('./lib/registerServiceWorker', () => ({ registerServiceWorker: vi.fn() }));

const bootAt = async (path) => {
  window.history.replaceState(null, '', path);
  vi.resetModules();
  // main.jsx renders as it loads, with the React instance this reset produced.
  const { act } = await import('react');
  await act(() => import('./main.jsx'));
  expect(screen.getByText('App')).toBeTruthy();
};

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '<div id="root"></div>';
});
afterEach(() => window.history.replaceState(null, '', '/'));

it('starts the theme and shell bootstraps on an ordinary page', async () => {
  await bootAt('/');
  expect(boot.preloadSavedTheme).toHaveBeenCalled();
  expect(boot.startShellBootstrap).toHaveBeenCalled();
  expect(boot.themeProvider).toHaveBeenCalled();
});

// On a password-gated install any of these requests answers 401, and the login
// redirect discards the fragment token before the guest page reads it (#5499).
it.each(['/fableloom/join', '/eidoverse/guest'])('starts no authenticated bootstrap on the guest route %s', async (path) => {
  await bootAt(path);
  expect(boot.preloadSavedTheme).not.toHaveBeenCalled();
  expect(boot.startShellBootstrap).not.toHaveBeenCalled();
  expect(boot.themeProvider).not.toHaveBeenCalled();
});
