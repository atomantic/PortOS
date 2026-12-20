/**
 * The title card on a Blender film assembly: where it is drawn (join or look
 * pass), how its windows are placed on an excerpt or lead-in clock, and that the
 * captures are removed. The capture itself drives a browser, so it is doubled.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const capture = vi.hoisted(() => ({
  renderTypographyOverlays: vi.fn(),
  removeCompositionScratch: vi.fn(async () => {}),
}));
vi.mock('../composition/compositionRender.js', () => capture);

const { blenderTitleCardPlan, withBlenderTitleCard } = await import('./titleCard.js');

const card = (extra = {}) => ({ enabled: true, title: 'Example Song', artist: 'Example Artist', startSec: 2, endSec: 8, ...extra });
const project = (titleCard) => ({ id: 'p1', titleCard });
const frame = { jobId: 'job-1', width: 320, height: 180, fps: 24 };

beforeEach(() => {
  capture.renderTypographyOverlays.mockReset().mockImplementation(async ({ cues }) => cues.map((cue) => (
    { path: `/captures/${cue.id}.mov`, startSec: cue.startSec, durationSec: cue.endSec - cue.startSec }
  )));
  capture.removeCompositionScratch.mockClear();
});

describe('blenderTitleCardPlan', () => {
  it('hands a steady card to the film look pass, ending where a baked one would', () => {
    const plan = blenderTitleCardPlan(project(card()), { lookPass: true, filmEndSec: 30 });
    expect(plan).toEqual({ bake: false, pass: { titleCard: expect.objectContaining({ title: 'Example Song', steady: true }), titleCardUntilSec: 30 } });
  });

  it('bakes the card when there is no look pass, the card is unsteady, or there is no card', () => {
    const baked = { bake: true, pass: {} };
    expect(blenderTitleCardPlan(project(card()), { lookPass: false, filmEndSec: 30 })).toEqual(baked);
    expect(blenderTitleCardPlan(project(card({ steady: false })), { lookPass: true, filmEndSec: 30 })).toEqual(baked);
    expect(blenderTitleCardPlan(project(null), { lookPass: true, filmEndSec: 30 })).toEqual(baked);
  });
});

describe('withBlenderTitleCard', () => {
  it('runs the work with no overlays and no capture when nothing is to be drawn', async () => {
    const work = vi.fn(async () => 'joined');
    for (const options of [
      { project: project(null), endSec: 30 },
      { project: project(card()), endSec: 30, bake: false },
      // The window [8, 30) starts as the card's [2, 8) ends.
      { project: project(card()), startSec: 8, endSec: 30 },
      { project: project(card()), endSec: 2 },
    ]) {
      await expect(withBlenderTitleCard({ ...frame, ...options }, work)).resolves.toBe('joined');
    }
    expect(work.mock.calls).toEqual([[[]], [[]], [[]], [[]]]);
    expect(capture.renderTypographyOverlays).not.toHaveBeenCalled();
    expect(capture.removeCompositionScratch).not.toHaveBeenCalled();
  });

  it('places overlays relative to the excerpt window and removes the captures', async () => {
    const work = vi.fn(async () => 'joined');
    await expect(withBlenderTitleCard({ ...frame, project: project(card()), startSec: 3, endSec: 6, filmEndSec: 30 }, work)).resolves.toBe('joined');
    expect(capture.renderTypographyOverlays).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'blender-title-job-1', durationSec: 30, window: { startFrame: 72, endFrame: 144 },
    }));
    expect(work).toHaveBeenCalledWith([{ path: '/captures/title-card.mov', startSec: -1, durationSec: 6 }]);
    expect(capture.removeCompositionScratch).toHaveBeenCalledWith('blender-title-job-1');
  });

  it('clamps the capture to song frame 0 under a lead-in and shifts overlays past it', async () => {
    const work = vi.fn(async () => {});
    await withBlenderTitleCard({ ...frame, project: project(card()), startSec: -2, endSec: 30 }, work);
    expect(capture.renderTypographyOverlays).toHaveBeenCalledWith(expect.objectContaining({ window: { startFrame: 0, endFrame: 720 } }));
    expect(work).toHaveBeenCalledWith([{ path: '/captures/title-card.mov', startSec: 4, durationSec: 6 }]);
  });

  it('removes the captures when the work or the capture fails', async () => {
    const options = { ...frame, project: project(card()), endSec: 30 };
    await expect(withBlenderTitleCard(options, async () => { throw new Error('join failed'); })).rejects.toThrow('join failed');
    expect(capture.removeCompositionScratch).toHaveBeenCalledTimes(1);

    capture.renderTypographyOverlays.mockRejectedValueOnce(new Error('capture failed'));
    const work = vi.fn();
    await expect(withBlenderTitleCard(options, work)).rejects.toThrow('capture failed');
    expect(work).not.toHaveBeenCalled();
    expect(capture.removeCompositionScratch).toHaveBeenCalledTimes(2);
  });
});
