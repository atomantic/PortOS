// @vitest-environment node
import { problem, withProblems } from '../test/musicVideoProblems.js';
import { describe, it, expect } from 'vitest';
import { summarizeMusicVideoProject } from '../../../server/lib/musicVideo/musicVideoSummary.js';
import {
  changedFieldsText,
  MUSIC_VIDEO_STAGES, currentProductionRun, deriveNextAction, deriveStages, projectSpend, projectFalSpend, boardJobEstimate, listPreviewSources, describePreviewSourceChange, describeProjectStatus, resolveStageParam, stageChecklist, stageHasChecklist, stepNotes, autopilotStatus, compareMusicVideoProjectsNewestFirst,
} from './musicVideoStages.js';

const APPROVED = { art: { approved: true }, storyboard: { approved: true }, proof: { approved: true }, readyForProduction: true };
const ANALYSIS = { bpm: 120, durationSec: 30, sections: [] };
// Setup is done only once lyrics are in and their timing is verified (or the song is instrumental).
const ART = { cast: 'a', environments: 'b', visualLanguage: 'c', motionLanguage: 'd', guideArtifactId: 'g' };
const LYRICS = { lyricCues: [{ id: 'l1', text: 'la la' }], productionReview: { draft: { timingStatus: 'verified' } } };
// Look is done: the art direction is written and a guide chosen.
const LOOKED = { productionReview: { draft: { timingStatus: 'verified', ...ART } }, devArtifacts: [{ id: 'g' }] };
const scene = (over = {}) => ({ sceneId: 's1', order: 0, prompt: 'a', referenceImageId: 'img', videoHistoryId: 'vid', ...over });
const run = (over = {}) => ({
  id: 'run-1', status: 'running', interrupted: false, limits: { maxGenerations: 12, spendCapUsd: 20 }, usage: { generations: 3, spentUsd: 4.5 }, ...over,
});
const stateOf = (project) => Object.fromEntries(deriveStages(project).stages.map((s) => [s.id, s.state]));

