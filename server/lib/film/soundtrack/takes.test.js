import { describe, expect, it } from 'vitest';
import { FILM_TAKES_MAX, keepTrackTake, removeTrackTake, selectTrackTake, takeLengthNote, takeLimitReason } from './takes.js';

const cue = { role: 'effects', id: 'cue-1', filename: 'long.wav', label: 'Long', origin: 'library', durationSec: 6,
  offsetSec: 0.5, gain: 0.4, muted: true, anchorShotId: 'b', anchorAtSec: 3, endSec: 5 };
const short = { filename: 'short.wav', label: 'Short', origin: 'synth', durationSec: 2 };

describe('Film soundtrack takes (#25167)', () => {
  it('switches audio and leaves the cue where it was, stopping at a shorter take and restoring the length afterwards', () => {
    const switched = selectTrackTake(cue, short);
    expect(switched).toEqual({ ...cue, ...short, endSec: 2, fullEndSec: 5,
      takes: [{ filename: 'long.wav', label: 'Long', origin: 'library', durationSec: 6 }] });
    const restored = selectTrackTake(switched, switched.takes[0]);
    expect(restored).toEqual({ ...cue, takes: [short] });
  });

  it('keeps a length edited while the short take played', () => {
    const edited = { ...selectTrackTake(cue, short), endSec: 1.5 };
    expect(selectTrackTake(edited, edited.takes[0])).toMatchObject({ filename: 'long.wav', endSec: 1.5 });
    expect(selectTrackTake(edited, edited.takes[0])).not.toHaveProperty('fullEndSec');
  });

  it('keeps an alternative without playing it and remembers how it was made when it is picked from the library', () => {
    const kept = keepTrackTake(cue, short);
    expect(kept).toEqual({ ...cue, takes: [short] });
    expect(keepTrackTake(kept, short)).toBe(kept);
    expect(selectTrackTake(kept, { filename: 'short.wav', label: 'short', origin: 'library' })).toMatchObject(short);
    expect(removeTrackTake(kept, 'short.wav')).toEqual(cue);
  });

  it('refuses a take past the cap but never one it already keeps', () => {
    const full = { ...cue, takes: Array.from({ length: FILM_TAKES_MAX }, (_, i) => ({ filename: `t${i}.wav`, label: '' })) };
    expect(takeLimitReason(full, 'new.wav')).toContain(`${FILM_TAKES_MAX}`);
    expect(selectTrackTake(full, { ...short, filename: 'new.wav' })).toBe(full);
    expect(takeLimitReason(full, 't3.wav')).toBe('');
    expect(selectTrackTake(full, full.takes[3]).takes).toHaveLength(FILM_TAKES_MAX);
  });

  it('names a length conflict before the switch', () => {
    expect(takeLengthNote(cue, short)).toBe('This take is 2 s, shorter than the 5 s set for this cue. It will stop when the take ends.');
    expect(takeLengthNote(cue, { ...short, durationSec: 9 })).toBe('');
    const { endSec: _endSec, ...open } = cue;
    expect(takeLengthNote(open, short)).toBe('This take plays for 2 s; the current one plays for 6 s.');
    expect(takeLengthNote(cue, { filename: 'x.wav' })).toContain('not known');
  });
});
