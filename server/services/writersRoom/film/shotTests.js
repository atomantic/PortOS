/**
 * Film "Test this shot first" (#25125): adapts the shared shot-test core to the Film stills and clips batches.
 *
 * A preview queues nothing; a submit queues exactly the one named shot through the same batch services (so
 * queue room, price and in-flight checks are the batch's own) and files a test record. A finished job proves
 * nothing: the outcome is recorded from what the director saw.
 *
 *   data/film-shot-tests/<workId>.json   { workId, tests: [...] }   machine-local
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { atomicWrite, PATHS, readJSONFile, sha256File } from '../../../lib/fileUtils.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { filmShotCamera } from '../../../lib/film/camera/filmCameraSetups.js';
import { filmDefaultTake } from '../../../lib/film/filmScript.js';
import { filmShotSourceWindow } from '../../../lib/film/retime/shotSourceWindow.js';
import { cleanShotFinishing } from '../../../lib/film/shotFinishing.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';
import { canonicalStringify } from '../../../lib/objects.js';
import {
  buildShotTestSpec, currentShotTestResult, evaluateShotTest, isSettledShotTest, planShotTestRoute, shotTestBasis, shotTestEvidenceFor, staleShotTests, suggestShotTest,
} from '../../../lib/shotTest/shotTest.js';
import { filmContinuityContext } from '../../continuityAudit/ledger.js';
import { continuityFactsHash, continuityForRender, readRenderContinuityLedger } from '../../continuityAudit/renderInputs.js';
import { checkedFilmScript, composeFilmShot } from '../filmStills.js';
import { inFlightFilmShots } from '../filmShotJobs.js';
import { WORK_ID_RE } from '../_shared.js';

const fail = (message, status = 422, code = 'FILM_SHOT_TEST') => new ServerError(message, { status, code });
const REFERENCE_LANE = 'runway-creative';
const withWrite = createKeyCachedQueue();
const FALLBACK = {
  clip: 'If the test is inconclusive, re-test with the action reworded or judge a still of the starting positions; no follow-up render is queued for you.',
  still: 'If the test is inconclusive, change the framing or pose and test again; no follow-up render is queued for you.',
};

const storePath = (workId) => {
  if (typeof workId !== 'string' || !WORK_ID_RE.test(workId)) throw fail('Invalid work id', 400, 'VALIDATION_ERROR');
  return join(PATHS.data, 'film-shot-tests', `${workId}.json`);
};

async function readTests(workId) {
  const doc = await readJSONFile(storePath(workId), null, { strict: true, allowArray: false });
  if (doc == null) return [];
  if (!Array.isArray(doc.tests)) throw fail('The shot tests on this machine are unreadable', 500, 'UNREADABLE_STORE');
  return doc.tests;
}

const mutateTests = (workId, mutate) => withWrite(workId, async () => {
  const tests = await readTests(workId);
  const out = await mutate(tests);
  await atomicWrite(storePath(workId), { workId, tests: out.tests });
  return out.result;
});

async function loadScript(workId, input) {
  const [{ getWorkWithBody }, { loadWorkCast }] = await Promise.all([import('../local.js'), import('../workCast.js')]);
  const { manifest, body } = await getWorkWithBody(workId);
  const { active, plan, stable } = checkedFilmScript(manifest, body, input);
  const cast = await loadWorkCast(workId);
  return { manifest, active, plan, stable, cast };
}

function shotTestContinuity({ manifest, active, plan, stable }) {
  const scope = { kind: 'film', id: manifest.id, draftId: active.id };
  const context = manifest.kind === 'screenplay' ? filmContinuityContext(manifest, active.id, plan.scenes, stable) : null;
  return { scope, context };
}

/** Everything a shot's result depends on: camera, references, motion (the composed prompt), model, timing, speed and reverse, a clip's start still and continuity facts. */
async function shotBasisInputs(script, shot, { route, lane = null, mode = null, model = null, reference = null }, {
  scope, context, ledger, hashFile,
}) {
  // A motion reference starts from no still, so it depends on its own files instead.
  const clip = route === 'clip' && !reference;
  const composed = composeFilmShot(script.manifest, script.active, shot, { ...script.cast, clip });
  const continuity = context && await continuityForRender({ ...scope, shotId: shot.sceneId }, { context, ledger });
  const { speedFps, reverse } = cleanShotFinishing(script.active.finishing?.shots?.[shot.sceneId]) ?? {};
  return {
    speedFps, reverse,
    still: clip ? filmDefaultTake(shot, { kind: 'still' })?.filename : null,
    continuity: continuity?.chips.length ? continuityFactsHash(continuity.chips) : null,
    camera: filmShotCamera(script.active.finishing, shot.sceneId), references: composed.referenceFiles || [], motion: composed.prompt,
    ...(reference ? { reference: await (await import('./referenceTake.js')).referenceTestBasis(shot, reference, hashFile) } : {}),
    model, lane: route === 'clip' ? lane : mode, seconds: clip ? await clipBasisSeconds(script, shot, { lane, model }) : shotLength(shot),
  };
}

