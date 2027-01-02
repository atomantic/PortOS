import { describe, expect, it } from 'vitest';
import { frameTimecode, planCoverage } from './coveragePlan.js';
import { checkCoveragePlan, coveragePlanCsv, coveragePlanLocks, moveCoverageCut, setCoverageException, setCoverageLock, setCoverageTake } from './coveragePlanCheck.js';
import { filmCoverageInput, framingFromText, musicVideoCoverageInput } from './coveragePlanInputs.js';
import { coveragePlanInputSchema } from './coveragePlanValidation.js';
import { filmScript, mergeFilmShot } from '../film/filmScript.js';

const dialogueInput = (over = {}) => ({
  editor: 'film',
  revision: 'draft-1',
  fps: 24,
  window: { startSec: 0, endSec: 8 },
  takes: [
    { id: 'wide', cameraId: 'A', framing: 'wide', move: 'locked-off', subjects: ['ANNA', 'BEN'], syncSec: 0, inSec: 0, outSec: 8 },
    { id: 'anna', cameraId: 'B', framing: 'close', move: 'locked-off', subjects: ['ANNA'], syncSec: 0, inSec: 0, outSec: 8 },
    // A trimmed head: source frame 0 sits at -1s, and only source 1.5s onward is usable.
    { id: 'ben', cameraId: 'C', framing: 'close', move: 'slow-dolly-in', subjects: ['BEN'], syncSec: -1, inSec: 1.5, outSec: 9.5 },
  ],
  cameras: [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
  cues: [
    { kind: 'line', startSec: 0.5, endSec: 3, text: 'Did you lock the door?', speaker: 'ANNA', source: 'observed' },
    { kind: 'line', startSec: 3.8, endSec: 6, text: 'I thought you did.', speaker: 'BEN', source: 'observed' },
  ],
  ...over,
});

const codes = (items) => items.map((item) => item.code);
const tiles = (plan) => plan.segments.reduce((sum, seg) => sum + seg.frames, 0);

// A sung line crossing an authored cut between two Music Video shots (#25122 acceptance).
const words = [['Hold', 13, 13.4], ['me', 13.5, 13.8], ['closer', 13.9, 14.6], ['in', 14.9, 15.1], ['the', 15.15, 15.3], ['dark', 15.35, 17.5]]
  .map(([w, startSec, endSec]) => ({ w, startSec, endSec, conf: 'matched' }));
const musicVideoProject = (cutSec) => ({
  id: 'mv-example',
  updatedAt: '2026-01-01T00:00:00.000Z',
  cameras: [{ id: 'cam-a', name: 'Camera A' }, { id: 'cam-b', name: 'Camera B' }],
  lyricCues: [{ text: 'Hold me closer in the dark', startSec: 13, endSec: 17.5, words }],
  scenes: [
    {
      sceneId: 'verse', label: 'Verse', startSec: 10, endSec: cutSec, shotMode: 'performance', videoHistoryId: 'v-verse',
      shotSheet: { cameraId: 'cam-a', view: 'close-up on the singer' },
      takes: [{ kind: 'video', assetId: 'v-verse', shotInstruction: { shotMode: 'performance', edit: { inSec: 1, outSec: cutSec - 9 }, audioWindow: { startSec: 9, endSec: 17 } } }],
    },
    { sceneId: 'crowd', label: 'Crowd', startSec: cutSec, endSec: 20, videoHistoryId: 'v-crowd', camera: { move: 'slow-dolly-in' }, shotSheet: { cameraId: 'cam-b', view: 'wide of the crowd' } },
  ],
});

describe('frameTimecode', () => {
  it('formats whole frames as HH:MM:SS:FF', () => {
    expect(frameTimecode(0, 24)).toBe('00:00:00:00');
    expect(frameTimecode(82, 24)).toBe('00:00:03:10');
    expect(frameTimecode(3600 * 25 + 61 * 25 + 7, 25)).toBe('01:01:01:07');
  });
});

describe('planCoverage', () => {
  it('cuts in a voiced pause to the answering speaker, with frame-accurate source in/out on a trimmed take', () => {
    const input = dialogueInput();
    const plan = planCoverage(input);
    expect(plan.segments.map((seg) => [seg.startTc, seg.endTc, seg.takeId, seg.cue.kind])).toEqual([
      ['00:00:00:00', '00:00:03:10', 'anna', 'range-start'],
      ['00:00:03:10', '00:00:08:00', 'ben', 'pause'],
    ]);
    const [, answer] = plan.segments;
    expect(answer.reason).toBe('Cut in the 0.80s pause after “Did you lock the door?”, as BEN answers (observed).');
    // Timeline frame 82 plays source frame 106 of a take whose frame 0 sits at -1s.
    expect([answer.sourceInFrame, answer.sourceInTc, answer.sourceOutTc]).toEqual([106, '00:00:04:10', '00:00:09:00']);
    expect(answer.endPose).toBe('settles close');
    expect(answer.available).toEqual(['wide', 'anna', 'ben']);
    expect(checkCoveragePlan(input, plan)).toMatchObject({ ok: true, warnings: [], totalFrames: 192, expectedFrames: 192 });
  });

  it('cuts on a silent glance, then holds the reaction through the silence without a pacing cut inside it', () => {
    const input = dialogueInput({
      cues: [
        { kind: 'glance', startSec: 2, text: 'looks at the door', speaker: 'ANNA', source: 'observed' },
        { kind: 'reaction', startSec: 3, endSec: 7, speaker: 'BEN', source: 'observed' },
        { kind: 'beat', startSec: 5 }, { kind: 'beat', startSec: 6 },
      ],
      preferences: { maxShotSec: 4 },
    });
    const plan = planCoverage(input);
    expect(plan.segments.map((seg) => [seg.startFrame, seg.endFrame, seg.takeId, seg.cue.kind])).toEqual([
      [0, 48, 'wide', 'range-start'],
      [48, 72, 'anna', 'glance'],
      [72, 192, 'ben', 'reaction'],
    ]);
    expect(plan.segments[1].reason).toBe('Cut on the glance by ANNA: “looks at the door” (observed).');
    expect(plan.segments[2].reason).toBe("Cut to BEN's reaction and hold it for 4.00s; silence is a valid hold (observed).");
    expect(plan.segments[2].framing).toBe('close');
    expect(checkCoveragePlan(input, plan).errors).toEqual([]);

    // A manual cut moved into the reaction breaks the hold: an impossible timing, not a creative note.
    const moved = moveCoverageCut(plan, input, 2, 24);
    expect(moved.segments[2].startFrame).toBe(96);
    expect(checkCoveragePlan(input, moved).errors).toMatchObject([{ code: 'HOLD_BROKEN', segmentIndex: 2 }]);
  });

  it('keeps a single continuous shot across authored cuts, and names missing coverage instead of cropping', () => {
    const input = dialogueInput({ preferences: { singleShot: true }, cuts: [{ atSec: 4 }] });
    const plan = planCoverage(input);
    expect(plan.segments).toHaveLength(1);
    // ANNA speaks longest in the range, so her close-up carries the uninterrupted shot.
    expect(plan.segments[0]).toMatchObject({ startFrame: 0, endFrame: 192, takeId: 'anna', coverage: 'available', cue: { kind: 'continuous' } });
    expect(plan.segments[0].reason).toMatch(/single continuous take/);

    const uncovered = { ...input, takes: input.takes.filter((take) => take.id === 'ben') };
    const missing = planCoverage(uncovered);
    expect(missing.segments[0]).toMatchObject({ takeId: null, coverage: 'missing', move: 'locked-off' });
    expect(missing.segments[0].reason).toMatch(/needs new media .*cropping another take cannot reveal an angle it never saw/);
    const check = checkCoveragePlan(uncovered, missing);
    expect(check.ok).toBe(true);
    expect(codes(check.warnings)).toEqual(['MISSING_COVERAGE']);
  });

  it('respects protected holds and rounds every boundary to whole frames that tile the range', () => {
    const input = dialogueInput({ fps: 25, window: { startSec: 0.01, endSec: 7.99 }, holds: [{ startSec: 2, endSec: 5, reason: 'Held look' }] });
    const plan = planCoverage(input);
    expect(plan.segments).toHaveLength(1);
    expect([plan.startFrame, plan.endFrame, tiles(plan)]).toEqual([0, 200, 200]);
    const free = planCoverage({ ...input, holds: [] });
    expect(free.segments.map((seg) => seg.startFrame)).toEqual([0, 85]);
    expect(tiles(free)).toBe(200);
  });

  it('re-plans around locked choices and conserves the total frame count', () => {
    const input = dialogueInput();
    const planned = planCoverage(input);
    const recast = setCoverageLock(setCoverageTake(planned, input, 1, 'wide'), 1, true);
    expect(recast.segments[1]).toMatchObject({ takeId: 'wide', sourceInFrame: 82, manual: true, locked: true });
    const changed = { ...input, cues: [...input.cues, { kind: 'action', startSec: 6.5, text: 'BEN stands', source: 'observed' }], locks: coveragePlanLocks(recast) };
    const replanned = planCoverage(changed);
    expect(replanned.segments.map((seg) => [seg.startFrame, seg.endFrame, seg.takeId, seg.locked])).toEqual([
      [0, 82, 'anna', false],
      [82, 192, 'wide', true],
    ]);
    expect(tiles(replanned)).toBe(192);

    const unlocked = planCoverage({ ...changed, locks: [] });
    expect(unlocked.segments.map((seg) => seg.startFrame)).toEqual([0, 82, 156]);
    expect(unlocked.segments[2].reason).toBe('Cut on the action: “BEN stands” (observed).');
    expect(tiles(unlocked)).toBe(192);
  });
});

describe('checkCoveragePlan', () => {
  it('flags a stale revision, gaps, out-of-bounds trims, broken sync and incompatible moves as errors', () => {
    const input = dialogueInput();
    const plan = planCoverage(input);
    expect(codes(checkCoveragePlan({ ...input, revision: 'draft-2' }, plan).errors)).toEqual(['STALE_REVISION']);

    // Segment 0 recast onto the trimmed take needs source before its usable 1.5s.
    const trimmed = setCoverageTake(plan, input, 0, 'ben');
    expect(checkCoveragePlan(input, trimmed).errors).toMatchObject([{ code: 'OUT_OF_BOUNDS', segmentIndex: 0 }]);

    const broken = { ...plan, segments: [{ ...plan.segments[0], endFrame: 80, sourceOutFrame: 80 }, { ...plan.segments[1], sourceInFrame: 100, move: 'whip-pan' }] };
    expect(codes(checkCoveragePlan(input, broken).errors)).toEqual(['GAP', 'DURATION_MISMATCH', 'SYNC_BROKEN', 'MOVE_INCOMPATIBLE']);
    expect(codes(checkCoveragePlan({ ...input, cameras: [{ id: 'A' }, { id: 'B' }] }, plan).errors)).toEqual(['CAMERA_UNAVAILABLE']);
  });

  it('separates creative warnings from errors and records intentional exceptions', () => {
    const input = dialogueInput({ preferences: { maxLargeMoves: 0 } });
    const plan = setCoverageTake(planCoverage(input), input, 0, 'wide');
    const check = checkCoveragePlan(input, plan);
    expect(check.ok).toBe(true);
    expect(codes(check.warnings)).toEqual(['SMALL_FACE', 'REPEATED_DYNAMIC_MOVES']);
    const excused = checkCoveragePlan(input, setCoverageException(plan, 0, ['SMALL_FACE'], 'Establish the room first'));
    expect(codes(excused.warnings)).toEqual(['REPEATED_DYNAMIC_MOVES']);
    expect(excused.exceptions).toEqual([{ code: 'SMALL_FACE', segmentIndex: 0, note: 'Establish the room first', message: expect.stringMatching(/face will be small/) }]);
    expect(coveragePlanCsv(plan, excused).split('\n')[1]).toMatch(/SMALL_FACE \(intended: Establish the room first\)$/);
  });
});

describe('Music Video and Film inputs', () => {
  it('keeps a sung line across an authored cut between words, with the performance take on its fixed sync', () => {
    const input = musicVideoCoverageInput(musicVideoProject(14.75), { startSec: 10, endSec: 20 });
    expect(input.takes).toEqual([
      { id: 'scene:verse', label: 'Verse', cameraId: 'cam-a', framing: 'close', move: null, syncSec: 9, inSec: 0, outSec: 8 },
      { id: 'scene:crowd', label: 'Crowd', cameraId: 'cam-b', framing: 'wide', move: 'slow-dolly-in', syncSec: 14.75, inSec: 0, outSec: 5.25 },
    ]);
    const plan = planCoverage(input);
    expect(plan.segments.map((seg) => [seg.startTc, seg.takeId, seg.sourceInTc])).toEqual([
      ['00:00:10:00', 'scene:verse', '00:00:01:00'],
      ['00:00:14:18', 'scene:crowd', '00:00:00:00'],
    ]);
    expect(plan.segments[1].reason).toBe('Authored cut at 00:00:14:18 kept. The line “Hold me closer in the dark” carries across it on the fixed soundtrack, between words.');
    expect(codes(checkCoveragePlan(input, plan).warnings)).toEqual(['SMALL_FACE']);
  });

  it('warns when a cut lands mid-word, points at the nearest gap, and accepts a manual correction the media covers', () => {
    const input = musicVideoCoverageInput(musicVideoProject(15), { startSec: 10, endSec: 20 });
    const plan = planCoverage(input);
    expect(plan.segments.map((seg) => seg.startFrame)).toEqual([240, 360]);
    const check = checkCoveragePlan(input, plan);
    expect(check.warnings[0]).toMatchObject({ code: 'CUT_MID_WORD', segmentIndex: 1 });
    expect(check.warnings[0].message).toBe('The camera changes at 00:00:15:00, inside the word “in”. The nearest word gap is at 00:00:15:03.');
    // The crowd clip starts at 15s: pulling the cut back to the earlier gap needs frames it does not have.
    const early = moveCoverageCut(plan, input, 1, -6);
    expect(codes(checkCoveragePlan(input, early).errors)).toEqual(['OUT_OF_BOUNDS']);
    const corrected = moveCoverageCut(plan, input, 1, 3);
    expect(corrected.segments[1]).toMatchObject({ startTc: '00:00:15:03', sourceInTc: '00:00:00:03', manual: true });
    expect(checkCoveragePlan(input, corrected)).toMatchObject({ ok: true, totalFrames: 240 });
    expect(codes(checkCoveragePlan(input, corrected).warnings)).not.toContain('CUT_MID_WORD');
  });

  it('builds Film takes from shot clips and measured voice lines from a current Dialogue track', () => {
    const script = filmScript('INT. KITCHEN - NIGHT\n\n[[SHOT ask 4s | close-up on Anna]]\n[[TAKE ask.mp4]]\n\nANNA\nDid you lock the door?\n\n[[SHOT answer 4s | wide two shot]]\n\nBEN\nI thought you did.');
    const dialogue = { current: true, offsetSec: 0, lines: [{ shotId: 'ask', speaker: 'ANNA', text: 'Did you lock the door?', startSec: 0.5, durationSec: 2.5 }, { shotId: 'answer', speaker: 'BEN', text: 'I thought you did.', startSec: 4.2, durationSec: 1.6 }] };
    const input = filmCoverageInput(script, { startSec: 0, endSec: 8 }, { revision: 'film-1', dialogue });
    expect(input.takes).toEqual([{ id: 'ask:ask.mp4', label: 'ask · ask.mp4', cameraId: null, framing: 'close', move: null, subjects: ['ANNA'], syncSec: 0, inSec: 0, outSec: 4 }]);
    expect(input.cuts).toEqual([{ atSec: 4 }]);
    expect(input.cues.map((cue) => [cue.kind, cue.source, cue.speaker])).toEqual([['line', 'observed', 'ANNA'], ['line', 'observed', 'BEN']]);
    const estimated = filmCoverageInput(script, { startSec: 0, endSec: 8 }, { revision: 'film-1' });
    expect(estimated.cues.map((cue) => [cue.startSec, cue.endSec, cue.source])).toEqual([[0, 4, 'suggested'], [4, 8, 'suggested']]);
    // A merge writes where the second line starts, so the estimate stays what it was (#28660).
    const merged = filmScript(mergeFilmShot('[[SHOT ask 4s]]\nANNA\nDid you lock the door?\n\n[[SHOT answer 4s]]\nBEN\nI thought you did.', 'ask', 'next').body);
    expect(filmCoverageInput(merged, { startSec: 0, endSec: 8 }, { revision: 'film-1' }).cues).toEqual(estimated.cues);
    const plan = planCoverage(input);
    expect(plan.segments.map((seg) => [seg.startTc, seg.takeId, seg.coverage])).toEqual([['00:00:00:00', 'ask:ask.mp4', 'available'], ['00:00:04:00', null, 'missing']]);
    expect(framingFromText('slow dolly in, over the shoulder')).toBe('over-the-shoulder');
  });

  it('uses the draft camera setups (#25113), the shot clip start and opted-in transcript words', () => {
    const script = filmScript('INT. ROOF - DAY\n\n[[SHOT look 4s | close-up]]\n[[TAKE look.mp4]]\n\nANNA\nThere.');
    const finishing = {
      cameras: { setups: [{ id: 'cam-low-pov', name: 'Low handheld POV', shotSize: 'pov', motion: { move: 'handheld' } }], defaultId: 'cam-low-pov' },
      shots: { look: { clipStartSec: 1.5 } },
    };
    const transcript = [{ text: 'There.', startSec: 1.2, endSec: 1.6 }];
    const input = filmCoverageInput(script, { startSec: 0, endSec: 4 }, { revision: 'r', finishing, clipStarts: { look: 1.5 }, transcript });
    expect(input.cameras).toEqual([{ id: 'cam-low-pov', label: 'Low handheld POV' }]);
    expect(input.takes[0]).toMatchObject({ cameraId: 'cam-low-pov', framing: 'pov', move: 'handheld', syncSec: -1.5, inSec: 0, outSec: 5.5 });
    expect(input.cues.filter((cue) => cue.kind === 'word')).toEqual([{ kind: 'word', startSec: 1.2, endSec: 1.6, text: 'There.', source: 'observed' }]);
    expect(planCoverage(input).segments[0]).toMatchObject({ cameraId: 'cam-low-pov', sourceInTc: '00:00:01:12' });
    // A deleted setup is not a camera: the take stays usable rather than being blocked by a dangling id.
    const dangling = filmCoverageInput(script, { startSec: 0, endSec: 4 }, { revision: 'r', finishing: { ...finishing, shots: { look: { camera: { setupId: 'cam-gone' } } } } });
    expect(dangling.takes[0].cameraId).toBeNull();
  });

  it('leaves a retimed or reversed take out, with the reason, in both editors', () => {
    const script = filmScript('INT. HALL - DAY\n\n[[SHOT fast 4s]]\n[[TAKE fast.mp4]]\n\n[[SHOT back 4s]]\n[[TAKE back.mp4]]\n\n[[SHOT plain 4s]]\n[[TAKE plain.mp4]]');
    const film = filmCoverageInput(script, { startSec: 0, endSec: 12 }, { revision: 'r', finishing: { shots: { fast: { speedFps: 24 }, back: { reverse: true } } } });
    const project = { scenes: [
      { sceneId: 'fast', startSec: 0, endSec: 4, videoHistoryId: 'a', speedFps: 24 },
      { sceneId: 'back', startSec: 4, endSec: 8, videoHistoryId: 'b', reverse: true },
      { sceneId: 'plain', startSec: 8, endSec: 12, videoHistoryId: 'c' },
    ] };
    const video = musicVideoCoverageInput(project, { startSec: 0, endSec: 12 });
    for (const [input, ids] of [[film, ['fast:fast.mp4', 'back:back.mp4']], [video, ['scene:fast', 'scene:back']]]) {
      expect(input.takes).toHaveLength(1);
      expect(coveragePlanInputSchema.safeParse(input).success).toBe(true);
      const { leftOut } = planCoverage(input);
      expect(leftOut.map((item) => item.id)).toEqual(ids);
      expect(leftOut.map((item) => item.reason)).toEqual([expect.stringContaining('another speed'), expect.stringContaining('in reverse')]);
    }
  });
});
