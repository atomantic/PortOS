import { describe, it, expect } from 'vitest';
import { musicVideoFilingFields, musicVideoShotParamsOf, musicVideoShotPath, withoutMusicVideoShot } from './musicVideoFiling.js';

const search = (qs) => new URLSearchParams(qs);

describe('musicVideoFilingFields', () => {
  it('names the shot when the URL has both, so the render returns as a candidate take', () => {
    const fields = musicVideoFilingFields(search('musicVideo=mv-a&musicVideoShot=shot-1'));
    expect(fields).toEqual({ musicVideo: { projectId: 'mv-a', sceneId: 'shot-1', promptAsTyped: true, candidate: true } });
    expect(fields.musicVideo).not.toHaveProperty('replaceSelection');
    expect(musicVideoFilingFields(search('musicVideo=mv-a&musicVideoShot=shot-1'), { houseRules: false }).musicVideo.houseRules).toBe(false);
  });

  it('files into the video alone without a shot, and sends nothing without a video', () => {
    expect(musicVideoFilingFields(search('musicVideo=mv-a'))).toEqual({ musicVideoProjectId: 'mv-a' });
    expect(musicVideoFilingFields(search('musicVideoShot=shot-1'))).toEqual({});
  });

  it('carries the end-frame slot on an image request only', () => {
    const qs = 'musicVideo=mv-a&musicVideoShot=shot-1&musicVideoSlot=end';
    expect(musicVideoFilingFields(search(qs), { kind: 'image' }).musicVideo.slot).toBe('end');
    expect(musicVideoFilingFields(search(qs)).musicVideo).toEqual({ projectId: 'mv-a', sceneId: 'shot-1', promptAsTyped: true, candidate: true });
    expect(musicVideoFilingFields(search('musicVideo=mv-a&musicVideoShot=shot-1&musicVideoSlot=start'), { kind: 'image' }).musicVideo).toEqual({ projectId: 'mv-a', sceneId: 'shot-1', promptAsTyped: true, candidate: true });
  });
});

describe('musicVideoShotParamsOf', () => {
  it('reads the video, shot and end slot off a record or a gallery item', () => {
    const tag = { projectId: 'mv-a', sceneId: 'shot-1', slot: 'end' };
    expect(musicVideoShotParamsOf({ musicVideo: tag })).toEqual({ musicVideo: 'mv-a', musicVideoShot: 'shot-1' });
    expect(musicVideoShotParamsOf({ raw: { musicVideo: tag } }, { keepSlot: true })).toEqual({ musicVideo: 'mv-a', musicVideoShot: 'shot-1', musicVideoSlot: 'end' });
    expect(musicVideoShotParamsOf({ musicVideo: { projectId: 'mv-a', sceneId: null } })).toEqual({ musicVideo: 'mv-a' });
    expect(musicVideoShotParamsOf({ prompt: 'x' })).toEqual({});
  });
});

describe('shot links', () => {
  it('drops the shot but nothing else, and links to the shot on the produce stage', () => {
    expect(withoutMusicVideoShot(search('a=1&musicVideo=mv-a&musicVideoShot=s&musicVideoSlot=end')).toString()).toBe('a=1');
    expect(musicVideoShotPath({ projectId: 'mv a', sceneId: 'shot-1' })).toBe('/music-video/mv%20a/produce#scene-shot-1');
  });
});
