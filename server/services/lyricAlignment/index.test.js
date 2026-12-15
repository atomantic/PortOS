import { describe, it, expect, vi } from 'vitest';
import { alignLyricsToAudio, cuesFromLyricsText } from './index.js';
import { encodePcm16Wav } from '../musicVideo/lyrics/lyricAlignCore.js';

const SHEET = '[Verse]\nhello morning\nsecond line';

function loudStem(seconds = 6) {
  const wav = encodePcm16Wav(16000 * seconds);
  for (let i = 0; i < 16000 * seconds; i++) wav.writeInt16LE(5000, 44 + i * 2);
  return wav;
}

const words = (text, start) => text.split(' ').map((w, i) => ({ w, startSec: start + i * 0.5, endSec: start + i * 0.5 + 0.4, conf: 'matched' }));

describe('alignLyricsToAudio', () => {
  it('aligns a lyric sheet to a vocal stem with CTC and no project', async () => {
    const forceAlign = vi.fn(async (_wav, cues) => cues.map((cue, i) => words(cue.text, 1 + i * 2)));
    const decodeAudio = vi.fn(async () => loudStem());
    const result = await alignLyricsToAudio({
      audioPath: 'mix.wav', vocalStemPath: 'stem.wav', lyricsText: SHEET, deps: { decodeAudio, forceAlign },
    });
    expect(decodeAudio).toHaveBeenCalledWith('stem.wav');
    expect(result).toMatchObject({ alignmentSource: 'mms-fa', usedVocalStem: true, sectionLabels: [] });
    expect(result.cues.map((cue) => [cue.text, cue.startSec, cue.endSec])).toEqual([
      ['hello morning', 1, 1.9], ['second line', 3, 3.9],
    ]);
    expect(result.cues[0].words).toHaveLength(2);
  });

  it('falls back to Whisper on the full mix and reports it', async () => {
    const release = vi.fn();
    const transcribe = vi.fn(async () => [
      { text: 'hello', startSec: 1, endSec: 1.4 }, { text: 'morning', startSec: 1.5, endSec: 2 },
      { text: 'second', startSec: 3, endSec: 3.4 }, { text: 'line', startSec: 3.5, endSec: 4 },
    ]);
    const decodeAudio = vi.fn(async () => encodePcm16Wav(16000 * 6));
    const result = await alignLyricsToAudio({
      audioPath: 'mix.wav', lyricsText: SHEET,
      deps: { decodeAudio, resolveTranscriber: async () => ({ kind: 'test', transcribe, release }) },
    });
    expect(decodeAudio).toHaveBeenCalledWith('mix.wav');
    expect(result).toMatchObject({ alignmentSource: 'whisper', usedVocalStem: false });
    expect(result.cues[0].startSec).toBeCloseTo(1, 1);
    expect(release).toHaveBeenCalledOnce();
  });

  it('relabels analysis sections from the sheet markers', async () => {
    const forceAlign = vi.fn(async (_wav, cues) => cues.map((cue, i) => words(cue.text, 1 + i * 2)));
    const result = await alignLyricsToAudio({
      audioPath: 'mix.wav', vocalStemPath: 'stem.wav', lyricsText: SHEET,
      analysis: { sections: [{ startSec: 0, endSec: 6, label: 'Section A' }] },
      deps: { decodeAudio: async () => loudStem(), forceAlign },
    });
    expect(result.sectionLabels).toEqual([{ startSec: 0, endSec: 6, label: 'Verse' }]);
  });

  it('refuses an empty sheet, an unknown line and a cancelled run', async () => {
    await expect(alignLyricsToAudio({ audioPath: 'a.wav', lyricsText: '[Chorus]' })).rejects.toMatchObject({ code: 'NO_LYRICS' });
    const { cues } = cuesFromLyricsText(SHEET);
    await expect(alignLyricsToAudio({ audioPath: 'a.wav', cues, cueId: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(alignLyricsToAudio({
      audioPath: 'a.wav', vocalStemPath: 's.wav', cues, isCancelled: () => true,
      deps: { decodeAudio: async () => loudStem(), forceAlign: vi.fn() },
    })).rejects.toMatchObject({ canceled: true });
  });
});
