import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getVideoGenModelContext = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiImageVideo.js', () => ({ getVideoGenModelContext }));

import useSceneVideo from './useSceneVideo';

const loomWith = (renderSettings, shot) => ({ renderSettings, episodes: [{ nodes: [{ id: 'node-1', shot }] }] });
const shotOf = (durationSeconds) => ({ shot: { durationSeconds } });

describe('useSceneVideo', () => {
  beforeEach(() => {
    getVideoGenModelContext.mockReset().mockResolvedValue({
      defaultBackend: 'vivix', defaultModel: 'example-default',
      models: [{ id: 'example-other', frameOptions: [49] }, { id: 'example-default', frameOptions: [121, 193], fpsOptions: [24] }],
    });
  });

  it('names the clip a local model makes, and says when it is shorter than the shot', async () => {
    const loom = loomWith({ videoMode: 'local' }, { durationSeconds: 8 });
    const { result } = renderHook(() => useSceneVideo(loom));
    await waitFor(() => expect(result.current.clipLabel(shotOf(8))).toBe('8 s clip on Local'));
    expect(result.current.clipLabel(shotOf(10))).toBe('10 s shot, 8 s clip on Local (longest available)');
    expect(result.current.clipLabel({})).toBe('clip on Local');
  });

  // The batch resolves Auto the same way (requestedVideoBackend in productionConditioning.js).
  it.each([
    [{}, 'vivix', '8 s clip on Vivix'],
    [{ videoModel: 'example-default' }, 'local', '8 s clip on Local'],
    [{ videoMode: 'grok' }, 'grok', '8 s shot, 10 s clip on Grok'],
  ])('renders %o on the same provider as a batch, and names it', async (renderSettings, backend, label) => {
    const loom = loomWith(renderSettings, { durationSeconds: 8 });
    const { result } = renderHook(() => useSceneVideo(loom));
    await waitFor(() => expect(result.current.clipLabel(shotOf(8))).toBe(label));
    expect(result.current.backend).toBe(backend);
  });

  it('names no provider while the install default is unknown, and reads it again on retry', async () => {
    getVideoGenModelContext.mockRejectedValueOnce(new Error('offline'));
    const loom = loomWith({});
    const { result } = renderHook(() => useSceneVideo(loom));
    expect(result.current).toMatchObject({ backend: null });
    expect(result.current.clipLabel({})).toBeNull();
    await waitFor(() => expect(getVideoGenModelContext).toHaveBeenCalledTimes(1));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.backend).toBe('vivix'));
  });
});
