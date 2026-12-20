import { describe, it, expect } from 'vitest';
import { anchorShotsToSungLyrics, dropStaleStoryboardRows, productionReadiness, productionAlignmentBasis, approveProductionStage, carryProductionApprovals, carryShotLocks, clipLocks } from './productionReview.js';
import { addScenes, applySceneUpdate, mergeNextScene, removeScene, replaceScenes, splitScene } from './projects/projectsLogic.js';

import { summarizeMusicVideoProject } from '../../lib/musicVideo/musicVideoSummary.js';

const WORD_PROBLEM = /bounded, positive-duration word timings/;
const SHOT_PROBLEM = /^Complete timing, action, staging, camera and transition/;
const ANCHOR_PROBLEM = /^Review lyric anchors/;

// A verified vocal song: line windows from the song's line timestamps, words from forced alignment.
function project({ words = [{ w: 'walking', startSec: 0.5, endSec: 1 }, { w: 'home', startSec: 1, endSec: 2.24 }], draftShots = [] } = {}) {
  const base = {
    id: 'p1', audioAnalysis: { durationSec: 8 },
    lyricCues: [{ id: 'c1', text: 'walking home', startSec: 0.6, endSec: 2, words }],
    castAndSets: { status: 'approved', direction: { world: { camera: 'Handheld drift', transitions: 'Hard cut on the downbeat' } } },
    scenes: [
      { sceneId: 's1', label: 'Verse', startSec: 0, endSec: 4, visualIntent: 'She looks up from the monitor', framePrompt: 'Medium shot, desk lamp' },
      { sceneId: 's2', label: 'Outro', startSec: 4, endSec: 8, visualIntent: 'Film spills onto the floor', framePrompt: 'Wide shot' },
    ],
    productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'verified', storyboard: draftShots } },
  };
  return { ...base, productionReview: { ...base.productionReview, alignmentBasis: productionAlignmentBasis(base) } };
}

describe('storyboard readiness after verified lyric timing', () => {
  it('accepts aligned words that run a little past their line window, as the renderer shows them', () => {
    const { storyboard, alignment } = productionReadiness(project());
    expect(alignment.status).toBe('verified');
    expect(storyboard.problems.some((p) => WORD_PROBLEM.test(p))).toBe(false);
  });

  it('still blocks a zero-length or missing word', () => {
    const zero = productionReadiness(project({ words: [{ w: 'walking', startSec: 0.5, endSec: 0.5 }, { w: 'home', startSec: 1, endSec: 2 }] }));
    expect(zero.storyboard.problems.some((p) => WORD_PROBLEM.test(p))).toBe(true);
    const missing = productionReadiness(project({ words: [] }));
    expect(missing.storyboard.problems.some((p) => WORD_PROBLEM.test(p))).toBe(true);
  });

  it('reads Board scenes planned without draft shots as complete, lyric-anchored shots', () => {
    const { storyboard } = productionReadiness(project());
    expect(storyboard.problems.filter((p) => SHOT_PROBLEM.test(p) || ANCHOR_PROBLEM.test(p))).toEqual([]);
    expect(storyboard.shots).toEqual([
      { sceneId: 's1', lyricCueIds: ['c1'], action: 'She looks up from the monitor', staging: 'Medium shot, desk lamp', camera: 'Handheld drift', transition: 'Hard cut on the downbeat' },
      { sceneId: 's2', lyricCueIds: [], action: 'Film spills onto the floor', staging: 'Wide shot', camera: 'Handheld drift', transition: 'Hard cut on the downbeat' },
    ]);
  });

  it('keeps a director-edited draft shot over the derived row', () => {
    const edited = { sceneId: 's1', lyricCueIds: ['c1'], action: 'She laughs', staging: '', camera: 'Close-up', transition: 'Cut' };
    const { storyboard } = productionReadiness(project({ draftShots: [edited] }));
    expect(storyboard.shots[0]).toEqual(edited);
    expect(storyboard.problems).toContain('Complete timing, action, staging, camera and transition for Verse.');
  });
});