describe('deriveStages / deriveNextAction', () => {
  it('a fresh autopilot project starts at Setup and offers to run autopilot once a track is attached', () => {
    const fresh = { id: 'p', trackId: 't1', automation: { tools: [] }, scenes: [] };
    expect(deriveStages(fresh).current).toBe('setup');
    expect(deriveNextAction(fresh)).toMatchObject({ id: 'kickoff', kind: 'run', disabled: false });
    // With the autopilot blocked (e.g. unsaved creative setup) the action stays visible but disabled, with the reason.
    expect(deriveNextAction(fresh, { kickoffBlockedReason: 'Save the creative setup first.' }))
      .toMatchObject({ id: 'kickoff', disabled: true, reason: 'Save the creative setup first.' });
    // No track: the only useful step is attaching one.
    expect(deriveNextAction({ ...fresh, trackId: null })).toMatchObject({ id: 'goto-setup', kind: 'goto', stage: 'setup' });
    // A hands-on project (no brief) analyzes the song.
    expect(deriveNextAction({ id: 'p', trackId: 't1', scenes: [] })).toMatchObject({ id: 'analyze' });
  });

  it('sends an analyzed song to its lyrics, then to verifying their timing, instead of re-analyzing (#10305 review)', () => {
    const analyzed = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [] };
    expect(deriveStages(analyzed).current).toBe('setup');
    expect(deriveNextAction(analyzed)).toMatchObject({ id: 'import-lyrics', kind: 'goto', stage: 'setup', anchor: 'mv-lyrics-import' });
    const unverified = { ...analyzed, lyricCues: [{ id: 'l1', text: 'la la' }] };
    expect(deriveNextAction(unverified)).toMatchObject({ id: 'verify-timing', kind: 'goto', stage: 'setup', anchor: 'mv-lyric-timing', label: 'Verify lyric timing' });
    expect(deriveNextAction({ ...analyzed, audioAnalysis: null })).toMatchObject({ id: 'analyze' });
  });

  it('reflects an autonomous run in the header next action instead of asking to attach a track', () => {
    const autoRunning = { id: 'p', autonomousRun: { status: 'running', stage: 'lyrics', stages: { lyrics: { step: 'draft' } } } };
    expect(deriveNextAction(autoRunning)).toMatchObject({ id: 'busy', label: 'Writing the lyric draft…', disabled: true });

    const autoAwaiting = { id: 'p', autonomousRun: { status: 'awaiting-approval', awaiting: 'lyrics' } };
    expect(deriveNextAction(autoAwaiting)).toMatchObject({ id: 'review-autonomous', kind: 'open', label: 'Review Lyrics' });

    const autoStopped = { id: 'p', autonomousRun: { status: 'stopped' } };
    expect(deriveNextAction(autoStopped)).toMatchObject({ id: 'resume-autonomous', kind: 'run', label: 'Resume autonomous run' });

    const autoFailed = { id: 'p', autonomousRun: { status: 'failed' } };
    expect(deriveNextAction(autoFailed)).toMatchObject({ id: 'retry-autonomous', kind: 'run', label: 'Retry autonomous run' });
  });

  it('an unplanned autopilot project waiting on Cast & Sets approval offers the approval, a stopped check-in offers to resume, and no check-in offers to start', () => {
    const waiting = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS, automation: {}, castAndSets: { status: 'review' }, scenes: [] };
    // Plan comes before Look: the step is Plan, while the run's own check-in still owns the header.
    expect(deriveStages(waiting).current).toBe('board');
    expect(stateOf(waiting)).toMatchObject({ setup: 'done', board: 'active', 'cast-sets': 'todo' });
    expect(deriveNextAction(waiting)).toMatchObject({ id: 'approve-cast-sets', kind: 'run' });
    expect(deriveNextAction({ ...waiting, castAndSets: { status: 'review', feedbackRenderPlan: { phase: 'ready', keys: ['character'] } } }))
      .toMatchObject({ id: 'review-cast-feedback', kind: 'goto', stage: 'cast-sets', anchor: 'mv-cast-checkin' });

    const notStarted = { ...waiting, castAndSets: null };
    expect(deriveNextAction(notStarted)).toMatchObject({ id: 'kickoff' });
    // A hands-on project plans its shots first.
    expect(deriveNextAction({ ...notStarted, automation: undefined })).toMatchObject({ id: 'plan', kind: 'run', disabled: false });

    const unplanned = { ...waiting, castAndSets: { status: 'approved' }, productionReadiness: { art: { approved: true }, storyboard: { approved: false }, proof: { approved: false }, readyForProduction: false } };
    expect(deriveNextAction(unplanned)).toMatchObject({ id: 'plan' });
    // The planned board is done, so what is left is the Look's own writing, not an approval.
    expect(deriveNextAction({ ...unplanned, scenes: [{ id: 's1' }] })).toMatchObject({ id: 'write-art-direction', stage: 'cast-sets' });

    const interrupted = { ...waiting, castAndSets: { status: 'imaging', interrupted: true } };
    expect(stateOf({ ...interrupted, scenes: [scene({ referenceImageId: null, videoHistoryId: null })], productionReadiness: { art: { approved: false }, storyboard: { approved: false, problems: [] } } })['cast-sets']).toBe('blocked');
    expect(deriveNextAction(interrupted)).toMatchObject({ id: 'resume-cast-sets' });

    const working = { ...waiting, castAndSets: { status: 'imaging' } };
    expect(deriveNextAction(working)).toMatchObject({ id: 'busy', disabled: true });
  });

  it('a live production run owns the project: stop while it runs, resume once it is paused or needs a new basis', () => {
    // Nothing else is done yet — the run still pins the header to Produce.
    const running = { id: 'p', trackId: 't1', scenes: [], productionRuns: [run()] };
    expect(deriveStages(running).current).toBe('produce');
    expect(stateOf(running).produce).toBe('active');
    expect(deriveNextAction(running)).toMatchObject({ id: 'stop-production', runId: 'run-1' });

    const paused = { ...running, productionRuns: [run({ status: 'stopped' })] };
    expect(deriveNextAction(paused)).toMatchObject({ id: 'resume-production', acceptBasis: false });
    const replan = { ...running, productionRuns: [run({ status: 'needs-replan' })] };
    expect(deriveNextAction(replan)).toMatchObject({ id: 'resume-production', acceptBasis: true });
    const interrupted = { ...running, productionRuns: [run({ interrupted: true })] };
    expect(deriveNextAction(interrupted)).toMatchObject({ id: 'resume-production' });
  });

  it('a parked run no longer holds Shots open once every shot is done', () => {
    const finished = { productionReadiness: APPROVED, id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS, scenes: [scene()], renderHistoryId: 'rh-1' };
    const parked = { ...finished, productionRuns: [run({ status: 'awaiting-video' })] };
    expect(stateOf(parked).produce).toBe('done');
    expect(stateOf(parked).review).toBe('done');
    expect(deriveNextAction(parked).id).not.toBe('resume-production');
    expect(autopilotStatus(parked)).toMatchObject({ short: 'Autopilot', tone: 'muted' });
    // A run still working keeps Shots open, and a parked run with shots left still owns the header.
    expect(stateOf({ ...finished, productionRuns: [run()] }).produce).toBe('active');
    const unfinished = { ...parked, renderHistoryId: null, scenes: [scene({ videoHistoryId: null, referenceImageId: null })] };
    expect(deriveNextAction(unfinished)).toMatchObject({ id: 'resume-production' });
  });

  it('walks Storyboard → Make → Final render, then reports a finished project', () => {
    const planned = { ...LOOKED, productionReadiness: APPROVED, id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [scene({ referenceImageId: null, videoHistoryId: null })] };
    expect(deriveStages(planned).current).toBe('produce');
    expect(deriveNextAction(planned)).toMatchObject({ id: 'goto-produce', kind: 'goto', stage: 'produce', anchor: 'mv-generation', label: 'Make the footage' });

    const ready = { ...planned, scenes: [scene()] };
    expect(deriveStages(ready).current).toBe('review');
    expect(deriveNextAction(ready)).toMatchObject({ id: 'render-final', kind: 'run', disabled: false });
    expect(deriveNextAction(ready, { renderBlockedByOther: true })).toMatchObject({ id: 'render-final', disabled: true });
    // A technical problem disables the render even when the approvals read as current.
    expect(deriveNextAction(ready, { readiness: { ...APPROVED, storyboard: { approved: true, technicalProblems: ['Gap.'] }, renderable: false } })).toMatchObject({ id: 'render-final', disabled: true, reason: 'Gap.' });
    expect(deriveNextAction(ready, { renderActive: true, renderProgress: 41.6 })).toMatchObject({ id: 'render-progress', disabled: true, label: 'Rendering… 42%' });

    // A composed render needs its text cues before Make is done.
    const composed = { ...ready, composition: { mode: 'composed', textCues: [] } };
    expect(deriveStages(composed).current).toBe('produce');
    expect(deriveNextAction(composed)).toMatchObject({ id: 'goto-compose', stage: 'produce', anchor: 'mv-composition' });

    // Once the shot sheet is in use, Shots waits on every shot being marked Done there.
    const sheeted = { ...ready, scenes: [scene({ shotSheet: { checked: true } }), scene({ sceneId: 's2', order: 1, shotSheet: { emotion: 'Free' } })] };
    expect(deriveStages(sheeted).current).toBe('produce');
    expect(deriveNextAction(sheeted)).toMatchObject({ id: 'goto-shot-sheet', stage: 'produce', anchor: 'mv-shot-sheet', label: 'Mark shots done' });
    expect(stepNotes(sheeted).produce).toBe('1/2 shots done');
    expect(stageChecklist('produce', sheeted).find((item) => item.id === 'shots-done')).toMatchObject({ done: false, detail: '1 of 2 done.' });
    const allDone = { ...sheeted, scenes: sheeted.scenes.map((entry) => ({ ...entry, shotSheet: { ...entry.shotSheet, checked: true } })) };
    expect(deriveStages(allDone).current).toBe('review');

    const finished = { ...ready, renderHistoryId: 'rh-1' };
    expect(stateOf(finished)).toEqual({ setup: 'done', story: 'todo', 'cast-sets': 'done', board: 'done', previz: 'done', produce: 'done', review: 'done', publish: 'active' });
    // #9281: a rendered project moves on to the release.
    expect(deriveNextAction(finished)).toMatchObject({ id: 'build-publish-kit', kind: 'run', stage: 'publish', label: 'Build the publishing kit' });
    // With the kit built, the header names one platform at a time: the next one not yet posted.
    const kitBuilt = { ...finished, publishKit: { builtAt: '2026-01-01T00:00:00.000Z', posts: { youtube: { url: 'https://example.com/v' } } } };
    const publish = { targets: [{ target: 'youtube', label: 'YouTube' }, { target: 'distrokid', label: 'Spotify (via DistroKid)' }] };
    expect(deriveNextAction({ ...finished, publishKit: { builtAt: '2026-01-01T00:00:00.000Z' } })).toMatchObject({ label: 'Open publishing', anchor: 'mv-publish-kit' });
    expect(deriveNextAction(kitBuilt, { publish })).toMatchObject({ label: 'Next: post to Spotify (via DistroKid) · 1 left', anchor: 'mv-post-distrokid' });
    // Every enabled platform posted: nothing left to do here, and no bulk-post wording.
    const allPosted = { ...kitBuilt, publishKit: { ...kitBuilt.publishKit, posts: { youtube: { url: 'https://example.com/v' }, distrokid: { url: 'https://example.com/s' } } } };
    expect(deriveNextAction(allPosted, { publish })).toMatchObject({ label: 'All posted', anchor: 'mv-publish-kit' });
    expect(stageChecklist('publish', kitBuilt, undefined, publish).find((i) => i.id === 'post-distrokid').action).toEqual({ label: 'Post here', anchor: 'mv-post-distrokid' });
    expect(stateOf({ ...finished, publishKit: { posts: { youtube: { url: 'https://example.com/v' } } } }).publish).toBe('done');
  });

  it('sends a stale final render back to Review with a re-render prompt (#10143)', () => {
    const ready = { audioAnalysis: ANALYSIS, uploadedAudioFilename: 'a.mp3', scenes: [scene()], productionReadiness: APPROVED, renderHistoryId: 'rh-1' };
    const stale = { ...ready, renderDependencyState: { status: 'stale', reasons: ['Selected clip changed'] } };
    expect(deriveStages({ ...ready, renderDependencyState: { status: 'current', reasons: [] } }).current).toBe('publish');
    expect(deriveStages(stale)).toMatchObject({ current: 'review' });
    expect(stateOf(stale).review).toBe('active');
    expect(deriveNextAction(stale)).toMatchObject({ id: 'render-final', label: 'Re-render final video' });
    expect(stageChecklist('review', stale)[0]).toMatchObject({ done: false, detail: 'Final render is out of date — re-render.' });
    expect(stepNotes(stale).review).toBe('Out of date');
    // The project index agrees: a stale render does not finish Final render.
    expect(summarizeMusicVideoProject(stale, APPROVED).stage).toBe('review');
  });

  // Uniquely catches the Shots step note missing the older-character-reference count, or counting by anything but its code (#16473).
  it('counts shots rendered from an older character reference in the Shots note', () => {
    const ready = { audioAnalysis: ANALYSIS, uploadedAudioFilename: 'a.mp3', scenes: [scene()], productionReadiness: APPROVED, renderHistoryId: 'rh-1' };
    const readiness = { ...APPROVED, storyboard: { ...APPROVED.storyboard, adviceItems: [
      { code: 'character-reference-changed', message: 'Shot 1: frame rendered from an older character reference (Ada).', sceneId: 's1' },
      { code: 'other-advice', message: 'Shot 1: frame rendered from an older character reference (Ada).', sceneId: 's1' },
    ] } };
    expect(stepNotes(ready).produce).not.toMatch(/older character reference/);
    expect(stepNotes(ready, readiness).produce).toMatch(/ · 1 from an older character reference$/);
  });

  it('counts Publish per enabled platform, done only when each has a post (#10143)', () => {
    const ready = { audioAnalysis: ANALYSIS, uploadedAudioFilename: 'a.mp3', scenes: [scene()], productionReadiness: APPROVED, renderHistoryId: 'rh-1',
      publishKit: { builtAt: '2026-01-01T00:00:00.000Z', master: { renderHistoryId: 'rh-1' }, copyDraftedAt: '2026-01-02T00:00:00.000Z', posts: { youtube: { url: 'https://example.com/v' } } } };
    const targets = [{ target: 'youtube', label: 'YouTube' }, { target: 'x', label: 'X thread' }, { target: 'reddit', label: 'Reddit' }];
    const publish = { targets, drafts: { x: { summary: {} } } };
    expect(deriveStages(ready, undefined, publish).current).toBe('publish');
    expect(stageChecklist('publish', ready, undefined, publish).map((i) => [i.label, i.done])).toEqual([
      ['Kit built from the current render', true], ['Copy drafted', true],
      ['Posted to every enabled platform (1 of 3)', false],
      ['YouTube: posted', true], ['X thread: draft filled', false], ['Reddit: not started', false],
    ]);
    const all = { ...ready, publishKit: { ...ready.publishKit, posts: { youtube: {}, x: {}, reddit: {} } } };
    expect(deriveStages(all, undefined, publish).stages.find((s) => s.id === 'publish').state).toBe('done');
    // A kit built from an older render is not "from the current render".
    expect(stageChecklist('publish', { ...ready, renderHistoryId: 'rh-2' }, undefined, publish)[0].done).toBe(false);
  });

  it('derives Make for all five render styles (#10139)', () => {
    const bare = { ...LOOKED, productionReadiness: APPROVED, id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [scene({ referenceImageId: null, videoHistoryId: null })] };
    const withMode = (composition) => ({ ...bare, composition });
    // Footage styles still need footage; composed also needs cues.
    expect(deriveStages(withMode({ mode: 'concat' })).current).toBe('produce');
    expect(deriveStages(withMode({ mode: 'composed', textCues: [] })).current).toBe('produce');
    // Eidoverse needs no footage; Make waits on a saved scene.
    expect(deriveStages(withMode({ mode: 'eidoverse' })).current).toBe('produce');
    expect(stageChecklist('produce', withMode({ mode: 'eidoverse' }), APPROVED).map((i) => [i.id, i.done])).toEqual([['approve-storyboard', true], ['composition', false]]);
    expect(stageChecklist('produce', withMode({ mode: 'eidoverse' }), APPROVED).at(-1))
      .toMatchObject({ label: 'Save the Eidoverse scene', done: false, action: { anchor: 'mv-eidoverse-scene' } });
    const saved = withMode({ mode: 'eidoverse', eidoverseScene: { inlineScript: 'scene()' } });
    expect(deriveStages(saved).current).toBe('review');
    expect(stageChecklist('produce', saved, APPROVED).at(-1).done).toBe(true);
    // Code: composed only once generated (or sections exist).
    expect(deriveStages(withMode({ mode: 'code' })).current).toBe('produce');
    expect(stageChecklist('produce', withMode({ mode: 'code' }), APPROVED).at(-1)).toMatchObject({ id: 'composition', done: false });
    expect(deriveStages(withMode({ mode: 'code', codeVideo: { generatedAt: '2026-01-01T00:00:00.000Z', sections: [] } })).current).toBe('review');
    // Document: composed once the document is attached.
    expect(deriveStages(withMode({ mode: 'document' })).current).toBe('produce');
  });

  it('holds Shots open for a Blender film until every shot has a current final render', () => {
    const film = { ...LOOKED, productionReadiness: APPROVED, id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, composition: { mode: 'blender' }, scenes: [scene({ referenceImageId: null, videoHistoryId: null })] };
    // The shot renders are on the server's disk: a record without its count is not done, and needs no footage.
    expect(deriveStages(film).current).toBe('produce');
    expect(stageChecklist('produce', film, APPROVED).map((i) => [i.id, i.done])).toEqual([['approve-storyboard', true], ['composition', false]]);
    expect(stageChecklist('produce', film, APPROVED).at(-1)).toMatchObject({ label: 'Final render for every Blender shot', action: { label: 'Open Blender film', anchor: 'mv-blender-film' } });
    expect(deriveNextAction(film)).toMatchObject({ id: 'goto-compose', stage: 'produce', label: 'Render the Blender shots' });

    // The server attaches the count to every project read (`blenderShots`).
    const partial = { ...film, blenderShots: { total: 80, finalReady: 79, ready: false } };
    expect(deriveStages(partial).current).toBe('produce');
    expect(stageChecklist('produce', partial, APPROVED).at(-1)).toMatchObject({ label: 'Final render for every Blender shot (79 of 80)', done: false });
    expect(stepNotes(partial).produce).toBe('To do: Final render for every Blender shot (79 of 80)');
    expect(stageChecklist('produce', { ...film, blenderShots: { total: 0, finalReady: 0, ready: false } }, APPROVED).at(-1)).toMatchObject({ done: false, detail: 'Sync the shots from the film scripts first.' });
    const ready = { ...film, blenderShots: { total: 80, finalReady: 80, ready: true } };
    expect(deriveStages(ready).current).toBe('review');
    expect(deriveNextAction(ready)).toMatchObject({ id: 'render-final' });
    expect(stepNotes(ready).produce).toBe('80 of 80 finals done');

    // The server's count is the only reading: a final video that has gone out of date does not hide
    // shots that did too, nor stand in for a count the record does not carry.
    const old = { renderHistoryId: 'rh-1', renderDependencyState: { status: 'stale' } };
    expect(deriveStages({ ...partial, ...old }).stages.find((s) => s.id === 'produce').state).not.toBe('done');
    expect(deriveStages({ ...film, ...old }).stages.find((s) => s.id === 'produce').state).not.toBe('done');
  });

  it('treats an approved board with no scenes as missing footage, not vacuously done', () => {
    const empty = { ...LOOKED, productionReadiness: APPROVED, id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [] };
    expect(deriveStages(empty).current).toBe('produce');
    expect(stageChecklist('produce', empty, APPROVED)[0]).toMatchObject({ id: 'footage', done: false });
    expect(deriveNextAction(empty)).toMatchObject({ id: 'goto-produce', label: 'Make the footage' });
  });

  it('does not require scene footage for code-rendered or document projects', () => {
    const bare = { ...LOOKED, productionReadiness: APPROVED, id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [scene({ referenceImageId: null, videoHistoryId: null })] };
    // Make lists no footage row for them; only the composition and its proof remain.
    expect(stageChecklist('produce', { ...bare, composition: { mode: 'code' } }, APPROVED).map((i) => i.id)).toEqual(['approve-storyboard', 'composition']);
    const doc = { ...bare, composition: { mode: 'document' } };
    expect(deriveStages(doc).current).toBe('produce');
    expect(deriveNextAction(doc).label).toBe('Attach a composition');
    expect(deriveStages({ ...doc, composition: { mode: 'document', document: { directory: 'd' } } }).current).toBe('review');
  });

  // Uniquely catches a reopened storyboard still reading as done, or losing its Rework done row.
  it('holds a reopened storyboard open until it is approved again', () => {
    const planned = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS, scenes: [scene()],
      productionReadiness: { art: { approved: false }, storyboard: { approved: false, problems: [] } } };
    const reopened = { ...planned, storyboardReopenedAt: '2026-10-30T00:00:00.000Z' };
    expect(stateOf(reopened).board).not.toBe('done');
    expect(stageChecklist('board', reopened).map((i) => [i.id, i.done])).toEqual([['shots', true], ['storyboard-approved', false]]);
    expect(stageChecklist('board', reopened)[1].action).toEqual({ label: 'Rework done', anchor: 'mv-board-approve' });
    expect(stateOf({ ...reopened, storyboardReopenedAt: null }).board).toBe('done');
  });

  it('keeps the Look open on unwritten direction until the shots have their pictures', () => {
    const planned = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS, scenes: [scene({ referenceImageId: null, videoHistoryId: null })] };
    expect(stateOf({ ...planned, productionReadiness: { art: { approved: false }, storyboard: { approved: false, problems: [] } } })).toMatchObject({ board: 'done', 'cast-sets': 'active' });
  });
});

