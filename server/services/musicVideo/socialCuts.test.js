/**
 * Hook windows for vertical social cuts (#9280): the scoring prefers a sung,
 * lip-synced chorus that says the title, windows never overlap, and a song
 * with no lyric timing (or shorter than a cut) still gets a usable window.
 */
import { describe, expect, it } from 'vitest';
import { kitCutWindows, latestSunoHookStartSec, suggestSocialCuts } from './socialCuts.js';

const line = (text, startSec, endSec) => ({ id: `lc-${startSec}`, text, startSec, endSec });
const scene = (startSec, endSec, shotMode, sectionLabel) => ({ sceneId: `mvs-${startSec}`, startSec, endSec, shotMode, sectionLabel });

// 90 s song: a quiet cutaway verse (0–30), a lip-synced chorus that sings the
// title (30–60), then a loud instrumental-ish outro with sparse lyrics (60–90).
const project = {
  name: 'Example Song',
  audioAnalysis: { durationSec: 90, waveform: Array.from({ length: 90 }, (_, i) => (i < 30 ? 0.2 : i < 60 ? 0.6 : 0.8)) },
  scenes: [scene(0, 30, 'cutaway', 'Verse 1'), scene(30, 60, 'performance', 'Chorus 1'), scene(60, 90, 'cutaway', 'Outro')],
  lyricCues: [
    ...Array.from({ length: 6 }, (_, i) => line(`verse line ${i}`, i * 5, i * 5 + 4)),
    ...Array.from({ length: 6 }, (_, i) => line(i === 1 ? 'this is my example song' : `chorus line ${i}`, 30 + i * 5, 30 + i * 5 + 4)),
    line('outro line', 70, 74),
  ],
};

describe('suggestSocialCuts (#9280)', () => {
  it('ranks the lip-synced chorus that sings the title first, with its reasons', () => {
    const [best] = suggestSocialCuts(project);
    expect(best.startSec).toBeGreaterThanOrEqual(29);
    expect(best.endSec).toBeLessThanOrEqual(60.5);
    expect(best.endSec - best.startSec).toBeGreaterThanOrEqual(15);
    expect(best.reasons).toEqual(expect.arrayContaining(['chorus', 'sings the title']));
    expect(best.label).toMatch(/chorus line|example song/);
  });

  it('returns non-overlapping windows inside the song and within the length bounds', () => {
    const cuts = suggestSocialCuts(project, { count: 5, minSec: 8, maxSec: 12 });
    expect(cuts.length).toBeGreaterThan(1);
    for (const c of cuts) {
      expect(c.startSec).toBeGreaterThanOrEqual(0);
      expect(c.endSec).toBeLessThanOrEqual(90);
      expect(c.endSec - c.startSec).toBeGreaterThanOrEqual(8 - 1e-9);
      expect(c.endSec - c.startSec).toBeLessThanOrEqual(12 + 1e-9);
    }
    const sorted = [...cuts].sort((a, b) => a.startSec - b.startSec);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i].startSec).toBeGreaterThanOrEqual(sorted[i - 1].endSec);
  });

  it('falls back to evenly spaced windows when the song has no lyric timing', () => {
    const cuts = suggestSocialCuts({ ...project, lyricCues: [] }, { count: 2, minSec: 15, maxSec: 20 });
    expect(cuts).toHaveLength(2);
    expect(cuts.every((c) => Math.abs(c.endSec - c.startSec - 20) < 1e-6)).toBe(true);
  });

  it('offers the whole song when it is shorter than a cut, and nothing without a duration', () => {
    expect(suggestSocialCuts({ audioAnalysis: { durationSec: 9 } })).toEqual([{ startSec: 0, endSec: 9, score: 1, label: null, reasons: ['whole song'] }]);
    expect(suggestSocialCuts({})).toEqual([]);
  });
});

// 150 s song with the same chorus twice; `loudest` says which one the waveform favors.
const twoChoruses = (loudest) => ({
  name: 'Example Song',
  audioAnalysis: { durationSec: 150, waveform: Array.from({ length: 150 }, (_, i) => (i >= loudest && i < loudest + 30 ? 0.9 : (i >= 30 && i < 60) || (i >= 110 && i < 140) ? 0.5 : 0.2)) },
  scenes: [scene(0, 30, 'cutaway', 'Verse 1'), scene(30, 60, 'performance', 'Chorus 1'), scene(60, 110, 'cutaway', 'Verse 2'), scene(110, 140, 'performance', 'Chorus 2'), scene(140, 150, 'cutaway', 'Outro')],
  lyricCues: [
    ...Array.from({ length: 6 }, (_, i) => line(`verse line ${i}`, i * 5, i * 5 + 4)),
    ...[30, 110].flatMap((at) => Array.from({ length: 6 }, (_, i) => line(i === 1 ? 'this is my example song' : `chorus line ${i}`, at + i * 5, at + i * 5 + 4))),
  ],
});