describe('the instrumental exception', () => {
  // Uniquely catches the instrumental exception being refused because the song data holds lyric lines.
  it('waives lyrics, timing and anchors even when the song data has unaligned lyrics, and the storyboard approves', () => {
    const vocal = project({ words: [], draftShots: [{ sceneId: 's2', lyricCueIds: ['c1'], action: 'Film spills', staging: 'Wide', camera: 'Locked off', transition: 'Cut' }] });
    const draft = { ...vocal.productionReview.draft, lyricsMode: 'instrumental', timingStatus: 'provisional', cast: 'The director',
      environments: 'Edit room', visualLanguage: 'Analog grain', motionLanguage: 'Slow push-ins', guideArtifactId: 'g1' };
    const ready = { ...vocal, devArtifacts: [{ id: 'g1', mimeType: 'image/png', file: 'guide.png', version: 1 }],
      productionReview: { ...vocal.productionReview, alignmentBasis: null, draft } };
    const art = approveProductionStage(ready, { stage: 'art', basis: productionReadiness(ready).basis.art });
    const before = productionReadiness(art);
    expect(before.alignment.status).toBe('instrumental');
    expect(before.storyboard.problems).toEqual([]);
    expect(before.storyboard.lyricAnchors).toEqual([]);
    const approved = approveProductionStage(art, { stage: 'storyboard', basis: before.basis.storyboard });
    expect(productionReadiness(approved).storyboard.approved).toBe(true);
    // The same project as a vocal cut still needs its lyrics aligned and verified.
    const asVocal = { ...art, productionReview: { ...art.productionReview, draft: { ...draft, lyricsMode: 'vocal' } } };
    expect(productionReadiness(asVocal).storyboard.problems.some((p) => WORD_PROBLEM.test(p))).toBe(true);
  });
});

describe('approving a Board storyboard of derived shots', () => {
  it('writes the derived rows into the draft and stays approved on that revision', () => {
    const planned = project();
    const draft = { ...planned.productionReview.draft, cast: 'The director', environments: 'Edit room', visualLanguage: 'Analog grain',
      motionLanguage: 'Slow push-ins', guideArtifactId: 'g1' };
    const ready = { ...planned, devArtifacts: [{ id: 'g1', mimeType: 'image/png', file: 'guide.png', version: 1 }],
      productionReview: { ...planned.productionReview, draft } };
    const art = approveProductionStage(ready, { stage: 'art', basis: productionReadiness(ready).basis.art });
    const before = productionReadiness(art);
    expect(before.storyboard.problems).toEqual([]);
    const approved = approveProductionStage(art, { stage: 'storyboard', basis: before.basis.storyboard });
    expect(approved.productionReview.draft.storyboard).toEqual(before.storyboard.shots);
    expect(approved.productionReview.shotApprovals).toBeUndefined();
    expect(productionReadiness(approved).storyboard.approved).toBe(true);

    // Uniquely catches a machine-only composition migration staling art and storyboard approvals.
    const composed = { ...approved, composition: { mode: 'composed' } };
    expect(productionReadiness(composed).storyboard.approved).toBe(false);
    const carried = carryProductionApprovals(approved, composed, 'compose footage');
    expect(productionReadiness(carried)).toMatchObject({ art: { approved: true }, storyboard: { approved: true } });
    expect(carried.productionReview.approvals.storyboard.carriedOver).toMatchObject({ reason: 'compose footage' });
    // A later creative change still stales it.
    expect(productionReadiness({ ...carried, concept: 'A new concept' }).storyboard.approved).toBe(false);
  });
});

