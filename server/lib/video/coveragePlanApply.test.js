import { describe, expect, it } from 'vitest';
import { planCoverage } from './coveragePlan.js';
import { checkCoveragePlan, moveCoverageCut, setCoverageTake } from './coveragePlanCheck.js';
import { filmCoverageInput, musicVideoCoverageInput } from './coveragePlanInputs.js';
import { coveragePlanApplyRefusal, coveragePlanCutSteps, filmCoverageApply, musicVideoCoverageSteps } from './coveragePlanApply.js';
import { filmScript, filmSpokenLines } from '../film/filmScript.js';

const BODY = 'INT. KITCHEN - NIGHT\n\n[[SHOT ask 4s | close-up on Anna]]\n[[TAKE ask.mp4]]\n[[TAKE ask-b.mp4 | wide]]\n\nANNA\nDid you lock the door?\n\n[[SHOT answer 4s | close-up on Ben]]\n[[TAKE answer.mp4]]\n\nBEN\nI thought you did.';
const clipSeconds = { '/data/videos/ask.mp4': 6, '/data/videos/ask-b.mp4': 6, '/data/videos/answer.mp4': 6 };
const filmInput = (body, extra = {}) => filmCoverageInput(filmScript(body), { startSec: 0, endSec: 8 }, { revision: `film:${body.length}`, clipSeconds, ...extra });

