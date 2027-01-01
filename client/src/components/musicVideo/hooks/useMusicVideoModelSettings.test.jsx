import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

const api = vi.hoisted(() => ({ getVideoGenModelContext: vi.fn(), listLorasFull: vi.fn() }));
vi.mock('../../../services/apiImageVideo.js', () => api);
vi.mock('../../../services/apiMusicVideo.js', () => ({ updateMusicVideoProject: vi.fn() }));
vi.mock('../../ui/Toast');
vi.mock('../../../services/socket.js', () => ({ default: { id: 'example-socket' } }));

import { updateMusicVideoProject } from '../../../services/apiMusicVideo.js';
import useMusicVideoModelSettings from './useMusicVideoModelSettings.js';

const render = () => renderHook(() => useMusicVideoModelSettings({ project: { id: 'p', videoSettings: {} } }));
const FAL = { backend: 'fal' };
const RUNWAY = { backend: 'runway' };
const HIGGSFIELD = { backend: 'higgsfield' };
const GOOGLE = { backend: 'google' };
const REACTIVE = { backend: 'local', generationMode: 'audioReactive' };

describe('useMusicVideoModelSettings catalog status', () => {
  beforeEach(() => {
    api.getVideoGenModelContext.mockReset();
    api.listLorasFull.mockReset();
    api.listLorasFull.mockResolvedValue([]);
  });

  it('reports a failed status read as a read failure, not a missing key or LoRA', async () => {
    api.getVideoGenModelContext.mockRejectedValue(new Error('boom'));
    const { result } = render();
    await waitFor(() => expect(result.current.catalogStatus).toBe('error'));
    for (const pick of [FAL, RUNWAY, HIGGSFIELD, REACTIVE]) {
      expect(result.current.blockedReasonFor(pick)).toMatch(/Couldn't read Video Gen status/);
    }
  });

  it('does not report a failed LoRA read as a missing audio-reactive LoRA', async () => {
    api.getVideoGenModelContext.mockResolvedValue({ models: [], falEnabled: false });
    api.listLorasFull.mockRejectedValue(new Error('boom'));
    const { result } = render();
    await waitFor(() => expect(result.current.catalogStatus).toBe('error'));
    expect(result.current.blockedReasonFor(REACTIVE)).toMatch(/Couldn't read/);
  });

  it('keeps the key-missing reason when a successful read says fal is unconfigured', async () => {
    api.getVideoGenModelContext.mockResolvedValue({ models: [], falEnabled: false, runwayEnabled: false });
    const { result } = render();
    await waitFor(() => expect(result.current.catalogStatus).toBe('ready'));
    expect(result.current.blockedReasonFor(FAL)).toMatch(/No fal.ai API key/);
    expect(result.current.blockedReasonFor(RUNWAY)).toMatch(/No Runway API key/);
  });

  it('unblocks after a successful retry', async () => {
    api.getVideoGenModelContext.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ models: [], falEnabled: true });
    const { result } = render();
    await waitFor(() => expect(result.current.catalogStatus).toBe('error'));
    act(() => result.current.retryCatalog());
    await waitFor(() => expect(result.current.catalogStatus).toBe('ready'));
    expect(result.current.blockedReasonFor(FAL)).toBeNull();
  });
});

it('gates Higgsfield shot renders on the live credential status', async () => {
  api.getVideoGenModelContext.mockResolvedValue({ models: [], higgsfieldEnabled: false });
  const { result } = render();
  await waitFor(() => expect(result.current.catalogStatus).toBe('ready'));
  expect(result.current.blockedReasonFor(HIGGSFIELD)).toMatch(/No Higgsfield credential/);
  api.getVideoGenModelContext.mockResolvedValue({ models: [], higgsfieldEnabled: true });
  act(() => result.current.retryCatalog());
  await waitFor(() => expect(result.current.higgsfieldEnabled).toBe(true));
  expect(result.current.blockedReasonFor(HIGGSFIELD)).toBeNull();
});

it('gates Google shot renders on the live credential status', async () => {
  api.getVideoGenModelContext.mockResolvedValue({ models: [], googleEnabled: false });
  const { result } = render();
  await waitFor(() => expect(result.current.catalogStatus).toBe('ready'));
  expect(result.current.blockedReasonFor(GOOGLE)).toMatch(/No Google credential/);
  api.getVideoGenModelContext.mockResolvedValue({ models: [], googleEnabled: true });
  act(() => result.current.retryCatalog());
  await waitFor(() => expect(result.current.googleEnabled).toBe(true));
  expect(result.current.blockedReasonFor(GOOGLE)).toBeNull();
});

it('tags a self-applied settings save and applies the server timestamp', async () => {
  api.getVideoGenModelContext.mockResolvedValue({ models: [] });
  const onProjectPatch = vi.fn();
  const saved = { videoSettings: { backend: 'fal' }, updatedAt: '2026-01-01T00:00:00Z' };
  updateMusicVideoProject.mockResolvedValueOnce(saved);
  const { result } = renderHook(() => useMusicVideoModelSettings({ project: { id: 'p', videoSettings: {} }, onProjectPatch }));
  await act(async () => result.current.change({ backend: 'fal' }));
  expect(updateMusicVideoProject).toHaveBeenLastCalledWith('p', { videoSettings: { backend: 'fal' } }, { silent: true, headers: { 'X-PortOS-Origin': 'example-socket' } });
  expect(onProjectPatch).toHaveBeenLastCalledWith('p', saved);
});

it('answers false for a frame renderer that was not saved, so a typed model stays in its field', async () => {
  api.getVideoGenModelContext.mockResolvedValue({ models: [] });
  const onProjectPatch = vi.fn();
  let fail;
  updateMusicVideoProject.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; })).mockResolvedValueOnce({ imageMode: 'codex', imageModelId: 'b' });
  const { result } = renderHook(() => useMusicVideoModelSettings({ project: { id: 'p', imageMode: 'codex', videoSettings: {} }, onProjectPatch }));
  let first;
  await act(async () => { first = result.current.changeFramePin({ imageMode: 'codex', imageModelId: 'a' }); });
  expect(result.current.changeFramePin({ imageMode: 'codex', imageModelId: 'b' })).toBe(false);
  await act(async () => { fail(new Error('offline')); });
  await expect(first).resolves.toBe(false);
  expect(onProjectPatch).toHaveBeenLastCalledWith('p', { imageMode: 'codex', imageModelId: null });
  await act(async () => { await expect(result.current.changeFramePin({ imageMode: 'codex', imageModelId: 'b' })).resolves.not.toBe(false); });
});