describe('the director trimming an approved storyboard', () => {
  // An approved three-shot board: s1 0-4, s2 4-6, s3 6-8.
  function approvedBoard() {
    const planned = project();
    const scenes = [planned.scenes[0], { ...planned.scenes[1], sceneId: 's2', label: 'Insert', endSec: 6 },
      { ...planned.scenes[1], sceneId: 's3', startSec: 6, endSec: 8 }];
    const draft = { ...planned.productionReview.draft, cast: 'The director', environments: 'Edit room', visualLanguage: 'Analog grain',
      motionLanguage: 'Slow push-ins', guideArtifactId: 'g1' };
    const ready = { ...planned, scenes, devArtifacts: [{ id: 'g1', mimeType: 'image/png', file: 'guide.png', version: 1 }],
      productionReview: { ...planned.productionReview, draft } };
    const art = approveProductionStage(ready, { stage: 'art', basis: productionReadiness(ready).basis.art });
    return approveProductionStage(art, { stage: 'storyboard', basis: productionReadiness(art).basis.storyboard });
  }

  it('keeps an approved storyboard current through a cut, retiming, and frame prompt change', () => {
    const cut = removeScene(approvedBoard(), 's2');
    expect(cut.productionReview.draft.storyboard.map((shot) => shot.sceneId)).toEqual(['s1', 's3']);
    expect(productionReadiness(cut).storyboard.shotLocks).toEqual({ s1: 'locked', s3: 'locked' });
    // Shot wording and timing may be refined without locking the reference frame.
    const { project: stretched } = applySceneUpdate(cut, 's1', { endSec: 6 });
    expect(productionReadiness(stretched).storyboard).toMatchObject({ approved: true, unlocked: [], shotLocks: { s1: 'locked', s3: 'locked' } });
    const { project: redrawn } = applySceneUpdate(stretched, 's1', { framePrompt: 'Close-up, desk lamp' });
    expect(productionReadiness(redrawn).storyboard).toMatchObject({ approved: true, unlocked: [] });
  });

  it('keeps the merged shot still locked when two shots are joined', () => {
    const { project: merged } = mergeNextScene(approvedBoard(), 's1');
    expect(productionReadiness(merged).storyboard.shotLocks).toEqual({ s1: 'locked', s3: 'locked' });
  });

  // Uniquely catches new shots staling the whole-board approval that was all that locked the old ones.
  it('keeps the approved shots locked when the planner adds shots, and leaves the new ones open', () => {
    const board = approvedBoard();
    const { project: added, scenes: [fresh] } = addScenes(board, [{ label: 'Tag', startSec: 8, endSec: 9, visualIntent: 'Lights out', framePrompt: 'Black' }]);
    expect(productionReadiness(carryShotLocks(board, added)).storyboard.shotLocks)
      .toEqual({ s1: 'locked', s2: 'locked', s3: 'locked', [fresh.sceneId]: 'open' });
  });

  // Uniquely catches a lyric anchor dropped from a row slipping past the board check.
  it('still blocks the board on a storyboard row that drops its lyric anchor', () => {
    const board = approvedBoard();
    const rows = board.productionReview.draft.storyboard.map((shot) => shot.sceneId === 's1' ? { ...shot, lyricCueIds: [] } : shot);
    const unanchored = productionReadiness({ ...board, productionReview: { ...board.productionReview,
      draft: { ...board.productionReview.draft, storyboard: rows } } }).storyboard;
    expect(unanchored.approved).toBe(false);
    expect(unanchored.problems).toContain('Review lyric anchors for Verse.');
  });
});

