import { describe, expect, it } from 'vitest';
import { slotTakeNote } from './musicVideoTakeNote.js';
import { musicVideoFrameModelInput, musicVideoShotModelInput } from './musicVideoShotPrompt.js';

const take = (kind, note, createdAt, extra = {}) => ({ takeId: `t-${kind}-${createdAt}`, kind, assetId: `${kind}-${createdAt}.png`, note, createdAt, ...extra });
const scene = { sceneId: 's1', startSec: 0, endSec: 4, prompt: 'dolly in on the singer', framePrompt: 'harbor at dawn', endFramePrompt: 'the same frame as a sketch' };

describe('slotTakeNote', () => {
  it('reads the note on the slot\'s newest take, per slot', () => {
    const takes = [
      take('image', 'older still note', '2026-01-01T00:00:00Z'), take('image', 'too bright', '2026-01-02T00:00:00Z'),
      take('endImage', 'end note', '2026-01-01T00:00:00Z'), take('video', '  clip note ', '2026-01-03T00:00:00Z'),
    ];
    expect(slotTakeNote({ takes }, 'start')).toBe('too bright');
    expect(slotTakeNote({ takes }, 'end')).toBe('end note');
    expect(slotTakeNote({ takes }, 'clip')).toBe('clip note');
  });

  it('sends nothing when a newer take has no note, and ignores motion references and other slots', () => {
    const takes = [take('image', 'too bright', '2026-01-01T00:00:00Z'), take('image', null, '2026-01-02T00:00:00Z'),
      take('video', 'scaffold note', '2026-01-03T00:00:00Z', { use: 'motion-reference' })];
    expect(slotTakeNote({ takes }, 'start')).toBe('');
    expect(slotTakeNote({ takes }, 'clip')).toBe('');
    expect(slotTakeNote({}, 'start')).toBe('');
    expect(slotTakeNote(null, 'clip')).toBe('');
  });
});

describe('take-note addition', () => {
  const ids = (input) => input.promptAdditions.map((item) => item.id);

  it('labels the note on a start frame, after the repair notes, and on an end frame', () => {
    const start = musicVideoFrameModelInput(null, scene, { fixes: 'too dark', takeNote: 'too bright' });
    expect(ids(start).slice(-2)).toEqual(['repair-notes', 'take-note']);
    expect(start.promptAdditions.at(-1)).toEqual({ id: 'take-note', label: 'Note on the last take', text: 'Change from the previous take: too bright' });
    expect(start.prompt.endsWith('Change from the previous take: too bright')).toBe(true);
    const end = musicVideoFrameModelInput(null, scene, { slot: 'end', takeNote: 'less blur' });
    expect(ids(end).at(-1)).toBe('take-note');
    expect(end.prompt.endsWith('Change from the previous take: less blur')).toBe(true);
    const fromStart = musicVideoFrameModelInput(null, scene, { slot: 'end', fromFrame: true, takeNote: 'less blur' });
    expect(ids(fromStart)).toEqual(['keep-reference', 'take-note']);
  });

  it('adds nothing without a note, and nothing to a refine instruction', () => {
    expect(ids(musicVideoFrameModelInput(null, scene, { takeNote: '  ' }))).not.toContain('take-note');
    const refine = musicVideoFrameModelInput(null, scene, { refine: true, authored: 'remove the hat', takeNote: 'too bright' });
    expect(ids(refine)).toEqual(['edit-instructions']);
  });

  it('labels the note on a clip, separate from the repair notes, including an audio-reactive take', () => {
    const clip = musicVideoShotModelInput(null, scene, { asTyped: true, fixes: 'arm clips', takeNote: 'slower push' });
    expect(ids(clip).slice(-2)).toEqual(['repair-notes', 'take-note']);
    expect(clip.prompt).toContain('Change from the previous take: slower push');
    const reactive = musicVideoShotModelInput(null, scene, { asTyped: true, audioReactive: true, takeNote: 'slower push' });
    expect(ids(reactive)).toContain('take-note');
    expect(ids(musicVideoShotModelInput(null, scene, { asTyped: true }))).not.toContain('take-note');
  });
});