it('sends a board with no pictures and no written direction to the Look', () => {
  const project = {
    id: 'example', trackId: 'song', audioAnalysis: ANALYSIS, ...LYRICS, scenes: [scene({ referenceImageId: null, videoHistoryId: null })], composition: { mode: 'document', document: { directory: 'draft' } },
    productionReadiness: { art: { approved: false, problems: [] }, storyboard: { approved: false, problems: [] }, proof: { approved: false }, readyForProduction: false },
  };
  expect(stateOf(project)).toMatchObject({ board: 'done', 'cast-sets': 'active', produce: 'done' });
  // Planned shots with no art direction written: build the cast & sets that writes it, rather than "review" nothing.
  expect(deriveNextAction(project)).toMatchObject({ id: 'start-cast-sets', kind: 'run' });
  // A skipped sheet leaves the direction to the director, so the header opens its editor.
  expect(deriveNextAction({ ...project, castAndSets: { status: 'skipped' } }))
    .toMatchObject({ id: 'write-art-direction', stage: 'cast-sets', anchor: 'mv-art-direction-editor' });
  // The proof is optional: with art and storyboard approved the header moves on to rendering.
  const planned = { ...project, ...LOOKED, productionReadiness: { ...APPROVED, proof: { approved: false }, readyForProduction: true } };
  expect(deriveNextAction(planned)).toMatchObject({ id: 'render-final' });
});

// Following the steps in order must never send an earlier step back to not
// done. The animated proof is optional: it never holds Make or the render.
describe('following the tab order', () => {
  // The server's proof basis covers the whole composition (productionReview.js),
  // so an approval holds only while the composition it was given over is unchanged.
  const readinessFor = (project, { art = false, storyboard = false, approvedComposition = null } = {}) => {
    const proof = approvedComposition !== null && approvedComposition === JSON.stringify(project.composition || null);
    return { art: { approved: art, problems: [] }, storyboard: { approved: storyboard, problems: [] }, proof: { approved: proof, problems: [] }, readyForProduction: storyboard };
  };
  const doneSet = (project, readiness) => new Set(deriveStages(project, readiness).stages.filter((s) => s.state === 'done').map((s) => s.id));

  it('walks song → look → storyboard → footage → composition → render without a step going backwards', () => {
    let project = { id: 'p', scenes: [], composition: { mode: 'composed', textCues: [] } };
    let approvals = {};
    const steps = [
      ['setup', () => { project = { ...project, trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS }; }],
      ['cast-sets', () => { project = { ...project, ...LOOKED }; approvals = { ...approvals, art: true }; }],
      ['board', () => { project = { ...project, scenes: [scene({ referenceImageId: null, videoHistoryId: null })] }; approvals = { ...approvals, storyboard: true }; }],
      ['produce', () => { project = { ...project, scenes: [scene()] }; }],
      ['compose', () => { project = { ...project, composition: { ...project.composition, textCues: [{ id: 'c1', text: 'Hello', startSec: 0, endSec: 2 }], grade: { contrast: 1.1 } } }; }],
      ['review', () => { project = { ...project, renderHistoryId: 'rh-1' }; }],
    ];
    let before = doneSet(project, readinessFor(project, approvals));
    for (const [step, apply] of steps) {
      apply();
      const readiness = readinessFor(project, approvals);
      const after = doneSet(project, readiness);
      for (const id of before) expect(after.has(id), `${id} regressed after ${step}`).toBe(true);
      // Each action finishes its own step; footage alone leaves Make open until the typography is added.
      if (step === 'produce') expect(after.has('produce'), 'Make done before its composition').toBe(false);
      else expect(after.has(step === 'compose' ? 'produce' : step), `${step} not done`).toBe(true);
      before = after;
    }
    expect(deriveStages(project, readinessFor(project, approvals)).current).toBe('publish');
  });

  it('a typography edit after proof approval keeps Make done and leaves the unused proof off its list', () => {
    const composition = { mode: 'composed', textCues: [{ id: 'c1', text: 'Hello', startSec: 0, endSec: 2 }] };
    const project = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [scene()], composition };
    Object.assign(project, LOOKED);
    const approvals = { art: true, storyboard: true, approvedComposition: JSON.stringify(composition) };
    expect(deriveStages(project, readinessFor(project, approvals)).current).toBe('review');

    const edited = { ...project, composition: { ...composition, textCues: [...composition.textCues, { id: 'c2', text: 'World', startSec: 2, endSec: 4 }] } };
    const readiness = readinessFor(edited, approvals);
    expect(Object.fromEntries(deriveStages(edited, readiness).stages.map((s) => [s.id, s.state])))
      .toMatchObject({ board: 'done', produce: 'done', review: 'active' });
    expect(deriveNextAction(edited, { readiness })).toMatchObject({ id: 'render-final' });
    expect(stageChecklist('produce', edited, readiness).map((i) => [i.id, i.done, !!i.optional, i.label]))
      .toEqual([['footage', true, false, 'Footage for every shot (1 of 1)'], ['approve-storyboard', true, true, 'Timed storyboard approved (needed before an unattended run)'], ['composition', true, false, 'Timed typography added']]);
  });

  it('counts a composed render\'s own lyrics as its typography, so it asks for no text cues', () => {
    const composition = { mode: 'composed', textCues: [] };
    const lyricCues = [{ text: 'found a shot', startSec: 1, endSec: 2 }];
    const project = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [scene()], composition, lyricCues };
    const readiness = readinessFor(project, { art: true, storyboard: true, approvedComposition: JSON.stringify(composition) });
    expect(stageChecklist('produce', project, readiness).find((i) => i.id === 'composition'))
      .toMatchObject({ done: true, label: 'Lyrics drawn over the footage' });
    expect(deriveNextAction(project, { readiness })).not.toMatchObject({ id: 'goto-compose' });
    // Without timed lyrics there is nothing to draw, so the task still asks for text.
    const bare = { ...project, lyricCues: [] };
    expect(stageChecklist('produce', bare, readinessFor(bare, { art: true, storyboard: true })).find((i) => i.id === 'composition'))
      .toMatchObject({ done: false, label: 'Timed typography added' });
  });

  // Uniquely catches a dismissed typography expectation still asking for text cues in the checklist and header.
  it('stops asking for typography once the director says the video has none', () => {
    const composition = { mode: 'composed', textCues: [], noTypography: true };
    const project = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [scene()], composition, lyricCues: [], lyricOverlayEnabled: false };
    const readiness = readinessFor(project, { art: true, storyboard: true, approvedComposition: JSON.stringify(composition) });
    expect(stageChecklist('produce', project, readiness).find((i) => i.id === 'composition')).toMatchObject({ done: true });
    expect(deriveNextAction(project, { readiness })).not.toMatchObject({ id: 'goto-compose' });
  });

  it('keeps the header on the footage until it is in, unless a run is parked on its pilot proof', () => {
    const project = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [scene({ videoHistoryId: null })] };
    const readiness = readinessFor(project, { art: true, storyboard: true });
    expect(deriveNextAction(project, { readiness })).toMatchObject({ id: 'goto-produce', stage: 'produce' });
    // A run parked on its pilot proof before paid bulk generation still sends the director to that proof.
    const parked = { ...project, productionRuns: [run({ status: 'blocked', pilot: { scenes: [{ sceneId: 's1' }] } })] };
    expect(deriveNextAction(parked, { readiness })).toMatchObject({ id: 'review-production', stage: 'produce', anchor: 'mv-review-proof' });
    // Make lists the optional proof only while such a run needs it.
    expect(stageChecklist('produce', parked, readiness).map((i) => i.label)).toContain('Animated proof (optional)');
    expect(stageChecklist('produce', project, readiness).map((i) => i.label)).not.toContain('Animated proof (optional)');
    const parkedNoPilot = { ...project, productionRuns: [run({ status: 'blocked' })] };
    expect(deriveNextAction(parkedNoPilot, { readiness })).toMatchObject({ id: 'resume-production' });
  });
});