describe('locking shots one at a time', () => {
  function artApproved() {
    const planned = project();
    const scenes = [planned.scenes[0], { ...planned.scenes[1], sceneId: 's2', label: 'Insert', endSec: 6 },
      { ...planned.scenes[1], sceneId: 's3', startSec: 6, endSec: 8 }];
    const draft = { ...planned.productionReview.draft, cast: 'The director', environments: 'Edit room', visualLanguage: 'Analog grain',
      motionLanguage: 'Slow push-ins', guideArtifactId: 'g1' };
    const ready = { ...planned, scenes, devArtifacts: [{ id: 'g1', mimeType: 'image/png', file: 'guide.png', version: 1 }],
      productionReview: { ...planned.productionReview, draft } };
    return approveProductionStage(ready, { stage: 'art', basis: productionReadiness(ready).basis.art });
  }

  it('keeps the board approved while shot prompts and clip selections change', () => {
    const art = artApproved();
    const approved = approveProductionStage(art, { stage: 'storyboard', basis: productionReadiness(art).basis.storyboard });
    expect(productionReadiness(approved).storyboard.shotLocks).toEqual({ s1: 'locked', s2: 'locked', s3: 'locked' });
    // Marking a clip as code-rendered only relabels it on the board: the board stays approved.
    const coded = applySceneUpdate(approved, 's3', { codeClip: true }).project;
    expect(productionReadiness(coded).storyboard.approved).toBe(true);
    // The mark belongs to the clip it was set on: choosing another clip drops it.
    expect(applySceneUpdate(coded, 's3', { videoHistoryId: 'ai-clip' }).updated.codeClip).toBeUndefined();
    expect(applySceneUpdate(coded, 's3', { prompt: 'Same clip, new words' }).updated.codeClip).toBe(true);
    const { project: edited } = applySceneUpdate(approved, 's2', { prompt: 'ASCII-art music video on the CRT' });
    const board = productionReadiness(edited).storyboard;
    expect(board).toMatchObject({ approved: true, unlocked: [] });
    expect(edited.productionReview.shotApprovals).toBeUndefined();
    // Picking another clip take is the shot's output, not a board revision.
    const { project: retaken } = applySceneUpdate(edited, 's1', { videoHistoryId: 'clip-2' });
    expect(productionReadiness(retaken).storyboard.approved).toBe(true);
  });

  // Uniquely catches a board approved before per-shot locks shipped dropping to "N shots not locked"
  // once a change carries its locks onto the shots, or those locks not outliving the approval going stale.
  it('keeps an earlier whole-board approval as a lock on every shot it covers', () => {
    const art = artApproved();
    const approved = approveProductionStage(art, { stage: 'storyboard', basis: productionReadiness(art).basis.storyboard });
    const { shotApprovals: _none, ...review } = approved.productionReview;
    const legacy = { ...approved, productionReview: review };
    expect(productionReadiness(legacy).storyboard).toMatchObject({ approved: true, unlocked: [] });
    const carried = carryShotLocks(legacy, legacy);
    expect(Object.keys(carried.productionReview.shotApprovals)).toEqual(['s1', 's2', 's3']);
    const { project: edited } = applySceneUpdate(carried, 's2', { prompt: 'Rewritten after the board was approved' });
    expect(productionReadiness(edited).storyboard.shotLocks).toEqual({ s1: 'locked', s2: 'changed', s3: 'locked' });
  });

  // Uniquely catches a legacy clip lock no longer reading as locked, or surviving a swapped clip.
  it('reads a legacy clip lock as locked until its clip or still changes', () => {
    const art = artApproved();
    const approved = approveProductionStage(art, { stage: 'storyboard', basis: productionReadiness(art).basis.storyboard });
    const { project: rendered } = applySceneUpdate(approved, 's2', { videoHistoryId: 'clip-1' });
    const legacy = { ...rendered, productionReview: { ...rendered.productionReview, clipApprovals: { s2: { videoHistoryId: 'clip-1' } } } };
    expect(clipLocks(legacy).s2).toBe('locked');
    expect(clipLocks(applySceneUpdate(legacy, 's2', { videoHistoryId: 'clip-2' }).project).s2).toBe('changed');
  });
});

describe('derived shot transitions', () => {
  it('takes the treatment entry and exit, else a plain cut, when the direction has no world', () => {
    const base = project();
    const photographic = { ...base, castAndSets: { status: 'approved', direction: { look: 'Analog film' } },
      scenes: [{ ...base.scenes[0], camera: { move: 'locked-off' }, direction: { transitionIn: 'match cut from the monitor glow', transitionOut: 'whip to the reel' } },
        { ...base.scenes[1], camera: { move: 'locked-off' } }] };
    const { storyboard } = productionReadiness(photographic);
    expect(storyboard.shots.map(s => s.transition)).toEqual(['Entry: match cut from the monitor glow. Exit: whip to the reel', 'Cut']);
    expect(storyboard.problems.filter(p => SHOT_PROBLEM.test(p))).toEqual([]);
  });
});