const shotLength = (shot) => Math.round((shot.endSec - shot.startSec) * 1000) / 1000;
/**
 * The length a clip result depends on: a start offset counts only when it changes the clip that would be ordered, so
 * trimming the take already tested does not make its result stale.
 */
async function clipBasisSeconds(script, shot, target) {
  const needed = testSeconds(script, shot, true);
  const { clipStartSec: _offset, ...untrimmed } = script.active.finishing?.shots?.[shot.sceneId] ?? {};
  const base = filmShotSourceWindow(shot, untrimmed).requiredEndSec;
  if (needed === base) return base;
  const { sameFilmClipOrder } = await import('../filmClips.js');
  return await sameFilmClipOrder(target, base, needed) ? base : needed;
}
/** A clip from a still is ordered at the take length its speed and start offset need (filmClips.js). */
const testSeconds = (script, shot, clip) => (clip
  ? filmShotSourceWindow(shot, script.active.finishing?.shots?.[shot.sceneId]).requiredEndSec : shotLength(shot));

const requireShot = (script, shotId) => {
  const shot = script.plan.scenes.find((item) => item.sceneId === shotId);
  if (!shot) throw fail(`Shot ${shotId} is no longer in the saved script.`, 409, 'FILM_STILLS_STALE');
  return shot;
};

/** Which shot is riskiest, with the evidence from the shots themselves. Reads only; nothing is rendered. */
export async function suggestFilmShotTest(workId, input) {
  const script = await loadScript(workId, input);
  const wanted = input.shotIds && new Set(input.shotIds);
  const shots = script.plan.scenes.filter((shot) => !wanted || wanted.has(shot.sceneId))
    .map((shot) => ({ shotId: shot.sceneId, text: [shot.direction, shot.action, shot.sound].filter(Boolean).join(' . ') }));
  return { draftId: script.active.id, suggestion: suggestShotTest(shots) };
}

async function buildPlan(workId, input) {
  const script = await loadScript(workId, input);
  const shot = requireShot(script, input.shotId);
  const built = buildShotTestSpec(input, { shotSeconds: shotLength(shot) });
  if (built.problem) throw fail(built.problem);
  const planned = planShotTestRoute(built.spec.requirements);
  // The approval belongs to one submission, not to what the test depends on.
  const { expectedRevision: _revision, expectedCredits: _credits, ...reference } = input.reference ?? {};
  const route = input.reference ? 'clip' : input.route ?? planned.route;
  // `model` names a video model: a still test renders on the image route, which has its own catalog.
  const request = input.reference
    ? { route, lane: REFERENCE_LANE, mode: null, model: reference.model, reference }
    : { route, lane: input.lane ?? null, mode: input.mode ?? null, model: route === 'clip' ? input.model ?? null : null };
  const basis = shotTestBasis(await shotBasisInputs(script, shot, request, shotTestContinuity(script)));
  const tests = await readTests(workId);
  const order = script.plan.scenes.map((item) => item.sceneId);
  const next = order[order.indexOf(input.shotId) + 1];
  const seconds = testSeconds(script, shot, route === 'clip' && !input.reference);
  return { script, shot, spec: built.spec, planned, route, request, basis, seconds, tests,
    dependents: [...new Set([...(input.batchShotIds || []).filter((id) => id !== input.shotId), ...(next ? [next] : [])])] };
}

