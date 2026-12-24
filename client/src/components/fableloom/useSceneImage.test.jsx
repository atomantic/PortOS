import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const getSettings = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiSystem.js', () => ({ getSettings }));

import useSceneImage from './useSceneImage';

const settings = { imageGen: { mode: 'grok', grok: { enabled: false }, codex: { enabled: true } } };
beforeEach(() => { getSettings.mockReset().mockResolvedValue(settings); });

// Uniquely catches a story that leaves the provider its author named because that one is switched off.
it.each([
  ['Auto, without the switched-off default', {}, 'codex', 'Codex'],
  ['a named provider that is switched off', { imageMode: 'grok' }, 'grok', 'Grok'],
  ['a named local model', { imageModel: 'example-model' }, 'local', 'Local'],
])('names the provider of %s', async (_label, renderSettings, backend, provider) => {
  const loom = { renderSettings };
  const { result } = renderHook(() => useSceneImage(loom));
  await waitFor(() => expect(result.current).toMatchObject({ backend, provider }));
});

it('names none for Auto while the settings are unknown, and reads them again on retry', async () => {
  getSettings.mockRejectedValueOnce(new Error('offline'));
  const loom = { renderSettings: {} };
  const { result } = renderHook(() => useSceneImage(loom));
  await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(1));
  expect(result.current).toMatchObject({ backend: null, provider: null });
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.backend).toBe('codex'));
});