describe('lyric anchors follow the singing', () => {
  // The line window opens at 3.5 (where the line before ended); its first word is sung at 5.
  const cue = { id: 'c2', text: 'if you think this is slop', startSec: 3.5, endSec: 7, words: [{ w: 'if', startSec: 5, endSec: 5.4 }, { w: 'slop', startSec: 6, endSec: 6.8 }] };
  function board(shots) {
    const base = project({ draftShots: shots });
    return { ...base, lyricCues: [...base.lyricCues, cue], scenes: [base.scenes[0], { ...base.scenes[1], startSec: 4, endSec: 4.9, sceneId: 's2', label: 'Drummer' },
      { ...base.scenes[1], sceneId: 's3', label: 'Singer', startSec: 4.9, endSec: 8 }] };
  }
  const row = (sceneId, lyricCueIds) => ({ sceneId, lyricCueIds, action: 'a', staging: 'b', camera: 'c', transition: 'Cut' });

  // Uniquely catches a shot in the instrumental gap before a line being held to that line's anchor.
  it('anchors a line to the shots its words are sung over, not the gap before them, and names what to fix', () => {
    const stale = board([row('s1', ['c1']), row('s2', ['c2']), row('s3', [])]);
    const { storyboard } = productionReadiness(stale);
    expect(storyboard.problems.filter((p) => ANCHOR_PROBLEM.test(p))).toEqual(['Review lyric anchors for Singer.']);
    expect(storyboard.lyricAnchors).toEqual([{ sceneId: 's3', sung: ['if you think this is slop'], anchored: [] }]);
    const fixed = anchorShotsToSungLyrics(stale, ['s3']);
    expect(fixed.productionReview.draft.storyboard.find((shot) => shot.sceneId === 's3').lyricCueIds).toEqual(['c2']);
    expect(productionReadiness(fixed).storyboard.lyricAnchors).toEqual([]);
  });

  // Uniquely catches a retimed shot keeping the lyric and anchor of the span it left.
  it('moves the lyric and its anchor with a retimed shot', () => {
    const swapped = board([row('s1', ['c1']), row('s2', []), row('s3', ['c2'])]);
    const { project: next } = applySceneUpdate(swapped, 's2', { endSec: 6 });
    expect(next.scenes.find((scene) => scene.sceneId === 's2').lyricText).toBe('if you think this is slop');
    expect(next.productionReview.draft.storyboard.find((shot) => shot.sceneId === 's2').lyricCueIds).toEqual(['c2']);
    const { project: back } = applySceneUpdate(next, 's2', { endSec: 4.9 });
    expect(back.scenes.find((scene) => scene.sceneId === 's2').lyricText).toBeNull();
    expect(back.productionReview.draft.storyboard.find((shot) => shot.sceneId === 's2').lyricCueIds).toEqual([]);
  });
});