describe('projectSpend', () => {
  it('sums every run and takes the live run\'s cap, falling back to the brief budget', () => {
    const project = {
      automation: { budgetUsd: 50 },
      productionRuns: [run({ id: 'a', status: 'completed', usage: { spentUsd: 1.25 } }), run({ id: 'b', status: 'running', usage: { spentUsd: 2 }, limits: { spendCapUsd: 10 } })],
    };
    expect(projectSpend(project)).toMatchObject({ spentUsd: 3.25, capUsd: 10, autopilot: 3.25, manual: 0, autoReview: 0 });
    expect(projectSpend({ automation: { budgetUsd: 50 }, productionRuns: [] })).toMatchObject({ spentUsd: 0, capUsd: 50 });
    expect(projectSpend({})).toMatchObject({ spentUsd: 0, capUsd: null });
  });

  it('counts manual and auto-review take estimates beside autopilot spend (#10157)', () => {
    const project = {
      productionRuns: [run({ usage: { spentUsd: 2 } })],
      scenes: [scene({ takes: [
        { takeId: 'a', spendKind: 'manual', costUsd: 0.5 },
        { takeId: 'b', spendKind: 'autoReview', costUsd: 0.25 },
        { takeId: 'c' },
      ] })],
    };
    expect(projectSpend(project)).toMatchObject({ autopilot: 2, manual: 0.5, autoReview: 0.25, total: 2.75, spentUsd: 2.75 });
  });
});

describe('boardJobEstimate', () => {
  it('sizes the generation limit to missing frames and clips plus a 25% allowance', () => {
    const scenes = [scene({ sceneId: 'a', referenceImageId: null, videoHistoryId: null }), scene({ sceneId: 'b', videoHistoryId: null }), scene({ sceneId: 'c' })];
    expect(boardJobEstimate({ scenes })).toMatchObject({ jobs: 3, unpriced: 3, knownUsd: 0, suggestedMaxGenerations: 4 });
    expect(boardJobEstimate({ scenes: [scene()] })).toMatchObject({ jobs: 0, suggestedMaxGenerations: 1 });
  });

  it('does not budget frame or clip generations for mirrored Blender shots (#15785)', () => {
    const scenes = [scene({ visualLayer: 'code', referenceImageId: null, videoHistoryId: null })];
    expect(boardJobEstimate({ scenes, composition: { mode: 'blender' } })).toMatchObject({ jobs: 0, unpriced: 0, knownUsd: 0 });
  });

  it('counts no generation for card or code shots in a layered composition (#10297)', () => {
    const scenes = [
      scene({ sceneId: 'a', visualLayer: 'code', referenceImageId: null, videoHistoryId: null }),
      scene({ sceneId: 'b', visualLayer: 'card', referenceImageId: null, videoHistoryId: null }),
      scene({ sceneId: 'c', referenceImageId: null, videoHistoryId: null }),
    ];
    expect(boardJobEstimate({ scenes, composition: { mode: 'composed' } })).toMatchObject({ jobs: 2 });
    // A plain render plays footage for every shot, so all three still need generating.
    expect(boardJobEstimate({ scenes })).toMatchObject({ jobs: 6 });
  });
});

describe('stage route param', () => {
  it('accepts a known stage and rejects anything else so the page can fall back to the default', () => {
    for (const stage of MUSIC_VIDEO_STAGES) expect(resolveStageParam(stage.id)).toBe(stage.id);
    expect(resolveStageParam('dev')).toBeNull();
    expect(resolveStageParam(undefined)).toBeNull();
  });

  it('keeps old stage links and puts optional Story first, before Song, with Storyboard before Look', () => {
    expect(resolveStageParam('compose')).toBe('produce');
    expect(resolveStageParam('shots')).toBe('produce');
    expect(resolveStageParam('plan')).toBe('board');
    expect(resolveStageParam('storyboard')).toBe('board');
    expect(MUSIC_VIDEO_STAGES.map((stage) => stage.label)).toEqual(['Story', 'Song', 'Storyboard', 'Look', 'Previz', 'Shots', 'Final render', 'Publish']);
    expect(deriveStages({ trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS }).current).toBe('board');
    for (const stage of MUSIC_VIDEO_STAGES) expect(stage.doneWhen).toMatch(/^Done when /);
  });

  it('picks the live run over an older completed one', () => {
    expect(currentProductionRun({ productionRuns: [run({ id: 'live' }), run({ id: 'done', status: 'completed' })] }).id).toBe('live');
    expect(currentProductionRun({})).toBeNull();
  });
});

describe('listPreviewSources', () => {
  it('orders the final render, the composition document, then finished excerpts newest first', () => {
    const excerpts = [
      { id: 'a', status: 'complete', filename: 'a.mp4', startSec: 0, endSec: 10 },
      { id: 'b', status: 'complete', filename: 'b.mp4', startSec: 10, endSec: 20 },
      { id: 'c', status: 'rendering', filename: null },
    ];
    const ids = (project, opts) => listPreviewSources(project, opts).map((source) => source.id);
    expect(ids({ renderHistoryId: 'r1', composition: { mode: 'document', document: { directory: 'd' } }, excerpts }, { finalVideo: { src: '/data/videos/final.mp4' } }))
      .toEqual(['final', 'document', 'excerpt:b', 'excerpt:a']);
    // The final render plays only once its file has resolved. Footage keeps the live composite disabled.
    const footage = listPreviewSources({ renderHistoryId: 'r1', composition: { mode: 'concat', document: { directory: 'd' } }, excerpts });
    expect(footage.map((source) => source.id)).toEqual(['composite', 'excerpt:b', 'excerpt:a']);
    expect(footage[0]).toMatchObject({ disabled: true, reason: expect.stringMatching(/no live composite/) });
    // Composing puts the live document ahead of an old final render, and a stale final says so.
    const stale = { renderHistoryId: 'r1', renderDependencyState: { status: 'stale' }, composition: { mode: 'document', document: { directory: 'd' } }, excerpts };
    expect(ids(stale, { finalVideo: { src: '/data/videos/final.mp4' }, leadWith: 'storyboard' })).toEqual(['document', 'final', 'excerpt:b', 'excerpt:a']);
    expect(listPreviewSources(stale, { finalVideo: { src: '/data/videos/final.mp4' } })[0].label).toBe('Final render (out of date)');
    expect(listPreviewSources({ excerpts: [{ id: 'c', status: 'error' }] })).toMatchObject([{ id: 'composite', disabled: true }]);
    expect(listPreviewSources({ excerpts }).find((source) => source.kind === 'video')).toMatchObject({ kind: 'video', src: '/data/videos/b.mp4', startSec: 10, endSec: 20 });
  });

  it('plays a composed take composite with no rendered segments, and explains every style that cannot', () => {
    const composed = { composition: { mode: 'composed' }, trackId: 't1', scenes: [scene({ videoHistoryId: null })] };
    expect(listPreviewSources(composed).filter((source) => !source.disabled).map((source) => source.id)).toEqual(['composite', 'animatic']);
    expect(listPreviewSources(composed).find((source) => source.id === 'composite')).toMatchObject({ kind: 'composite', label: 'Composition (live)' });
    const documentMissing = listPreviewSources({ composition: { mode: 'document' } });
    expect(documentMissing[0]).toMatchObject({ id: 'document', disabled: true, reason: expect.stringMatching(/Attach a composition document/) });
    expect(listPreviewSources({ composition: { mode: 'code' } })[0].reason).toMatch(/code/);
    expect(listPreviewSources({ composition: { mode: 'eidoverse' } })[0].reason).toMatch(/Eidoverse/);
    // A Blender film plays its shots' renders live once it has synced shots; before that the row says what it waits for.
    const film = { composition: { mode: 'blender' }, trackId: 't1', scenes: [scene()] };
    expect(listPreviewSources(film)[0]).toMatchObject({ id: 'composite', disabled: true, reason: expect.stringMatching(/Sync shots from scripts/) });
    expect(listPreviewSources({ ...film, blenderShots: { total: 0, finalReady: 0, ready: false } })[0]).toMatchObject({ id: 'composite', disabled: true });
    const synced = listPreviewSources({ ...film, blenderShots: { total: 3, finalReady: 0, ready: false } }, { leadWith: 'storyboard' });
    expect(synced[0]).toEqual({ id: 'composite', kind: 'composite', label: 'Film (live)' });
    expect(synced.map((source) => source.id)).toEqual(['composite', 'animatic']);
    expect(describePreviewSourceChange(synced, listPreviewSources({ ...film, composition: { mode: 'composed' } })))
      .toBe('Preview drops Film (live) from the Blender shot renders and adds Composition (live) from the selected takes.');
    const fromDocument = listPreviewSources({ composition: { mode: 'document', document: { directory: 'd' } }, trackId: 't1', scenes: [scene()] });
    const toComposed = listPreviewSources({ ...composed });
    expect(describePreviewSourceChange(fromDocument, toComposed)).toBe('Preview drops Composition (live) from the composition document and adds Composition (live) from the selected takes.');
    expect(describePreviewSourceChange(toComposed, listPreviewSources({ composition: { mode: 'concat' }, trackId: 't1', scenes: [scene()] })))
      .toBe('Preview drops Composition (live) from the selected takes.');
    expect(describePreviewSourceChange(listPreviewSources({ composition: { mode: 'concat' } }), listPreviewSources({ composition: { mode: 'code' } }))).toBe('');
  });

  // Catches the greybox previz missing from the player, or not leading on its own step.
  it('offers the greybox previz once it has cuts, first on the Previz step, and marks the step done when every shot has a cut', () => {
    const scenes = [{ sceneId: 's1', startSec: 0, endSec: 4 }, { sceneId: 's2', startSec: 4, endSec: 8 }];
    const cut = (sceneId) => ({ id: `cut-${sceneId}`, sceneId, startSec: 0, endSec: 4 });
    const project = { trackId: 't1', scenes, previz: { cuts: [cut('s1')], tracks: [] } };
    const ids = (opts) => listPreviewSources(project, opts).map((source) => source.id);
    expect(ids()).toEqual(['composite', 'animatic', 'previz']);
    expect(ids({ leadWith: 'previz' })).toEqual(['previz', 'composite', 'animatic']);
    expect(listPreviewSources({ ...project, previz: { cuts: [], tracks: [] } }).map((source) => source.id)).toEqual(['composite', 'animatic']);
    const stateOf = (p) => deriveStages(p, null).stages.find((stage) => stage.id === 'previz').state;
    expect(stateOf(project)).toBe('todo');
    expect(stateOf({ ...project, previz: { cuts: [cut('s1'), cut('s2')], tracks: [] } })).toBe('done');
  });

  // Catches a skipped previz still reading as unfinished, or an undone skip still reading as done.
  it('marks the Previz step done when the director skips it, and not done again after Undo skip', () => {
    const project = { trackId: 't1', scenes: [{ sceneId: 's1', startSec: 0, endSec: 4 }] };
    const stateOf = (p) => deriveStages(p, null).stages.find((stage) => stage.id === 'previz').state;
    expect(stateOf(project)).toBe('todo');
    expect(stateOf({ ...project, previzSkippedAt: '2026-12-11T05:00:00.000Z' })).toBe('done');
    expect(stateOf({ ...project, previzSkippedAt: null })).toBe('todo');
    expect(stepNotes({ ...project, previzSkippedAt: '2026-12-11T05:00:00.000Z' }).previz).toBe('Skipped');
  });
});