async function renderPreview(workId, input, ctx) {
  const base = { draftVersionId: input.draftVersionId, expectedContentHash: input.expectedContentHash };
  if (input.reference) {
    const { previewFilmReferenceTake } = await import('./referenceTake.js');
    const plan = await previewFilmReferenceTake(workId, input.shotId, { ...base, ...input.reference });
    // Priced in workspace credits, so there is no dollar estimate.
    return { shots: [plan], skipped: plan.blockers.map(({ message }) => ({ shotId: input.shotId, reason: message })), model: input.reference.model,
      estimateUsd: null, unpriced: 0, credits: plan.cost.credits };
  }
  if (ctx.route === 'clip') {
    if (!input.lane) throw fail('Choose a video renderer for the clip test.', 400, 'FILM_CLIPS_LANE');
    const { previewFilmClips } = await import('../filmClips.js');
    return previewFilmClips(workId, { ...base, lane: input.lane, model: input.model ?? null, onlyApproved: false,
      fromShot: input.shotId, toShot: input.shotId, acceptUnpriced: input.acceptUnpriced, expectedFinishingRevision: input.expectedFinishingRevision });
  }
  const { previewFilmStills } = await import('../filmStills.js');
  return previewFilmStills(workId, { ...base, shotIds: [input.shotId], mode: input.mode ?? null, model: ctx.request.model });
}

/**
 * The plan one test would run, for the editor and for outside agents: route and why, inputs, duration, price
 * (or unknown), dependent shots, fallback, whether it is a rehearsal and any current result to reuse.
 * Queues nothing and charges nothing.
 */
export async function previewFilmShotTest(workId, input) {
  const ctx = await buildPlan(workId, input);
  const reusable = input.rerun ? null : currentShotTestResult(ctx.tests, input.shotId, ctx.basis);
  const preview = reusable ? null : await renderPreview(workId, input, ctx);
  const sent = preview?.shots?.[0] ?? null;
  const blockers = reusable ? [] : (preview?.skipped ?? []).filter((item) => item.shotId === input.shotId).map((item) => item.reason);
  return {
    draftId: ctx.script.active.id, shotId: input.shotId, spec: ctx.spec, route: ctx.route, routeWhy: ctx.planned.why,
    evidenceFor: shotTestEvidenceFor({ model: ctx.request.model, productionModel: input.productionModel ?? null }),
    seconds: ctx.seconds, lane: ctx.request.lane, model: preview?.model ?? ctx.request.model, count: sent ? 1 : 0,
    estimateUsd: preview ? preview.estimateUsd : 0, unpriced: preview?.unpriced ?? 0,
    ...(input.reference ? { credits: preview?.credits ?? null } : {}), shot: sent, blockers,
    dependents: ctx.dependents, fallback: FALLBACK[ctx.route], basis: ctx.basis,
    reusable: reusable && { testId: reusable.id, outcome: reusable.outcome, recordedAt: reusable.recordedAt },
  };
}

/** Queue exactly the one test. A current result is reused unless `rerun`; a test already rendering is not queued twice. */
export async function submitFilmShotTest(workId, input) {
  const ctx = await buildPlan(workId, input);
  if (!input.rerun && currentShotTestResult(ctx.tests, input.shotId, ctx.basis)) {
    throw fail('This shot already has a current result. Reuse it, or rerun the test to replace it.', 409, 'FILM_SHOT_TEST_CURRENT');
  }
  const kind = ctx.route === 'clip' ? 'video' : 'image';
  if ((await inFlightFilmShots(workId, kind)).has(input.shotId)) throw fail('A render for this shot is already queued or running.', 409, 'FILM_SHOT_TEST_RENDERING');
  const base = { draftVersionId: input.draftVersionId, expectedContentHash: input.expectedContentHash };
  let queued;
  if (input.reference) {
    if (input.reference.expectedRevision === undefined || input.reference.expectedCredits === undefined) {
      throw fail('Preview this request first, then send its revision and credits.', 400, 'FILM_REFERENCE_APPROVAL');
    }
    const { submitFilmReferenceTake } = await import('./referenceTake.js');
    const { draftId, run } = await submitFilmReferenceTake(workId, input.shotId, { ...base, ...input.reference });
    queued = { draftId, lane: REFERENCE_LANE, model: run.model, jobs: [{ jobId: run.id, shotId: input.shotId }], run };
  } else if (ctx.route === 'clip') {
    if (!input.lane) throw fail('Choose a video renderer for the clip test.', 400, 'FILM_CLIPS_LANE');
    const { queueFilmClips } = await import('../filmClips.js');
    queued = await queueFilmClips(workId, { ...base, lane: input.lane, model: input.model ?? null, onlyApproved: false,
      fromShot: input.shotId, toShot: input.shotId, acceptUnpriced: input.acceptUnpriced, expectedFinishingRevision: input.expectedFinishingRevision });
  } else {
    const { queueFilmStills } = await import('../filmStills.js');
    queued = await queueFilmStills(workId, { ...base, shotIds: [input.shotId], mode: input.mode ?? null, model: ctx.request.model });
  }
  const test = {
    id: `fst-${randomUUID()}`, shotId: input.shotId, draftId: queued.draftId, spec: ctx.spec, route: ctx.route,
    lane: queued.lane ?? queued.mode ?? null, model: queued.model ?? null, productionModel: input.productionModel ?? null,
    evidenceFor: shotTestEvidenceFor({ model: queued.model ?? null, productionModel: input.productionModel ?? null }),
    seconds: ctx.seconds, basis: ctx.basis, request: ctx.request, jobs: queued.jobs, ...(queued.run ? { inputs: queued.run.inputs } : {}), status: 'queued', outcome: null, createdAt: new Date().toISOString(),
  };
  await mutateTests(workId, (tests) => ({
    tests: [...tests.map((item) => (item.shotId === test.shotId && item.status === 'queued' ? { ...item, status: 'superseded' } : item)), test], result: test,
  }));
  console.log(`🧪 Film shot test ${workId}: ${test.shotId} route=${test.route}`);
  return queued.run ? { ...test, run: queued.run } : test;
}

