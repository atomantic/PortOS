import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getVideoGenModelContext = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiImageVideo.js', () => ({ getVideoGenModelContext }));

import useSceneClipLabel from './useSceneClipLabel';

const loomWith = (renderSettings, shot) => ({ renderSettings, episodes: [{ nodes: [{ id: 'node-1', shot }] }] });
const shotOf = (durationSeconds) => ({ shot: { durationSeconds } });

describe('useSceneClipLabel', () => {
  beforeEach(() => {
    getVideoGenModelContext.mockReset().mockResolvedValue({
      defaultModel: 'example-default',
      models: [{ id: 'example-other', frameOptions: [49] }, { id: 'example-default', frameOptions: [121, 193], fpsOptions: [24] }],
    });
  });

  it('names the clip the local default model makes, and says when it is shorter than the shot', async () => {
    const loom = loomWith({}, { durationSeconds: 8 });
    const { result } = renderHook(() => useSceneClipLabel(loom));
    await waitFor(() => expect(result.current(shotOf(8))).toBe('8 s clip'));
    expect(result.current(shotOf(10))).toBe('10 s shot, 8 s clip (longest available)');
    expect(result.current({})).toBeNull();
  });

  it('names the clip of the loom\'s hosted provider without reading local models', async () => {
    const loom = loomWith({ videoMode: 'grok' }, { durationSeconds: 8 });
    const { result } = renderHook(() => useSceneClipLabel(loom));
    await waitFor(() => expect(result.current(shotOf(8))).toBe('8 s shot, 10 s clip'));
    expect(getVideoGenModelContext).not.toHaveBeenCalled();
  });
});