describe('storyboard rows stay bound to the shots on the board', () => {
  const row = (sceneId, extra = {}) => ({ sceneId, lyricCueIds: [], action: 'Reels spin', staging: 'Wide', camera: 'Locked off', transition: 'Cut', ...extra });

  // Uniquely catches a row left from a cut shot holding the board until someone binds it to a shot that no longer exists.
  it('names rows left from deleted shots and removes them in one go, keeping unbound rows to bind', () => {
    const left = project({ draftShots: [row('s1', { lyricCueIds: ['c1'] }), row('gone', { startSec: 2, endSec: 3.5, action: 'Skid across the floor' }), { ...row(null), id: 'draft-9' }] });
    const { storyboard } = productionReadiness(left);
    expect(storyboard.staleRows).toEqual([{ id: null, sceneId: 'gone', startSec: 2, endSec: 3.5, action: 'Skid across the floor' }]);
    expect(storyboard.problems).toContain('Remove 1 storyboard row left from deleted shots.');
    expect(storyboard.problems).toContain('Bind every draft shot to a real Board scene.');
    const cleaned = dropStaleStoryboardRows(left);
    expect(cleaned.productionReview.draft.storyboard.map((shot) => shot.sceneId)).toEqual(['s1', null]);
    expect(productionReadiness(cleaned).storyboard.staleRows).toEqual([]);
    expect(dropStaleStoryboardRows(cleaned)).toBe(cleaned);
  });

  // Uniquely catches a split leaving its row on the whole old span while the new piece has none.
  it('splits the row with the shot: each piece keeps the direction, anchored to its own lines', () => {
    const board = project({ draftShots: [row('s1', { id: 'r1', startSec: 0, endSec: 4, lyricCueIds: ['c1'] }), row('s2')] });
    const { project: split, scenes: [first, second] } = splitScene(board, 's1', { atSec: 2.5 });
    const rows = split.productionReview.draft.storyboard;
    expect(rows.map((shot) => shot.sceneId)).toEqual([first.sceneId, second.sceneId, 's2']);
    expect(rows[0]).toMatchObject({ id: 'r1', startSec: 0, endSec: 2.5, lyricCueIds: ['c1'], action: 'Reels spin' });
    expect(rows[1]).toMatchObject({ id: `shot-${second.sceneId}`, startSec: 2.5, endSec: 4, lyricCueIds: [], action: 'Reels spin' });
    const { storyboard } = productionReadiness(split);
    expect(storyboard.staleRows).toEqual([]);
    expect(storyboard.problems.filter((p) => ANCHOR_PROBLEM.test(p))).toEqual([]);
  });

  it('drops the rows of shots a re-plan replaces', () => {
    const board = project({ draftShots: [row('s1'), row('s2')] });
    const { project: replanned } = replaceScenes(board, [{ label: 'Verse', startSec: 0, endSec: 4 }, { label: 'New', startSec: 4, endSec: 6, visualIntent: 'x' }, { label: 'Tag', startSec: 6, endSec: 8, visualIntent: 'y' }]);
    expect(replanned.productionReview.draft.storyboard.map((shot) => shot.sceneId)).toEqual(['s1']);
  });
});

describe('naming the shots behind Shot coverage and Shot details', () => {
  // Uniquely catches a cutaway with no camera note blocking the board it was locked on.
  it('lets a Board shot leave its camera blank', () => {
    const planned = project({ draftShots: [{ sceneId: 's1', lyricCueIds: ['c1'], action: 'She looks up', staging: 'Desk', camera: '', transition: 'Cut' }] });
    const bare = { ...planned, castAndSets: { status: 'approved', direction: { world: {} } } };
    const { storyboard } = productionReadiness(bare);
    expect(storyboard.incompleteShots).toEqual([]);
    expect(storyboard.problems.filter((p) => SHOT_PROBLEM.test(p))).toEqual([]);
  });

  // Uniquely catches the coverage and details checks failing a board without saying which shot to fix.
  it('names the shot at each gap, overlap and song-end mismatch, and what each incomplete shot is missing', () => {
    const base = project();
    const scenes = [{ ...base.scenes[0], endSec: 3 }, { ...base.scenes[1], sceneId: 's2', label: 'Insert', startSec: 3.5, endSec: 5 },
      { ...base.scenes[1], sceneId: 's3', label: 'Outro', startSec: 4.8, endSec: 8.5, visualIntent: '' }];
    const { storyboard } = productionReadiness({ ...base, scenes });
    expect(storyboard.coverage).toEqual([
      { sceneId: 's2', issue: 'gap', startSec: 3, endSec: 3.5 },
      { sceneId: 's3', issue: 'overlap', startSec: 4.8, endSec: 5 },
      { sceneId: 's3', issue: 'past-end', startSec: 8, endSec: 8.5 },
    ]);
    expect(storyboard.incompleteShots).toEqual([{ sceneId: 's3', missing: ['an end inside the song', 'action'] }]);
    expect(productionReadiness(base).storyboard).toMatchObject({ coverage: [], incompleteShots: [] });
  });

  // Uniquely catches the storyboard refusing the last frame the Blender film check requires: such a film passed neither.
  it('accepts a Blender film whose last shot ends on the frame holding the end of an off-grid song', () => {
    const base = project();
    const board = (durationSec, endSec, film = {}) => productionReadiness({ ...base, ...film, audioAnalysis: { durationSec },
      scenes: [base.scenes[0], { ...base.scenes[1], endSec }] }).storyboard;
    const film = (durationSec, endSec, fps = 24) => board(durationSec, endSec, { composition: { mode: 'blender' }, blender: { settings: { fps } } });
    // 8.03 s is 192.72 frames at 24 fps and 96.36 at 12: the film ends on frame 193 or 97.
    expect(film(8.03, 8.041667)).toMatchObject({ coverage: [], incompleteShots: [] });
    expect(film(8.03, 8.083333, 12)).toMatchObject({ coverage: [], incompleteShots: [] });
    // One frame further is past the song, and a Board shot keeps its strict end.
    expect(film(8.03, 8.083333).incompleteShots).toEqual([{ sceneId: 's2', missing: ['an end inside the song'] }]);
    expect(board(8.03, 8.041667).incompleteShots).toEqual([{ sceneId: 's2', missing: ['an end inside the song'] }]);
  });
});