describe('filmCoverageApply', () => {
  it('applies a glance cut, a take change and a nudged cut with Split, Use as default and the cut handle, keeping sync', () => {
    const input = filmInput(BODY, { marks: [{ kind: 'glance', startSec: 2 }] });
    // The director nudges the authored cut two frames later; the answer take keeps its fixed sync.
    const plan = moveCoverageCut(planCoverage(input), input, 2, 2);
    expect(plan.segments.map((seg) => [seg.startTc, seg.takeId, seg.sourceInTc])).toEqual([
      ['00:00:00:00', 'ask:ask.mp4', '00:00:00:00'],
      ['00:00:02:00', 'ask:ask-b.mp4', '00:00:02:00'],
      ['00:00:04:02', 'answer:answer.mp4', '00:00:00:02'],
    ]);
    expect(coveragePlanApplyRefusal(checkCoveragePlan(input, plan))).toBeNull();
    expect(coveragePlanCutSteps(plan, input)).toEqual({ moves: [{ from: 96, to: 98 }], splits: [48], drops: [] });

    const applied = filmCoverageApply(BODY, plan, input);
    expect(applied.edits).toEqual([
      'Move the cut at 00:00:04:00 to 00:00:04:02',
      'Split ask at 00:00:02:00',
      'Use ask-b.mp4 as the default take of ask-2',
      "Start answer's clip at 00:00:00:02",
    ]);
    expect(applied.skipped).toEqual([]);
    expect(applied.splits).toEqual([{ fromId: 'ask', toId: 'ask-2', firstSec: 2, lengthSec: 4.083, video: true }]);
    expect(applied.clipStarts).toEqual({ 'ask-2': 2, answer: 0.083 });
    const shots = filmScript(applied.body).scenes;
    expect(shots.map((shot) => [shot.sceneId, shot.startSec, shot.takes[0].filename])).toEqual([
      ['ask', 0, 'ask.mp4'], ['ask-2', 2, 'ask-b.mp4'], ['answer', 4.083, 'answer.mp4'],
    ]);
    // Ben still speaks when he did before his cut moved (#28660).
    expect(applied.body).toContain('BEN\n(at -0.083s)\nI thought you did.');
    expect(filmSpokenLines(shots).map(({ speaker, atSec }) => [speaker, atSec])).toEqual([['ANNA', 0], ['BEN', 4]]);
    // Re-planned over the applied script (pause cuts off), the same cuts come back as authored and nothing is left to apply.
    const after = filmInput(applied.body, { clipStarts: applied.clipStarts, preferences: { minPauseSec: 10 } });
    const again = planCoverage(after);
    expect(again.segments.map((seg) => [seg.startFrame, seg.takeId, seg.sourceInFrame])).toEqual([[0, 'ask:ask.mp4', 0], [48, 'ask-2:ask-b.mp4', 48], [98, 'answer:answer.mp4', 2]]);
    expect(filmCoverageApply(applied.body, again, after, { clipStarts: applied.clipStarts })).toMatchObject({ body: applied.body, edits: [], skipped: [] });
  });

  it('returns the script with only its cuts moved, and every start the plan gives a shot whose cut moved (#28564)', () => {
    const body = BODY.replace('[[TAKE answer.mp4]]', '[[TAKE ask.mp4]]');
    const clipStarts = { answer: 4.083 };
    const input = filmInput(body, { clipStarts, marks: [{ kind: 'glance', startSec: 2 }] });
    // The plan continues Anna's clip, which starts where the clip of `answer` already does.
    const plan = setCoverageTake(moveCoverageCut(planCoverage(input), input, 2, 2), input, 2, 'ask:ask.mp4');
    const applied = filmCoverageApply(body, plan, input, { clipStarts });
    expect(filmScript(applied.rolledBody).scenes.map((shot) => [shot.sceneId, shot.startSec])).toEqual([['ask', 0], ['answer', 4.083]]);
    expect(applied.clipStarts).toMatchObject({ answer: 4.083 });
    expect(applied.edits).not.toContainEqual(expect.stringMatching(/^Start answer/));
    // Missing coverage gives the shot no start, so its clip is left to the cut.
    expect(filmCoverageApply(body, setCoverageTake(plan, input, 2, null), input, { clipStarts }).clipStarts).not.toHaveProperty('answer');
  });

  it('refuses a stale plan, reports a removed cut and missing coverage instead of acting on them', () => {
    const input = filmInput(BODY, { preferences: { keepAuthoredCuts: false, singleShot: true } });
    const plan = setCoverageTake(planCoverage(input), input, 0, null);
    expect(coveragePlanApplyRefusal(checkCoveragePlan(filmInput(`${BODY}\n`), plan))).toBe('The project changed since this plan was made. Recalculate before applying.');
    expect(coveragePlanApplyRefusal(null)).toBe('Check the plan before applying it.');
    const applied = filmCoverageApply(BODY, plan, input);
    expect(applied.body).toBe(BODY);
    expect(applied.skipped).toEqual([
      'The plan removes the cut at 00:00:04:00; merge those shots by hand if you want it gone.',
      '00:00:00:00–00:00:08:00 has no take (missing coverage): it needs new media, which Apply never requests.',
    ]);
  });
});

describe('musicVideoCoverageSteps', () => {
  it('maps a moved board cut to the start handle and a new cut to Split, naming takes to choose on the cards', () => {
    const project = {
      id: 'mv', updatedAt: 'rev-1',
      scenes: [
        { sceneId: 'verse', startSec: 10, endSec: 15, videoHistoryId: 'v1' },
        { sceneId: 'crowd', startSec: 15, endSec: 20, videoHistoryId: 'v2' },
      ],
    };
    const input = musicVideoCoverageInput(project, { startSec: 10, endSec: 20 }, { marks: [{ kind: 'action', startSec: 17 }] });
    const plan = moveCoverageCut(planCoverage(input), input, 1, 3);
    const { steps, edits, skipped } = musicVideoCoverageSteps(project, plan, input);
    expect(steps).toEqual([{ kind: 'start', sceneId: 'crowd', startSec: 15.125 }, { kind: 'split', sceneId: 'crowd', atSec: 17 }]);
    expect(edits).toEqual(['Move the start of crowd to 00:00:15:03', 'Split crowd at 00:00:17:00 (the new shot starts without a clip)']);
    expect(skipped).toEqual(["00:00:17:00: choose the clip of crowd on the new shot's card."]);
  });
});
