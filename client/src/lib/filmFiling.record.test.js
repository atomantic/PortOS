import { describe, it, expect } from 'vitest';
import { filingParamsOf, withRecordFiling } from './filmFiling.js';

const film = { workId: 'w1', draftId: 'd1', shotId: 's1' };
const mv = { projectId: 'mv-a', sceneId: 'shot-1', slot: 'end' };
const q = (s) => new URLSearchParams(s);

describe('filingParamsOf', () => {
  it('carries the Film shot and the Music Video shot of a record or gallery item', () => {
    expect(filingParamsOf({ raw: { filmShot: film } })).toEqual({ film: 'w1', filmDraft: 'd1', filmShot: 's1' });
    expect(filingParamsOf({ musicVideo: mv }, { keepSlot: true })).toEqual({ musicVideo: 'mv-a', musicVideoShot: 'shot-1', musicVideoSlot: 'end' });
    expect(filingParamsOf({ prompt: 'x' })).toEqual({});
  });
});

describe('withRecordFiling', () => {
  it('files a remix on the record shot when the URL names none', () => {
    expect(withRecordFiling(q('x=1'), { filmShot: film }).toString()).toBe('x=1&film=w1&filmDraft=d1&filmShot=s1');
  });
  it('keeps a shot the URL already names', () => {
    expect(withRecordFiling(q('musicVideo=mv-b&musicVideoShot=z'), { filmShot: film }).toString()).toBe('musicVideo=mv-b&musicVideoShot=z');
  });
  it('replace swaps the previous shot, and a record with no shot clears it', () => {
    const prev = q('film=w9&filmDraft=d9&filmShot=s9&musicVideo=mv-b&musicVideoShot=z&keep=1');
    expect(withRecordFiling(prev, { musicVideo: mv }, { replace: true }).toString()).toBe('keep=1&musicVideo=mv-a&musicVideoShot=shot-1');
    expect(withRecordFiling(prev, { prompt: 'x' }, { replace: true }).toString()).toBe('keep=1');
  });
});