describe('Blender film legacy clip locks', () => {
  it('has no video approval stage for mirrored code shots, preserving footage-only modes (#15785)', () => {
    const shot = { sceneId: 'film-shot', visualLayer: 'code', startSec: 0, endSec: 4 };
    const locks = { 'film-shot': 'locked' };
    for (const mode of ['blender', 'composed', 'document']) {
      expect(clipLocks({ scenes: [shot], composition: { mode } }, locks)).toEqual({ 'film-shot': null });
    }
    for (const mode of ['concat', 'code']) {
      expect(clipLocks({ scenes: [shot], composition: { mode } }, locks)).toEqual({ 'film-shot': 'open' });
    }
  });
});

describe('lyric timing verification basis', () => {
  const verified = (edit) => {
    const p = project();
    const base = { ...p, audioAnalysis: { durationSec: 8, sections: [{ label: 'verse', startSec: 0, endSec: 8 }], beats: [0, 1, 2] }, lyricMarkers: [] };
    return productionReadiness(edit({ ...base, productionReview: { ...base.productionReview, alignmentBasis: productionAlignmentBasis(base) } })).alignment.status;
  };

  it('survives a section rename, a lyric marker and a nudged beat grid, which move no word', () => {
    expect(verified((p) => p)).toBe('verified');
    expect(verified((p) => ({ ...p, audioAnalysis: { ...p.audioAnalysis, sections: [{ label: 'chorus', startSec: 0, endSec: 8 }] } }))).toBe('verified');
    expect(verified((p) => ({ ...p, lyricMarkers: [{ type: 'section', label: 'Chorus', atSec: 3 }] }))).toBe('verified');
    expect(verified((p) => ({ ...p, audioAnalysis: { ...p.audioAnalysis, beats: [0.1, 1.1, 2.1] } }))).toBe('verified');
  });

  it('goes stale when a word time moves, a word changes or the audio is replaced', () => {
    const cue = (p, patch) => ({ ...p, lyricCues: [{ ...p.lyricCues[0], ...patch }] });
    expect(verified((p) => cue(p, { words: [{ w: 'walking', startSec: 0.6, endSec: 1 }, p.lyricCues[0].words[1]] }))).toBe('stale');
    expect(verified((p) => cue(p, { text: 'walking away' }))).toBe('stale');
    expect(verified((p) => ({ ...p, uploadedAudioFilename: 'other.wav' }))).toBe('stale');
    expect(verified((p) => ({ ...p, audioAnalysis: { ...p.audioAnalysis, durationSec: 9 } }))).toBe('stale');
  });

  it('keeps a project verified under the pre-split basis (whole storyboard source) verified', () => {
    // Literal produced by the previous formula for this exact fixture.
    const legacyBasis = 'a9e8c47ecf5265a35459eaefe63a76dd';
    const p = project();
    const legacy = { ...p, audioAnalysis: { durationSec: 8, sections: [{ label: 'verse', startSec: 0, endSec: 8 }], beats: [0, 1, 2] }, lyricMarkers: [],
      productionReview: { ...p.productionReview, alignmentBasis: legacyBasis } };
    expect(productionReadiness(legacy).alignment.status).toBe('verified');
    expect(productionReadiness({ ...legacy, uploadedAudioFilename: 'other.wav' }).alignment.status).toBe('stale');
  });
});

