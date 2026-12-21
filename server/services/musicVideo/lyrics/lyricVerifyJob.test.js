import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CANCEL_ALREADY_TERMINAL } from '../../../lib/cancelResponse.js';
import { cancelLyricVerify, startLyricVerify } from './lyricVerifyJob.js';
import { verifyLyricSheet } from './lyricVerify.js';
import { mutateProjectRecord } from '../projects/projects.js';
import { broadcastSse } from '../../../lib/sseUtils.js';

const state = vi.hoisted(() => ({ project: null }));
vi.mock('../requireProject.js', () => ({ requireProject: async () => structuredClone(state.project) }));
vi.mock('../projects/projects.js', () => ({ mutateProjectRecord: vi.fn(async (_id, transform) => {
  const outcome = await transform(state.project);
  state.project = outcome.project;
  return outcome;
}) }));
vi.mock('./lyricVerify.js', () => ({ verifyPrerequisites: async () => 'stem.wav', verifyLyricSheet: vi.fn() }));
vi.mock('../../../lib/sseUtils.js', () => ({ broadcastSse: vi.fn(), attachSseClient: vi.fn(), closeJobAfterDelay: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  state.project = { id: 'p', lyricCues: [{ id: 'c', text: 'bright morning' }], productionReview: { draft: { timingStatus: 'verified', timingNotes: 'Listened' }, alignmentBasis: 'prior' } };
});

describe('placement verification persistence', () => {
  it('leaves existing verification alone until an explicit check finds a suspect line', async () => {
    expect(state.project.productionReview.draft.timingStatus).toBe('verified');
    expect(mutateProjectRecord).not.toHaveBeenCalled();
    verifyLyricSheet.mockResolvedValue({ passed: false, misplacedCues: [{ cueId: 'c', offsetSec: 0.6 }], uncheckedCues: [] });
    await startLyricVerify('p');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'complete' })));
    expect(state.project.lyricCues[0].suspect).toBe(true);
    expect(state.project.productionReview).toMatchObject({ draft: { timingStatus: 'provisional', timingNotes: 'Listened' }, alignmentBasis: null });
  });
  it('never flags a hand-timed line or resets verified timing for it', async () => {
    state.project.lyricCues = [{ id: 'c', text: 'bright morning', words: [{ w: 'bright', startSec: 1, endSec: 2, conf: 'manual' }, { w: 'morning', startSec: 2, endSec: 3, conf: 'manual' }] }];
    verifyLyricSheet.mockResolvedValue({ passed: false, misplacedCues: [{ cueId: 'c', offsetSec: 0.6 }], uncheckedCues: [] });
    await startLyricVerify('p');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'complete' })));
    expect(state.project.lyricCues[0].suspect).toBeUndefined();
    expect(state.project.productionReview.draft.timingStatus).toBe('verified');
  });
  it('marks unchecked lines unconfirmed without resetting verified timing, and a later check that confirms one clears it', async () => {
    state.project.lyricCues = [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }];
    verifyLyricSheet.mockResolvedValue({ passed: false, misplacedCues: [], uncheckedCues: [{ cueId: 'a', text: 'one' }, { cueId: 'b', text: 'two' }] });
    await startLyricVerify('p');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'complete' })));
    expect(state.project.lyricCues).toEqual([{ id: 'a', text: 'one', unconfirmed: true }, { id: 'b', text: 'two', unconfirmed: true }]);
    expect(state.project.productionReview.draft.timingStatus).toBe('verified');
    expect(state.project.productionReview.alignmentBasis).toBe('prior');
    vi.clearAllMocks();
    verifyLyricSheet.mockResolvedValue({ passed: false, misplacedCues: [], uncheckedCues: [{ cueId: 'b', text: 'two' }] });
    await startLyricVerify('p');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'complete' })));
    expect(state.project.lyricCues).toEqual([{ id: 'a', text: 'one' }, { id: 'b', text: 'two', unconfirmed: true }]);
    expect(state.project.productionReview.draft.timingStatus).toBe('verified');
  });
  it('writes nothing when no line is misplaced, unchecked or previously unconfirmed', async () => {
    verifyLyricSheet.mockResolvedValue({ passed: true, misplacedCues: [], uncheckedCues: [] });
    await startLyricVerify('p');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'complete' })));
    expect(mutateProjectRecord).not.toHaveBeenCalled();
  });
  it('does not overwrite an edit made between the final read and the write lock', async () => {
    verifyLyricSheet.mockResolvedValue({ misplacedCues: [{ cueId: 'c' }] });
    mutateProjectRecord.mockImplementationOnce(async (_id, transform) => {
      state.project.lyricCues[0].text = 'new lyric';
      return transform(state.project);
    });
    await startLyricVerify('p');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'error', code: 'LYRIC_VERIFY_CHANGED' })));
    expect(state.project.lyricCues[0]).toEqual({ id: 'c', text: 'new lyric' });
    expect(state.project.productionReview.draft.timingStatus).toBe('verified');
  });
  it('refuses a cancel once the cue save has begun, and still completes', async () => {
    verifyLyricSheet.mockResolvedValue({ misplacedCues: [{ cueId: 'c' }] });
    let answer;
    mutateProjectRecord.mockImplementationOnce(async (_id, transform) => {
      answer = cancelLyricVerify(broadcastSse.mock.calls[0][0].id);
      const outcome = await transform(state.project);
      state.project = outcome.project;
      return outcome;
    });
    await startLyricVerify('p');
    await vi.waitFor(() => expect(broadcastSse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'complete' })));
    expect(answer).toBe(CANCEL_ALREADY_TERMINAL);
    expect(state.project.lyricCues[0].suspect).toBe(true);
  });
});