describe('kitCutWindows (the windows the publishing kit cuts)', () => {
  it('cuts the vertical from the best hook a Suno Hook can play when the best one opens in the last minute', () => {
    const song = twoChoruses(110);
    const plain = kitCutWindows(song);
    expect(plain.teaser.startSec).toBeGreaterThan(latestSunoHookStartSec(150));
    expect(plain.vertical).toEqual(plain.teaser);

    const hooks = kitCutWindows(song, { sunoHook: true });
    expect(hooks.teaser).toEqual(plain.teaser);
    expect(hooks.vertical.startSec).toBeLessThanOrEqual(90);
    expect(hooks.vertical.reasons).toEqual(expect.arrayContaining(['chorus', 'sings the title']));
  });

  it('keeps the best hook when it already opens in time, and when no window could', () => {
    const early = kitCutWindows(twoChoruses(30), { sunoHook: true });
    expect(early.teaser.startSec).toBeLessThanOrEqual(90);
    expect(early.vertical).toEqual(early.teaser);

    // Under a minute only 0:00 can open a Hook, and this song's first sung line is later than that.
    const short = { audioAnalysis: { durationSec: 40 }, lyricCues: [5, 12, 20, 30].map((at) => line('example line', at, at + 4)) };
    const none = kitCutWindows(short, { sunoHook: true });
    expect(none.teaser.startSec).toBeGreaterThan(0);
    expect(none.vertical).toEqual(none.teaser);
  });
});

describe('hook windows ignore a shot moved before the song', () => {
  it('does not let a leftover song span stretch the song or score a window', () => {
    const moved = { ...project, scenes: [...project.scenes, { ...scene(200, 260, 'performance', 'Chorus 9'), preMusic: { durationSec: 4 } }] };
    expect(suggestSocialCuts(moved)).toEqual(suggestSocialCuts(project));
    expect(kitCutWindows(moved)).toEqual(kitCutWindows(project));
  });
});


describe('planned opening evidence', () => {
  it('annotates the exact musical choices without changing ranking or edit boundaries', () => {
    const plan = { ...project, scenes: project.scenes.map((shot, i) => ({ ...shot, label: `Planned shot ${i}` })) };
    const cuts = suggestSocialCuts(plan, { includeOpeningEvidence: true });
    expect(cuts.map(({ openingShot: _openingShot, ...cut }) => cut)).toEqual(suggestSocialCuts(plan));
    for (const cut of cuts) {
      const shot = plan.scenes.find(s => s.startSec <= cut.startSec && cut.startSec < s.endSec);
      expect(cut.openingShot).toEqual({ label: shot.label, offsetSec: expect.closeTo(cut.startSec - shot.startSec, 3) });
    }
  });

  it('uses the canonical song shot number even when earlier shots have incomplete timing', () => {
    const plan = {
      audioAnalysis: { durationSec: 30 },
      scenes: [
        scene(0, 0),
        scene(1, undefined),
        scene(2, 30),
        { ...scene(0, 30), sceneId: 'before-song', preMusic: { durationSec: 5 } },
      ],
      lyricCues: [line('Opening lyric', 2.25, 17)],
    };
    const options = { minSec: 10, maxSec: 20 };
    const [cut] = suggestSocialCuts(plan, { ...options, includeOpeningEvidence: true });
    expect(cut.openingShot).toEqual({ label: 'Shot 3', offsetSec: 0 });
    const { openingShot: _openingShot, ...range } = cut;
    expect(range).toEqual(suggestSocialCuts(plan, options)[0]);
    const unnamed = { ...plan, scenes: plan.scenes.map(s => s.startSec === 2 ? { ...s, sceneId: undefined } : s) };
    expect(suggestSocialCuts(unnamed, { ...options, includeOpeningEvidence: true })[0].openingShot.label).toBe('Unnamed shot');
  });

  it('reports unknown for gaps or overlapping shots, and ignores stale cold-open spans', () => {
    const short = { audioAnalysis: { durationSec: 9 } };
    for (const scenes of [[scene(1, 9)], [scene(0, 4), scene(0, 9)], [{ ...scene(0, 9), preMusic: { durationSec: 4 } }]]) {
      expect(suggestSocialCuts({ ...short, scenes }, { includeOpeningEvidence: true })[0].openingShot).toBeNull();
    }
    expect(suggestSocialCuts({ ...short, scenes: [scene(0, 9)] }, { includeOpeningEvidence: true })[0].openingShot).toEqual({ label: 'Shot 1', offsetSec: 0 });
  });
});