describe('readiness problem codes', () => {
  it('tags each problem with a stable code and shot while problems keeps the same sentences', () => {
    const p = project();
    const bare = { ...p, scenes: [{ sceneId: 's1', label: 'Verse', startSec: 0, endSec: 4 }], productionReview: { ...p.productionReview, alignmentBasis: null } };
    const { storyboard } = productionReadiness(bare);
    expect(storyboard.problems).toEqual([...new Set(storyboard.problemItems.map((i) => i.message))]);
    const byCode = Object.fromEntries(storyboard.problemItems.map((i) => [i.code, i]));
    expect(byCode['art-unapproved']).toBeTruthy();
    expect(byCode['alignment-unverified'].message).toBe('Lyric alignment is provisional or changed. Listen and verify the current word timings.');
    expect(byCode.coverage).toBeTruthy();
    expect(byCode['shot-incomplete'].sceneId).toBe('s1');
    expect(productionReadiness(bare).proof.problemItems.map((i) => i.code)).toContain('proof-needs-storyboard');
  });
});

it('only surfaces bad-take advice for marks on media the shot uses', () => {
  const still = { sceneId: 'still', startSec: 0, endSec: 2, visualLayer: 'still',
    referenceImageId: 'still.png', videoHistoryId: 'old-video', selectedTakeMarkedBad: true };
  const footage = { sceneId: 'footage', startSec: 2, endSec: 4, visualLayer: 'footage',
    referenceImageId: 'start.png', endImageId: 'end.png', endFrameOff: true, videoHistoryId: 'video', selectedTakeMarkedBad: true };
  const project = { composition: { mode: 'composed' }, audioAnalysis: { durationSec: 4 }, scenes: [still, footage],
    assetMarks: { 'video:old-video': 'bad', 'image:end.png': 'bad' } };
  expect(productionReadiness(project).selectedTakeMarkedBad).toBe(false);
  expect(summarizeMusicVideoProject(project).selectedTakeMarkedBad).toBe(false);
  expect(productionReadiness({ ...project, scenes: [still, { ...footage, endFrameOff: false }] }).selectedTakeMarkedBad).toBe(true);
  expect(productionReadiness({ ...project, assetMarks: { ...project.assetMarks, 'video:video': 'bad' } }).selectedTakeMarkedBad).toBe(true);
});

describe('shot-duplicate-scene readiness (#21543)', () => {
  const codes = (p) => productionReadiness(p).storyboard.problemItems.map((i) => i.code);
  const row = (sceneId) => ({ sceneId, lyricCueIds: [], action: 'a', staging: 's', camera: 'c', transition: 't' });

  it('does not flag a project with no saved draft or a draft without storyboard rows', () => {
    const p = project();
    const noDraft = { ...p, productionReview: { ...p.productionReview, draft: undefined } };
    const noRows = { ...p, productionReview: { ...p.productionReview, draft: { ...p.productionReview.draft, storyboard: undefined } } };
    expect(codes(noDraft)).not.toContain('shot-duplicate-scene');
    expect(codes(noRows)).not.toContain('shot-duplicate-scene');
  });

  it('does not flag draft rows that bind distinct scenes', () => {
    expect(codes(project({ draftShots: [row('s1'), row('s2')] }))).not.toContain('shot-duplicate-scene');
  });

  it('flags two draft rows bound to one scene', () => {
    expect(codes(project({ draftShots: [row('s1'), row('s1')] }))).toContain('shot-duplicate-scene');
  });
});