describe('describeProjectStatus', () => {
  const stages = (current, overrides = {}) => ({
    current,
    stages: MUSIC_VIDEO_STAGES.map((stage) => ({ ...stage, state: overrides[stage.id] || (stage.id === current ? 'active' : 'todo') })),
  });

  it('names the step and flags the one waiting on the director', () => {
    const status = describeProjectStatus({ excerpts: [] },
      { progress: stages('cast-sets', { setup: 'done' }), nextAction: { id: 'review-production', stage: 'cast-sets' } });
    expect(status).toEqual({ headline: 'Step 4 of 8: Look needs you', tone: 'warn', needsYouStage: 'cast-sets' });
    // A blocked step needs the director even with no approval to give.
    expect(describeProjectStatus({}, { progress: stages('produce', { produce: 'blocked' }) }))
      .toMatchObject({ headline: 'Step 6 of 8: Shots needs you', needsYouStage: 'produce' });
  });

  it('names the step an approval sits on, even when an earlier step is still open', () => {
    // Song is not done yet, but the header asks for the art approval on Look.
    const status = describeProjectStatus({}, { progress: stages('setup'), nextAction: { id: 'review-production', stage: 'cast-sets' } });
    expect(status).toMatchObject({ headline: 'Step 4 of 8: Look needs you', needsYouStage: 'cast-sets' });
    expect(describeProjectStatus({}, { progress: stages('setup'), nextAction: { id: 'approve-cast-sets', kind: 'run' } }).needsYouStage).toBe('cast-sets');
  });

  it('reads plainly when nothing waits on the director', () => {
    expect(describeProjectStatus({}, { progress: stages('review') })).toEqual({ headline: 'Step 7 of 8: Final render', tone: 'muted', needsYouStage: null });
    const done = describeProjectStatus({ renderHistoryId: 'r1' }, { progress: { current: 'publish', stages: MUSIC_VIDEO_STAGES.map((stage) => ({ ...stage, state: 'done' })) } });
    expect(done).toEqual({ headline: 'Published', tone: 'ok', needsYouStage: null });
  });
});

describe('autopilotStatus', () => {
  it('says what the autonomous run is doing, then a parked production run, else just Autopilot', () => {
    expect(autopilotStatus({ autonomousRun: { status: 'running', stage: 'lyrics', stages: { lyrics: { step: 'draft' } } } }))
      .toEqual({ label: 'Autonomous run: writing the lyric draft', short: 'Autopilot running', tone: 'muted' });
    expect(autopilotStatus({ autonomousRun: { status: 'awaiting-approval', awaiting: 'lyrics' } })).toMatchObject({ short: 'Autopilot needs you', tone: 'warn' });
    // The button keeps the run's state while the header asks for an approval (no suppression).
    const blocked = (status) => autopilotStatus({ productionRuns: [{ id: 'r1', status }] });
    expect(blocked('stopped').label).toBe('Production paused');
    expect(blocked('blocked').label).toBe('Production blocked');
    expect(blocked('limit-reached').label).toBe('Production at its limit');
    expect(blocked('needs-replan').label).toBe('Production needs a replan');
    expect(blocked('running')).toMatchObject({ short: 'Autopilot running', tone: 'muted' });
    expect(autopilotStatus({ autonomousRun: { status: 'completed' } })).toEqual({ label: 'Autopilot', short: 'Autopilot', tone: 'muted' });
    expect(autopilotStatus({})).toEqual({ label: 'Autopilot', short: 'Autopilot', tone: 'muted' });
  });
});

it('links active draft and proof jobs to their own evidence controls before offering approval', () => {
  const project = { id: 'example', trackId: 'song', audioAnalysis: {}, scenes: [] };
  expect(deriveNextAction(project, { draftActive: true })).toMatchObject({ id: 'draft-progress', anchor: 'mv-draft-excerpts' });
  expect(deriveNextAction(project, { proofActive: true })).toMatchObject({ id: 'proof-progress', stage: 'produce', anchor: 'mv-review-render' });
  const nextAction = deriveNextAction(project, { draftActive: true });
  expect(describeProjectStatus(project, { progress: deriveStages(project), nextAction })).toMatchObject({ headline: 'Review render in progress', tone: 'muted' });
});