/**
 * File what the director saw on the test's media. The outcome is computed from the observations and coverage:
 * a completed job alone, an unseen requirement or a final pose never passes. A provider refusal is its own outcome.
 */
export async function recordFilmShotTest(workId, testId, input) {
  const tests = await readTests(workId);
  const test = tests.find((item) => item.id === testId);
  if (!test) throw fail('That shot test is not on this machine.', 404, 'FILM_SHOT_TEST_NOT_FOUND');
  const known = new Set(test.spec.requirements.map((req) => req.id));
  const stray = input.observations.find((obs) => !known.has(obs.requirementId));
  if (stray) throw fail(`${stray.requirementId} is not one of this test's requirements.`);
  if (!input.refused && !input.media) throw fail('Name the take you watched so the result links to the actual media.', 422, 'FILM_SHOT_TEST_MEDIA');
  if (input.media) {
    const [{ getWorkWithBody }, { filmScript }] = await Promise.all([import('../local.js'), import('../../../lib/film/filmScript.js')]);
    const shot = filmScript((await getWorkWithBody(workId)).body).scenes.find((item) => item.sceneId === test.shotId);
    if (!shot?.takes.some((take) => take.filename === input.media)) throw fail(`${input.media} is not a take of shot ${test.shotId}.`, 409, 'FILM_SHOT_TEST_MEDIA');
  }
  const evaluated = evaluateShotTest({ requirements: test.spec.requirements, observations: input.observations, coverage: input.coverage, refused: input.refused });
  return mutateTests(workId, (current) => {
    const held = current.find((item) => item.id === testId);
    if (!held) throw fail('That shot test is not on this machine.', 404, 'FILM_SHOT_TEST_NOT_FOUND');
    const recorded = { ...held, status: 'recorded', outcome: evaluated.outcome, findings: evaluated.findings, remedy: evaluated.remedy,
      coverage: input.coverage, media: input.media ?? null, observations: input.observations, recordedAt: new Date().toISOString() };
    return { tests: current.map((item) => (item.id === testId ? recorded : item)), result: recorded };
  });
}

/** This work's tests, each marked current or stale against the saved script, with the shots a stale one affects. */
export async function listFilmShotTests(workId, input) {
  const [tests, script] = await Promise.all([readTests(workId), loadScript(workId, input)]);
  const shots = new Map(script.plan.scenes.map(shot => [shot.sceneId, shot]));
  const settled = tests.filter(test => isSettledShotTest(test) && shots.has(test.shotId));
  const { scope, context } = shotTestContinuity(script);
  const ledger = settled.length && context ? await readRenderContinuityLedger(scope, context) : null;
  // Keep in-flight promises so parallel tests share the work. Both caches expire with this request.
  const fileHashes = new Map();
  const hashFile = (path) => {
    if (!fileHashes.has(path)) fileHashes.set(path, sha256File(path));
    return fileHashes.get(path);
  };
  const bases = new Map();
  const stale = (await mapWithConcurrency(settled, 4, async (test) => {
    const { shotId, request } = test;
    const key = canonicalStringify([shotId, request]);
    if (!bases.has(key)) {
      bases.set(key, shotBasisInputs(script, shots.get(shotId), request, { scope, context, ledger, hashFile }).then(shotTestBasis));
    }
    const basis = await bases.get(key);
    return staleShotTests([test], { [shotId]: basis });
  })).flat();
  const staleIds = new Set(stale.map(item => item.testId));
  return { draftId: script.active.id, tests: tests.map(test => ({ ...test, current: !staleIds.has(test.id) })), stale };
}
