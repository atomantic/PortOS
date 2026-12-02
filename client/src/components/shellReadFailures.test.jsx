import { afterEach, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import toast from './ui/Toast';
import { useNotifications } from './useNotifications';
import { useUpdateChecker } from './useUpdateChecker';
import VoiceWidgetGate from './voice/VoiceWidgetGate';

vi.mock('../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  onSocketReconnect: () => () => {},
}));

function ShellReads() {
  useUpdateChecker();
  useNotifications();
  return <VoiceWidgetGate>Page content</VoiceWidgetGate>;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('does not toast when the three app shell bootstrap reads fail', async () => {
  const errorToast = vi.spyOn(toast, 'error');
  const fetch = vi.fn(async () => Response.json({ message: 'Read failed' }, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<ShellReads />);
  await act(async () => {});
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
    '/api/update/status',
    '/api/voice/config',
    expect.stringContaining('/api/notifications?'),
  ]));
  expect(errorToast).not.toHaveBeenCalled();
});