describe('stageChecklist', () => {
  it('every entry of MUSIC_VIDEO_STAGES either has a checklist builder or a non-empty doneWhen line', () => {
    for (const stage of MUSIC_VIDEO_STAGES) {
      const hasChecklist = stageHasChecklist(stage.id);
      const hasDoneWhen = typeof stage.doneWhen === 'string' && stage.doneWhen.trim().length > 0;
      expect(hasChecklist || hasDoneWhen).toBe(true);
    }
  });

  const NOT_APPROVED = {
    art: { approved: false, problems: [] }, storyboard: withProblems({ approved: false }, [problem('art-unapproved', 'Review and approve the current art direction first.')]),
    proof: { approved: false, problems: [] }, readyForProduction: false,
  };
  const castProject = (over = {}) => ({
    id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, scenes: [], lyricCues: LYRICS.lyricCues,
    devArtifacts: [{ id: 'sheet', title: 'Cast sheet', mimeType: 'text/html' }, { id: 'gone', title: 'Rejected sheet', deleted: true }],
    productionReview: { draft: { cast: 'c', environments: 'e', visualLanguage: 'v', motionLanguage: 'm', guideArtifactId: 'sheet', timingStatus: 'verified' } },
    // An autopilot brief: approvals still matter, so a changed one is named.
    automation: {},
    ...over,
  });

  it('lists the art approval apart from a sheet file, and says where to approve it', () => {
    const items = stageChecklist('cast-sets', castProject(), NOT_APPROVED);
    expect(items.map((i) => [i.id, i.done])).toEqual([['direction', true], ['guide', true], ['approve-art', false]]);
    expect(items[1].label).toBe('Visual guide chosen: Cast sheet');
    expect(stageChecklist('cast-sets', castProject({ devArtifacts: [{ id: 'sheet', title: 'Cast sheet', mimeType: 'text/html', version: 35 }] }), NOT_APPROVED)[1].label)
      .toBe('Visual guide chosen: Cast sheet v35');
    expect(items[2].detail).toMatch(/Approving a sheet file does not approve the art direction/);
    expect(items[2].action).toEqual({ label: 'Review art direction', anchor: 'mv-review-art', stage: 'cast-sets' });
    // Its done answer matches the tab's own state, so the checklist and the "needs you" mark agree.
    expect(deriveStages(castProject(), NOT_APPROVED).stages.find((s) => s.id === 'cast-sets').state).toBe('done');
    const approved = stageChecklist('cast-sets', castProject(), APPROVED);
    expect(approved.every((i) => i.done)).toBe(true);
    expect(deriveStages(castProject(), APPROVED).stages.find((s) => s.id === 'cast-sets').state).toBe('done');
  });

  it('names what Cast & Sets is missing: unwritten direction, a deleted guide, and the server reason', () => {
    const items = stageChecklist('cast-sets', castProject({
      productionReview: { draft: { cast: 'c', environments: ' ', visualLanguage: '', motionLanguage: 'm', guideArtifactId: 'gone' } },
    }), { ...NOT_APPROVED, art: { approved: false, problems: ['Attach a visual cast/environment sheet from Development artifacts.'] } });
    // No sheet built yet: the row builds it, or the director writes the rest by hand.
    expect(items[0]).toMatchObject({ done: false, detail: 'Still missing: sets, visual language. Link the cast & sets from the catalog, then write the art direction separately.',
      action: { label: 'Link cast & sets', run: 'start-cast-sets' }, secondary: { label: 'Write it yourself', anchor: 'mv-art-direction-editor' } });
    expect(items[1]).toMatchObject({ done: false, label: 'Visual guide chosen', action: { label: 'Choose a guide', anchor: 'mv-look-guides' } });
    // With nothing to approve the approval row neither repeats the server's reasons nor sends anywhere.
    expect(items[2]).toMatchObject({ done: false, detail: 'Opens once the art direction is written and a guide is chosen.', action: null });
  });

  it('offers the Cast & Sets step that writes the art direction at each point of its life', () => {
    const empty = { productionReview: { draft: {} }, devArtifacts: [] };
    const rows = (castAndSets) => stageChecklist('cast-sets', castProject({ ...empty, castAndSets }), NOT_APPROVED);
    expect(rows({ status: 'imaging' })[0]).toMatchObject({ action: null, detail: expect.stringMatching(/being built/) });
    expect(rows({ status: 'imaging', interrupted: true })[0].action).toEqual({ label: 'Resume cast & sets', run: 'resume-cast-sets' });
    expect(rows({ status: 'review' })[0].action).toEqual({ label: 'Review cast & sets', anchor: 'mv-cast-checkin' });
    const approvedSheet = { status: 'approved', direction: { look: 'x' }, artifactId: 'sheet' };
    const filled = rows(approvedSheet);
    expect(filled[0].action).toEqual({ label: 'Fill in from cast & sets', run: 'prepare-art' });
    expect(filled[1].action).toEqual({ label: 'Use the sheet', run: 'prepare-art' });
    expect(rows({ status: 'skipped' })[0].action).toEqual({ label: 'Write art direction', anchor: 'mv-art-direction-editor' });
  });

  it('covers Song, Storyboard and Make with the same done answers deriveStages uses', () => {
    expect(stageChecklist('setup', { id: 'p' }).map((i) => i.done)).toEqual([false, false, false, false]);
    expect(stageChecklist('setup', { id: 'p' })[0].action).toEqual({ label: 'Attach a track', anchor: 'mv-track' });
    // A running autonomous run writes the song itself, so there is nothing to attach.
    expect(stageChecklist('setup', { id: 'p', autonomousRun: { status: 'running' } })[0]).toMatchObject({ action: null, detail: 'The autonomous run is making the song.' });
    // A parked run is not making anything; the row says to resume it instead.
    expect(stageChecklist('setup', { id: 'p', autonomousRun: { status: 'running', interrupted: true } })[0]).toMatchObject({ action: null, detail: 'The autonomous run is paused. Resume it to make the song.' });
    expect(stageChecklist('setup', { id: 'p', autonomousRun: { status: 'stopped' } })[0].detail).toBe('The autonomous run is paused. Resume it to make the song.');
    expect(stageChecklist('setup', { id: 'p', autonomousRun: { status: 'awaiting-approval' } })[0].detail).toBe('The autonomous run is waiting for your approval.');
    // Plan comes before Look: the storyboard gate's art approval is Look's row, not Plan's.
    expect(stageChecklist('board', castProject({ scenes: [scene()] }), NOT_APPROVED).map((i) => [i.id, i.done]))
      .toEqual([['shots', true]]);
    expect(stageChecklist('produce', castProject({ scenes: [scene()] }), NOT_APPROVED).find((i) => i.id === 'approve-storyboard'))
      .toMatchObject({ done: false, detail: 'Approve the Look first.', action: { stage: 'cast-sets', anchor: 'mv-review-art' } });
    expect(stageChecklist('produce', castProject({ scenes: [scene()] }), { ...NOT_APPROVED, storyboard: withProblems({ approved: false }, [problem('coverage', 'Storyboard shots must cover the master without unintended gaps or overlaps.')]) })
      .find((i) => i.id === 'approve-storyboard')).toMatchObject({ detail: 'Finish the storyboard first.', action: { stage: 'board' } });
    expect(stageChecklist('produce', castProject({ scenes: [scene(), scene({ sceneId: 's2', videoHistoryId: null })] }), APPROVED)[0])
      .toMatchObject({ id: 'footage', label: 'Footage for every shot (1 of 2)', done: false,
        action: { label: 'Make the footage', anchor: 'mv-generation' } });
    // A code-typed shot (#10297) is drawn by the composition, so it never reads as missing footage.
    expect(stageChecklist('produce', castProject({ composition: { mode: 'composed' }, scenes: [scene(), scene({ sceneId: 's2', videoHistoryId: null, visualLayer: 'code', startSec: 0, endSec: 2 })] }), APPROVED)[0])
      .toMatchObject({ id: 'footage', label: 'Footage for every shot (2 of 2)', done: true });
    // A code render draws its own picture: no footage row, just its composition and proof.
    expect(stageChecklist('produce', castProject({ composition: { mode: 'code' } }), APPROVED).map((i) => i.id)).toEqual(['approve-storyboard', 'composition']);
    // The proof closes Make, after the composition work it is judged over.
    expect(stageChecklist('produce', castProject({ scenes: [scene()], composition: { mode: 'composed', textCues: [] } }), APPROVED).map((i) => [i.id, i.done]))
      .toEqual([['footage', true], ['approve-storyboard', true], ['composition', false]]);
  });
  it('opens the storyboard, not a board plan, when a document storyboard brings its own shots', () => {
    const project = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS, scenes: [], composition: { mode: 'document', document: { directory: 'd' } },
      productionReview: { draft: { ...LYRICS.productionReview.draft, storyboardSource: 'document', storyboard: [{ id: 'shot-1' }] } } };
    const readiness = { ...APPROVED, storyboard: withProblems({ approved: false }, [problem('manifest-stale', 'Import a shot manifest from the current authored document and master audio.')]), proof: { approved: false, problems: [] }, readyForProduction: false };
    expect(deriveNextAction(project, { readiness })).toMatchObject({ id: 'finish-plan', stage: 'board' });
    expect(deriveNextAction({ ...project, productionReview: { draft: LYRICS.productionReview.draft } }, { readiness })).toMatchObject({ id: 'plan' });
  });

  it('sends a missing document shot manifest to the manifest import, not to lyric timing', () => {
    const readiness = { ...NOT_APPROVED, storyboard: withProblems({ approved: false }, [problem('manifest-stale', 'Import a shot manifest from the current authored document and master audio. Reauthor or reimport after source, timing or shot changes.')]) };
    const items = stageChecklist('board', castProject({ scenes: [scene()] }), readiness);
    expect(items.find((i) => i.id === 'board-manifest')).toMatchObject({ label: 'Document shot manifest', action: { label: 'Import the shot manifest', anchor: 'mv-review-planning' } });
    expect(items.some((i) => i.id === 'board-timing')).toBe(false);
    // Shots' approval row sends an unfinished plan back to Plan instead of repeating its first problem.
    const shots = stageChecklist('produce', castProject({ scenes: [scene()] }), readiness);
    expect(shots.find((i) => i.id === 'approve-storyboard')).toMatchObject({ detail: 'Finish the storyboard first.' });
    // A stale approval keeps naming what changed, even with an art problem listed on Plan.
    const stale = { ...readiness, storyboard: withProblems({ approved: false, stale: { changedFields: ['art direction', 'cast'] } }, [problem('art-unapproved', 'Review and approve the current art direction first.')]) };
    expect(stageChecklist('produce', castProject({ scenes: [scene()] }), stale).find((i) => i.id === 'approve-storyboard').detail).toMatch(/changed since: art direction, cast/);
  });
  it('offers storyboard review without asking for legacy still locks', () => {
    const readiness = { ...NOT_APPROVED, art: { approved: true, problems: [] }, storyboard: { approved: false, problems: [], unlocked: ['s2', 's3'] } };
    const stills = (r) => stageChecklist('produce', castProject({ scenes: [scene()] }), r).find((i) => i.id === 'approve-storyboard');
    expect(stills(readiness)).toMatchObject({ label: 'Timed storyboard approved (needed before an unattended run)', detail: 'Ready for your review below.' });
    const stale = { ...readiness, storyboard: { ...readiness.storyboard, stale: { changedFields: ['scene 2 prompt'] } } };
    expect(stills(stale).detail).toMatch(/changed since: scene 2 prompt/);
  });
  it('does not ask to lock videos when a legacy project has mixed clip locks', () => {
    const readiness = { ...NOT_APPROVED, art: { approved: true, problems: [] },
      storyboard: { approved: true, problems: [], unlocked: [], clipLocks: { s1: 'locked', s2: 'changed', s3: 'open' }, clipsUnlocked: ['s2', 's3'] } };
    const clips = stageChecklist('produce', castProject({ scenes: [scene()] }), readiness).find((i) => i.id === 'lock-clips');
    expect(clips).toBeUndefined();
  });
  it('counts per-scene changes in a stale approval instead of naming every scene', () => {
    const prompts = Array.from({ length: 26 }, (_, i) => `scene ${i + 1} prompt`);
    expect(changedFieldsText(['storyboard shots', ...prompts, 'scene 4 timing'])).toBe('storyboard shots, 26 scene prompts, scene 4 timing');
  });

  it('offers Keep approved on a stale approval nothing else blocks, and files feedback on its own row', () => {
    const feedback = [{ id: 'fb-1', stage: 'storyboard', target: 'Chorus', text: 'More lyrics on screen', decision: 'request-changes' }];
    const stale = { ...NOT_APPROVED, storyboard: { approved: false, problems: [], stale: { changedFields: ['cast'] } } };
    const stills = (r, p = castProject({ scenes: [scene()] })) => stageChecklist('produce', p, r).find((i) => i.id === 'approve-storyboard');
    expect(stills(stale).action).toMatchObject({ label: 'Keep approved', run: 'keep-approval', stage: 'storyboard' });
    const blocked = { ...NOT_APPROVED, storyboard: withProblems({ approved: false, stale: { changedFields: ['cast'] } }, [problem('feedback', 'Resolve storyboard feedback for Chorus: More lyrics on screen')]) };
    const project = castProject({ scenes: [scene()], productionReview: { feedback } });
    const items = stageChecklist('board', project, blocked);
    expect(items.map((i) => i.id)).toEqual(['shots', 'feedback-storyboard']);
    expect(items[1]).toMatchObject({ label: 'Feedback', notes: [{ id: 'fb-1', target: 'Chorus', text: 'More lyrics on screen' }], action: { run: 'revise-feedback', stage: 'storyboard' } });
    expect(stills(blocked, project).action.run).toBeUndefined();
  });
  it('keeps Setup open until lyrics are imported and their timing verified, unless the song is instrumental', () => {
    const base = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS };
    const setup = (project, readiness) => deriveStages(project, readiness).stages.find((st) => st.id === 'setup').state;
    expect(setup(base)).not.toBe('done');
    expect(stageChecklist('setup', base).filter((i) => !i.done).map((i) => i.id)).toEqual(['lyrics', 'timing']);
    const imported = { ...base, lyricCues: [{ id: 'l1', text: 'la' }] };
    // Timing is verified on the Song step itself (LyricTimingCheck), not in a review panel elsewhere.
    expect(stageChecklist('setup', imported).find((i) => i.id === 'timing')).toMatchObject({ done: false, action: { anchor: 'mv-lyric-timing' } });
    expect(setup(imported)).not.toBe('done');
    // The server's verdict wins over a stale draft: previously verified, timings changed since.
    const verified = { ...imported, ...LYRICS };
    expect(setup(verified)).toBe('done');
    expect(stageChecklist('setup', verified, { alignment: { status: 'stale' } }).find((i) => i.id === 'timing').detail).toMatch(/verify again/);
    expect(setup({ ...base, productionReview: { draft: { lyricsMode: 'instrumental' } } })).toBe('done');
  });

  it('lists every storyboard readiness problem on Board, grouped, each with a jump target', () => {
    const readiness = { ...NOT_APPROVED, storyboard: withProblems({ approved: false }, [
      problem('lyrics-missing', 'Import lyrics and align them to the current vocal; missing lyrics are not an instrumental.'),
      problem('alignment-unverified', 'Lyric alignment is provisional or changed. Listen and verify the current word timings.'),
      problem('coverage', 'Storyboard shots must cover the master without unintended gaps or overlaps.'),
      problem('shot-incomplete', 'Complete timing, action, staging, camera and transition for Shot 1.', 's1'),
      problem('lyric-anchors', 'Review lyric anchors for Shot 1.', 's1'),
      problem('shot-incomplete', 'Complete timing, action, staging, camera and transition for Shot 2.', 's2'),
      problem('lyric-anchors', 'Review lyric anchors for Shot 2.', 's2'),
      problem('shot-incomplete', 'Complete timing, action, staging, camera and transition for Shot 3.', 's3'),
    ]) };
    const items = stageChecklist('board', castProject({ scenes: [scene()] }), readiness).filter((i) => i.details);
    expect(items.map((i) => i.id)).toEqual(['board-lyrics', 'board-timing', 'board-coverage', 'board-shots']);
    expect(items.every((i) => i.action?.anchor)).toBe(true);
    // Per-shot problems are counted, never listed one per shot: the preview is where shots get reviewed.
    expect(items.find((i) => i.id === 'board-shots').details).toEqual([
      '3 shots missing timing, action, staging, camera or transition.',
      '2 shots need lyric anchors reviewed.',
    ]);
  });

  it('names each checklist shot button as its card is, with cold-open shots numbered apart', () => {
    const cold = scene({ sceneId: 'c1', preMusic: { durationSec: 3 } });
    const first = scene({ sceneId: 's1', startSec: 0, endSec: 2, label: 'Shot 1' });
    const chorus = scene({ sceneId: 's2', startSec: 2, endSec: 4, label: 'Chorus' });
    const readiness = { ...NOT_APPROVED, storyboard: { ...NOT_APPROVED.storyboard, lyricAnchors: [
      { sceneId: 'c1', sung: ['la'], anchored: ['x'] },
      { sceneId: 's2', sung: ['la'], anchored: ['y'] },
    ] } };
    const item = stageChecklist('board', castProject({ scenes: [cold, first, chorus] }), readiness).find((i) => i.id === 'board-anchors');
    expect(item.shots.map((shot) => [shot.sceneId, shot.label])).toEqual([['c1', 'Cold open 1'], ['s2', 'Shot 2 · Chorus']]);
  });

  it('names each cold-open shot a render style cannot play, on its own checklist row (#24987)', () => {
    const cold = scene({ sceneId: 'c1', preMusic: { durationSec: 3 } });
    const first = scene({ sceneId: 's1', startSec: 0, endSec: 2, label: 'Shot 1' });
    const readiness = { ...NOT_APPROVED, storyboard: withProblems({ approved: false }, [
      problem('pre-music-needs-footage', 'Cold open shot 1: a cold open before the song plays in a footage render.', 'c1'),
    ]) };
    const items = stageChecklist('board', castProject({ scenes: [cold, first] }), readiness);
    const item = items.find((i) => i.id === 'board-pre-music');
    expect(item.shots.map((shot) => [shot.sceneId, shot.label])).toEqual([['c1', 'Cold open 1']]);
    expect(items.some((i) => i.id === 'board-shots')).toBe(false);
  });

  it('counts shots missing their timing and shots missing only fields on one line', () => {
    const readiness = { ...NOT_APPROVED, storyboard: withProblems({ approved: false }, [
      problem('shot-timing', 'Complete timing, action, staging, camera and transition for Shot 1.', 's1'),
      problem('shot-incomplete', 'Complete timing, action, staging, camera and transition for Shot 2.', 's2'),
    ]) };
    const shots = stageChecklist('board', castProject({ scenes: [scene()] }), readiness).find((i) => i.id === 'board-shots');
    expect(shots.details).toEqual(['2 shots missing timing, action, staging, camera or transition.']);
  });

  it('groups and links by problem code, whatever wording the server uses', () => {
    const items = [
      problem('lyrics-missing', 'Import lyrics and align them to the current vocal; missing lyrics are not an instrumental.'),
      problem('alignment-unverified', 'Lyric alignment is provisional or changed. Listen and verify the current word timings.'),
      problem('manifest-stale', 'Import a shot manifest from the current authored document.'),
      problem('coverage', 'Storyboard shots must cover the master without unintended gaps or overlaps.'),
      problem('shot-incomplete', 'Complete timing, action, staging, camera and transition for Shot 1.', 's1'),
      problem('shot-unbound', 'Bind every draft shot to a real Board scene.'),
    ];
    const summary = (list) => stageChecklist('board', castProject({ scenes: [scene()] }), { ...NOT_APPROVED, storyboard: withProblems({ approved: false }, list) })
      .filter((i) => i.details).map((i) => ({ id: i.id, label: i.label, action: i.action }));
    const reworded = items.map((p, at) => ({ ...p, message: `Reworded sentence ${at} with no shared vocabulary` }));
    const before = summary(items);
    expect(before.map((i) => i.id)).toEqual(['board-manifest', 'board-lyrics', 'board-timing', 'board-coverage', 'board-shots']);
    expect(summary(reworded)).toEqual(before);
  });

  it('gives every open checklist item an action so none is a dead end', () => {
    const stages = ['setup', 'cast-sets', 'board', 'produce', 'compose', 'review', 'publish'];
    const modes = [undefined, 'composed', 'document', 'eidoverse', 'code', 'blender'];
    for (const mode of modes) {
      const project = castProject({ composition: mode ? { mode } : undefined, lyricCues: [] });
      for (const stage of stages) {
        const open = stageChecklist(stage, project, NOT_APPROVED).filter((i) => !i.done && !i.action);
        expect(open.map((i) => `${mode}/${stage}/${i.id}`)).toEqual([]);
      }
    }
  });

});

describe('compareMusicVideoProjectsNewestFirst', () => {
  it('sorts projects by createdAt descending so newest is first', () => {
    const p1 = { id: 'p1', createdAt: '2026-09-01T00:00:00.000Z' };
    const p2 = { id: 'p2', createdAt: '2026-10-01T00:00:00.000Z' };
    const p3 = { id: 'p3', createdAt: '2026-09-15T00:00:00.000Z' };
    const sorted = [p1, p2, p3].sort(compareMusicVideoProjectsNewestFirst);
    expect(sorted.map((p) => p.id)).toEqual(['p2', 'p3', 'p1']);
  });

  it('falls back to updatedAt descending when createdAt is absent or identical', () => {
    const p1 = { id: 'p1', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' };
    const p2 = { id: 'p2', createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-02T00:00:00.000Z' };
    const pNoCreated = { id: 'p3', updatedAt: '2026-09-03T00:00:00.000Z' };
    const sorted = [p1, p2, pNoCreated].sort(compareMusicVideoProjectsNewestFirst);
    expect(sorted.map((p) => p.id)).toEqual(['p3', 'p2', 'p1']);
  });

  it('preserves order when neither project has timestamps', () => {
    const p1 = { id: 'p1', name: 'First' };
    const p2 = { id: 'p2', name: 'Second' };
    const sorted = [p1, p2].sort(compareMusicVideoProjectsNewestFirst);
    expect(sorted.map((p) => p.id)).toEqual(['p1', 'p2']);
  });
});

describe('stale approval text (#10141)', () => {
  it('says what changed since an earlier approval and marks the checklist item stale', () => {
    const readiness = { art: { approved: false, problems: [], stale: { approvedAt: 'x', changedFields: ['concept', 'scene 3 prompt'] } }, storyboard: { approved: false, problems: [] }, proof: { approved: false, problems: [] } };
    const item = stageChecklist('cast-sets', { automation: {}, productionReview: { draft: {} } }, readiness).find((i) => i.id === 'approve-art');
    expect(item).toMatchObject({ done: false, stale: true });
    expect(item.detail).toMatch(/^Approved earlier — changed since: concept, scene 3 prompt\./);
    // The owning tab carries the stale mark; tabs whose approvals are current do not.
    const { stages } = deriveStages({ automation: {}, scenes: [] }, readiness);
    expect(stages.filter((s) => s.stale).map((s) => s.id)).toEqual(['cast-sets']);
  });
});

describe('stepNotes', () => {
  it('gives each step one fact from the project, and nothing for a step with nothing to say yet', () => {
    const project = {
      id: 'p', trackId: 't1', audioAnalysis: { durationSec: 280 }, lyricCues: [{ id: 'a', text: 'One' }, { id: 'b', text: 'Two' }],
      scenes: [scene(), scene({ sceneId: 's2', videoHistoryId: null })],
      devArtifacts: [{ id: 'g', title: 'Guide' }], productionReview: { draft: { guideArtifactId: 'g' } },
    };
    expect(stepNotes(project)).toEqual({
      setup: '4:40 · 2 lyric lines', story: '', 'cast-sets': 'Visual guide chosen', board: '2 shots', previz: '',
      produce: '1 of 2 shots have their picture', review: '', publish: '',
    });
    // The step names the guide version the director settled on.
    expect(stepNotes({ ...project, devArtifacts: [{ id: 'g', title: 'Guide', version: 35 }] })['cast-sets']).toBe('Visual guide v35');
    expect(stepNotes({ ...project, composition: { mode: 'document' } }).produce).toBe('Picture drawn by the composition');
    expect(stepNotes({ id: 'p' })).toMatchObject({ setup: 'No track yet', board: '', produce: '' });
    expect(stepNotes({ ...project, renderHistoryId: 'r', renderDependencyState: { status: 'stale' } }).review).toBe('Out of date');
    // Before the final render, Final render says how many drafts and proofs there are to watch.
    expect(stepNotes({ ...project, excerpts: [{ id: 'a', status: 'complete', filename: 'a.mp4' }, { id: 'b', status: 'complete', filename: 'b.mp4' }, { id: 'c', status: 'error' }] }).review).toBe('2 drafts to watch');
  });

  it('names what keeps a pictured Shots step from done instead of the picture count', () => {
    const project = { id: 'p', scenes: [scene(), scene({ sceneId: 's2' }), scene({ sceneId: 's3' })] };
    const clipLocks = { s1: 'locked', s2: 'changed', s3: 'open' };
    const locked = { ...APPROVED, storyboard: { approved: true, problems: [], unlocked: [], clipLocks, clipsUnlocked: ['s2', 's3'] } };
    expect(stepNotes(project, locked).produce).toBe('3 of 3 shots have their picture');
    const stills = { ...locked, storyboard: { approved: false, problems: [], unlocked: ['s3'], clipLocks, clipsUnlocked: ['s2', 's3'] } };
    // An open approval no longer keeps the step: the picture count stays.
    expect(stepNotes(project, stills).produce).toBe('3 of 3 shots have their picture');
    expect(stepNotes({ ...project, composition: { mode: 'composed', textCues: [] } }, stills).produce).toBe('To do: Timed typography added');
    const done = { ...locked, storyboard: { ...locked.storyboard, clipLocks: { s1: 'locked', s2: 'locked', s3: 'locked' }, clipsUnlocked: [] } };
    expect(stepNotes(project, done).produce).toBe('3 of 3 shots have their picture');
    const stale = scene({ takes: [{ kind: 'image', assetId: scene().referenceImageId, dependencyState: { status: 'stale', reasons: ['Frame prompt changed'] } }] });
    expect(stepNotes({ ...project, scenes: [stale, scene({ sceneId: 's2' }), scene({ sceneId: 's3' })] }, done).produce)
      .toBe('3 of 3 shots have their picture · 1 frame out of date');
  });
});

describe('preview source order on Storyboard', () => {
  it('leads with the storyboard, the live document or else the animatic, ahead of draft clips', () => {
    const drafts = [{ id: 'aaaaaa', status: 'complete', filename: 'a.mp4', startSec: 72, endSec: 95 }];
    const board = { trackId: 't1', scenes: [scene()], excerpts: drafts };
    expect(listPreviewSources(board).map((s) => s.id)).toEqual(['composite', 'excerpt:aaaaaa', 'animatic']);
    expect(listPreviewSources(board, { leadWith: 'storyboard' }).map((s) => s.id)).toEqual(['composite', 'animatic', 'excerpt:aaaaaa']);
    const doc = { ...board, composition: { mode: 'document', document: { directory: 'd' } } };
    expect(listPreviewSources(doc, { leadWith: 'storyboard' }).map((s) => s.id)).toEqual(['document', 'animatic', 'excerpt:aaaaaa']);
  });

  // Uniquely catches the Song step opening the animatic, which hides the words when lyric overlays are off.
  it('leads with the lyric timing playthrough on the Song step once words are timed', () => {
    const song = { trackId: 't', audioAnalysis: { durationSec: 60 }, scenes: [{ sceneId: 's1' }], lyricCues: [{ id: 'c', text: 'hi', startSec: 1 }] };
    expect(listPreviewSources(song, { leadWith: 'lyrics' }).map((s) => s.id)).toEqual(['lyrics', 'composite', 'animatic']);
    expect(listPreviewSources(song).map((s) => s.id)).toEqual(['composite', 'animatic', 'lyrics']);
  });
});

describe('preview source order on Final render', () => {
  it('puts the drafts ahead of the live composition until a final render exists', () => {
    const project = { composition: { mode: 'document', document: { directory: 'd' } }, excerpts: [{ id: 'aaaaaa', status: 'complete', filename: 'a.mp4', startSec: 0, endSec: 5 }] };
    expect(listPreviewSources(project).map((s) => s.id)).toEqual(['document', 'excerpt:aaaaaa']);
    expect(listPreviewSources(project, { leadWith: 'drafts' }).map((s) => s.id)).toEqual(['excerpt:aaaaaa', 'document']);
  });
});

describe('storyboard animatic preview source', () => {
  it('is offered last once the project has a track and shots', () => {
    expect(listPreviewSources({ trackId: 't1', scenes: [scene()] }).map((s) => s.id)).toEqual(['composite', 'animatic']);
    expect(listPreviewSources({ trackId: 't1', scenes: [] })).toMatchObject([{ id: 'composite', disabled: true }]);
    expect(listPreviewSources({ scenes: [scene()] })).toMatchObject([{ id: 'composite', disabled: true }]);
    const excerpts = [{ id: 'a', status: 'complete', filename: 'a.mp4', startSec: 0, endSec: 5 }];
    expect(listPreviewSources({ trackId: 't1', scenes: [scene()], excerpts }).map((s) => s.id)).toEqual(['composite', 'excerpt:a', 'animatic']);
  });
});

describe('steps finish with the work, not with approvals (#25767)', () => {
  const unapproved = { art: withProblems({ approved: false }, [problem('art-guide-text', 'x')]), storyboard: withProblems({ approved: false }, []), proof: withProblems({ approved: false }, [problem('proof-needed', 'x')]), alignment: { status: 'verified' } };
  const base = { id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, ...LYRICS };
  const made = { ...base, scenes: [scene()] };
  // Made elsewhere: rendered and posted, with unverified lyrics and no approval recorded.
  const completed = {
    id: 'p', trackId: 't1', audioAnalysis: ANALYSIS, lyricCues: [{ id: 'l1', text: 'la la' }], scenes: [scene({ videoHistoryId: null, referenceImageId: null })],
    renderHistoryId: 'rh-1', renderDependencyState: { status: 'current' },
  };
  const approvalStop = run({ status: 'blocked', stopCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED' });

  it('shows Publish for a completed video with a current final render', () => {
    const progress = deriveStages(completed, unapproved);
    expect(progress.current).toBe('publish');
    expect(progress.stages.filter((s) => s.id !== 'story' && s.id !== 'publish').map((s) => s.state)).toEqual(Array(6).fill('done'));
    expect(deriveNextAction(completed, { readiness: unapproved })).toMatchObject({ id: 'build-publish-kit' });
  });

  it('counts the director\'s completion mark when the render has since gone stale', () => {
    const stale = { ...completed, renderDependencyState: { status: 'stale' } };
    expect(deriveStages(stale, unapproved).current).not.toBe('publish');
    expect(deriveStages({ ...stale, completion: { state: 'complete', markedAt: '2026-10-05T00:00:00.000Z' } }, unapproved).current).toBe('publish');
  });

  it('offers Final render once every clip is chosen, with no approval', () => {
    expect(deriveStages(made, unapproved).current).toBe('review');
    expect(deriveNextAction(made, { readiness: unapproved })).toMatchObject({ id: 'render-final' });
  });

  it('finishes Look on written direction and a chosen guide, without the approval', () => {
    const written = { ...base, scenes: [scene({ videoHistoryId: null, referenceImageId: null })], ...LOOKED };
    expect(stateOf({ ...written, productionReadiness: unapproved })).toMatchObject({ 'cast-sets': 'done', produce: 'active' });
    const bare = { ...written, devArtifacts: [] };
    expect(stateOf({ ...bare, productionReadiness: unapproved })['cast-sets']).toBe('active');
    expect(deriveNextAction({ ...bare, castAndSets: { status: 'skipped' } }, { readiness: unapproved }))
      .toMatchObject({ id: 'choose-visual-guide', stage: 'cast-sets' });
  });

  it('asks for the approval only while a run or autopilot is stopped on it', () => {
    const waiting = { ...made, productionRuns: [approvalStop] };
    expect(deriveStages(waiting, unapproved).current).toBe('produce');
    expect(deriveNextAction(waiting, { readiness: unapproved })).toMatchObject({ id: 'review-production' });
    const autoWaiting = { ...made, autonomousRun: { status: 'needs-human', errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED' } };
    expect(deriveNextAction(autoWaiting, { readiness: unapproved })).toMatchObject({ id: 'review-production' });
    const otherStop = { ...made, productionRuns: [run({ status: 'stopped' })] };
    expect(deriveNextAction(otherStop, { readiness: unapproved }).id).not.toBe('review-production');
  });

  it('mentions a changed approval only when an unattended run is set up', () => {
    const stale = { ...unapproved, art: { ...unapproved.art, stale: { changedFields: ['concept'], revertible: [] } } };
    const lookStale = (project) => deriveStages(project, stale).stages.find((s) => s.id === 'cast-sets').stale;
    expect(lookStale(made)).toBe(false);
    expect(lookStale({ ...made, automation: { tools: [] } })).toBe(true);
  });

  it('keeps the approval rows optional, and requires nothing on a finished step', () => {
    const rows = stageChecklist('produce', made, unapproved);
    expect(rows.filter((item) => !item.done && !item.optional)).toEqual([]);
    expect(stageChecklist('setup', completed, unapproved).filter((item) => !item.done && !item.optional)).toEqual([]);
  });

  it('shows the same step on the card and the open project', () => {
    const projects = [
      base, made, completed,
      { ...completed, renderDependencyState: { status: 'stale' } },
      { ...made, productionRuns: [approvalStop] },
      { ...completed, productionRuns: [approvalStop] },
      { ...made, productionRuns: [run()] },
      { ...made, storyboardReopenedAt: '2026-10-05T00:00:00.000Z' },
      { ...made, publishKit: { posts: { youtube: {} } }, renderHistoryId: 'rh-1' },
    ];
    for (const project of projects) {
      expect(summarizeMusicVideoProject(project, unapproved).stage).toBe(deriveStages(project, unapproved).current);
    }
    expect(projects.map((project) => deriveStages(project, unapproved).current))
      .toEqual(['board', 'review', 'publish', 'cast-sets', 'produce', 'publish', 'produce', 'board', 'publish']);
  });
});

describe('projectFalSpend', () => {
  it('breaks paid takes and fal production steps down by model, dearest first', () => {
    const KLING = 'fal-ai/kling-video/v3/pro/image-to-video';
    const HAILUO = 'fal-ai/minimax/hailuo-02/standard/image-to-video';
    const project = {
      scenes: [scene({ takes: [
        { takeId: 'a', spendKind: 'manual', costUsd: 0.7, costModelId: KLING },
        { takeId: 'b', spendKind: 'autoReview', costUsd: 0.7, costModelId: KLING },
        { takeId: 'c', spendKind: 'manual', costUsd: 0.1 },
        { takeId: 'd' },
      ] })],
      productionRuns: [run({ steps: [
        { route: { kind: 'video', mode: 'fal', model: null }, costModelId: HAILUO, costUsd: 0.27, status: 'completed' },
        { route: { kind: 'video', mode: 'fal', model: null }, costModelId: HAILUO, costUsd: 0.27, status: 'refused' },
        { route: { kind: 'video', mode: 'local', model: null }, costUsd: 0, status: 'completed' },
      ] })],
    };
    expect(projectFalSpend(project)).toEqual({ totalUsd: 1.77, models: [
      { modelId: KLING, label: 'Kling v3 Pro (image)', usd: 1.4, count: 2 },
      { modelId: HAILUO, label: 'MiniMax Hailuo-02 Standard (image)', usd: 0.27, count: 1 },
      { modelId: null, label: 'Model not recorded', usd: 0.1, count: 1 },
    ] });
    expect(projectFalSpend({})).toEqual({ totalUsd: 0, models: [] });
  });
});
