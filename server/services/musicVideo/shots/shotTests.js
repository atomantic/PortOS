/**
 * Music Video "Test this shot first" (#25125): adapts the shared shot-test core to a project's scene renders.
 *
 * A preview queues nothing; a submit queues exactly the one named scene through the same frame/clip render
 * services the board uses, and files a test record. A finished job proves nothing: the outcome is recorded
 * from what the director saw. The production pilot's review record stays the authority for a scene it has
 * already judged: a current pilot pass (including a director's manual acceptance) is reused as the result
 * rather than rendered again, and a recorded test links the pilot review it sits beside.
 *
 *   data/music-video-shot-tests/<projectId>.json   { projectId, tests: [...] }   machine-local
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { atomicWrite, PATHS, readJSONFile } from '../../../lib/fileUtils.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { canonicalStringify } from '../../../lib/objects.js';
import {
  buildShotTestSpec, currentShotTestResult, evaluateShotTest, planShotTestRoute, shotTestBasis, shotTestEvidenceFor, staleShotTests, suggestShotTest,
} from '../../../lib/shotTest/shotTest.js';
import { requireProject } from '../requireProject.js';
import { listInFlightSceneJobs } from '../sceneJobs.js';
import { projectProductionRuns } from '../production/productionRun.js';
import { currentPilotPass, presentProductionPilot } from '../production/productionPilot.js';
import { stepPriceUsd } from '../production/productionPool.js';

const PROJECT_ID_RE = /^[\w-]{1,128}$/;
const fail = (message, status = 422, code = 'MUSIC_VIDEO_SHOT_TEST') => new ServerError(message, { status, code });
const withWrite = createKeyCachedQueue();
const FALLBACK = {
  clip: 'If the test is inconclusive, re-test with the action reworded or judge a still of the starting positions; no follow-up render is queued for you.',
  still: 'If the test is inconclusive, change the framing or pose and test again; no follow-up render is queued for you.',
};

const storePath = (projectId) => {
  if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId)) throw fail('Invalid project id', 400, 'VALIDATION_ERROR');
  return join(PATHS.data, 'music-video-shot-tests', `${projectId}.json`);
};

async function readTests(projectId) {
  const doc = await readJSONFile(storePath(projectId), null, { strict: true, allowArray: false });
  if (doc == null) return [];
  if (!Array.isArray(doc.tests)) throw fail('The shot tests on this machine are unreadable', 500, 'UNREADABLE_STORE');
  return doc.tests;
}

const mutateTests = (projectId, mutate) => withWrite(projectId, async () => {
  const out = await mutate(await readTests(projectId));
  await atomicWrite(storePath(projectId), { projectId, tests: out.tests });
  return out.result;
});

const requireScene = (project, sceneId) => {
  const scene = project.scenes?.find((item) => item.sceneId === sceneId);
  if (!scene) throw fail(`Shot ${sceneId} is not in this project.`, 404, 'NOT_FOUND');
  return scene;
};

const sceneSeconds = (scene) => Math.round((scene.endSec - scene.startSec) * 1000) / 1000;
const LANE = { clip: 'video', still: 'image' };

/** The scene's own words about what happens: the shot-intent contract first, then the frame prompt. */
function sceneEvidence(scene) {
  const contract = scene.direction?.actionContract;
  return {
    shotId: scene.sceneId,
    text: [contract?.purpose, typeof scene.direction?.camera === 'string' ? scene.direction.camera : null, scene.framePrompt || scene.prompt].filter(Boolean).join(' . '),
    actions: contract?.actions, reactions: contract?.reactions,
    cameraConstraints: contract?.cameraConstraints, acceptanceCriteria: contract?.acceptanceCriteria,
  };
}

/** Which scene is riskiest, with the evidence from the scenes themselves. Reads only; nothing is rendered. */
export async function suggestMusicVideoShotTest(projectId, input = {}) {
  const project = await requireProject(projectId);
  const wanted = input.sceneIds && new Set(input.sceneIds);
  const scenes = (project.scenes || []).filter((scene) => !wanted || wanted.has(scene.sceneId));
  return { suggestion: suggestShotTest(scenes.map(sceneEvidence)) };
}

/** The route and model a scene's test renders on; the project's backend decides the clip's. */
const requestFor = (project, route, input) => ({
  route, tier: route === 'clip' ? input.tier ?? null : null,
  backend: route === 'clip' ? project.videoSettings?.backend ?? null : null, model: input.model ?? null,
});

const SCENE_INPUTS = ['direction', 'framePrompt', 'prompt', 'endFramePrompt', 'clipReferenceIds', 'characterVariant', 'shotMode', 'performanceStyle', 'visualLayer', 'startSec', 'endSec'];

/**
 * Everything a scene's result depends on: its camera and direction, prompts, references, the project's style
 * and video settings, plus the route, model and length. Labels, notes, takes and the selected media are not
 * inputs, so editing them leaves a result current.
 */
const basisFor = (project, scene, request) => shotTestBasis({
  camera: { scene: Object.fromEntries(SCENE_INPUTS.map((key) => [key, scene[key] ?? null])), videoSettings: project.videoSettings ?? null },
  references: [], motion: { style: project.visualSpec ?? null, references: project.styleReferences ?? null },
  model: request.model, lane: [request.route, request.backend, request.tier].filter(Boolean).join(':'), seconds: sceneSeconds(scene),
});

/** The newest pilot record of a scene in any production run, as the director sees it. Read-time only. */
function pilotRecordFor(project, sceneId) {
  for (const run of [...projectProductionRuns(project)].reverse()) {
    const pilot = run.pilot?.scenes?.find((item) => item.sceneId === sceneId && item.reviewRunId);
    if (pilot) {
      const present = presentProductionPilot(project, pilot);
      return { runId: run.id, reviewRunId: pilot.reviewRunId, status: present.status, accepted: pilot.accepted ?? null,
        passed: currentPilotPass(project, pilot), repair: present.repair ?? null };
    }
  }
  return null;
}

function pricing(project, scene, route) {
  const backend = project.videoSettings?.backend;
  if (route === 'still') return { estimateUsd: null, unpriced: 1 };
  const price = stepPriceUsd({ route: { kind: 'video', mode: backend, model: null }, project, scene, stepKind: 'clip' });
  return price == null ? { estimateUsd: null, unpriced: 1 } : { estimateUsd: price, unpriced: 0 };
}

async function buildPlan(projectId, input) {
  const project = await requireProject(projectId);
  const scene = requireScene(project, input.sceneId);
  if (!(scene.endSec > scene.startSec)) throw fail('The shot has no authored song window to test.');
  const built = buildShotTestSpec(input, { shotSeconds: sceneSeconds(scene) });
  if (built.problem) throw fail(built.problem);
  const planned = planShotTestRoute(built.spec.requirements);
  const route = input.route ?? planned.route;
  const request = requestFor(project, route, input);
  const order = project.scenes.map((item) => item.sceneId);
  const next = order[order.indexOf(scene.sceneId) + 1];
  return { project, scene, spec: built.spec, planned, route, request, basis: basisFor(project, scene, request), tests: await readTests(projectId),
    dependents: [...new Set([...(input.batchSceneIds || []).filter((id) => id !== scene.sceneId), ...(next ? [next] : [])])] };
}

/**
 * The plan one test would run, for the editor and for outside agents: route and why, inputs, duration, price
 * (or unknown), dependent shots, fallback, whether it is a rehearsal and any current result to reuse (a
 * recorded test, or the pilot's own current review). Queues nothing and charges nothing.
 */
export async function previewMusicVideoShotTest(projectId, input) {
  const ctx = await buildPlan(projectId, input);
  const pilot = pilotRecordFor(ctx.project, ctx.scene.sceneId);
  const recorded = input.rerun ? null : currentShotTestResult(ctx.tests, ctx.scene.sceneId, ctx.basis);
  const pilotReusable = !input.rerun && !recorded && pilot?.passed ? pilot : null;
  const reusable = recorded || pilotReusable;
  const inFlight = listInFlightSceneJobs(projectId).some((job) => job.sceneId === ctx.scene.sceneId && job.lane === LANE[ctx.route]);
  return {
    sceneId: ctx.scene.sceneId, spec: ctx.spec, route: ctx.route, routeWhy: ctx.planned.why,
    evidenceFor: shotTestEvidenceFor({ model: input.model ?? null, productionModel: input.productionModel ?? null }),
    seconds: sceneSeconds(ctx.scene), backend: ctx.request.backend, tier: ctx.request.tier, model: ctx.request.model,
    count: reusable ? 0 : 1, ...(reusable ? { estimateUsd: 0, unpriced: 0 } : pricing(ctx.project, ctx.scene, ctx.route)),
    blockers: reusable ? [] : inFlight ? ['A render for this shot is already queued or running.'] : [],
    dependents: ctx.dependents, fallback: FALLBACK[ctx.route], basis: ctx.basis, pilot,
    reusable: reusable && (recorded
      ? { source: 'test', testId: recorded.id, outcome: recorded.outcome, recordedAt: recorded.recordedAt }
      : { source: 'pilot', runId: pilot.runId, reviewRunId: pilot.reviewRunId, accepted: pilot.accepted }),
  };
}

/** Queue exactly the one test. A current result is reused unless `rerun`; a test already rendering is not queued twice. */
export async function submitMusicVideoShotTest(projectId, input) {
  const ctx = await buildPlan(projectId, input);
  const pilot = pilotRecordFor(ctx.project, ctx.scene.sceneId);
  if (!input.rerun && (currentShotTestResult(ctx.tests, ctx.scene.sceneId, ctx.basis) || pilot?.passed)) {
    throw fail('This shot already has a current result. Reuse it, or rerun the test to replace it.', 409, 'MUSIC_VIDEO_SHOT_TEST_CURRENT');
  }
  if (listInFlightSceneJobs(projectId).some((job) => job.sceneId === ctx.scene.sceneId && job.lane === LANE[ctx.route])) {
    throw fail('A render for this shot is already queued or running.', 409, 'MUSIC_VIDEO_SHOT_TEST_RENDERING');
  }
  const { renderSceneClips, renderSceneFrames } = await import('../sceneCardRender.js');
  const queued = ctx.route === 'clip'
    ? await renderSceneClips(ctx.project, { sceneId: ctx.scene.sceneId, ...(input.tier ? { tier: input.tier } : {}) })
    : await renderSceneFrames(ctx.project, { sceneId: ctx.scene.sceneId, takeNote: true });
  const test = {
    id: `mvst-${randomUUID()}`, sceneId: ctx.scene.sceneId, shotId: ctx.scene.sceneId, spec: ctx.spec, route: ctx.route, model: ctx.request.model,
    productionModel: input.productionModel ?? null, evidenceFor: shotTestEvidenceFor({ model: ctx.request.model, productionModel: input.productionModel ?? null }),
    seconds: sceneSeconds(ctx.scene), basis: ctx.basis, request: ctx.request, jobId: queued.jobId ?? null,
    pilot: pilot && { runId: pilot.runId, reviewRunId: pilot.reviewRunId }, status: 'queued', outcome: null, createdAt: new Date().toISOString(),
  };
  await mutateTests(projectId, (tests) => ({
    tests: [...tests.map((item) => (item.sceneId === test.sceneId && item.status === 'queued' ? { ...item, status: 'superseded' } : item)), test], result: test,
  }));
  console.log(`🧪 Music Video shot test ${projectId}: ${test.sceneId} route=${test.route}`);
  return test;
}

/**
 * File what the director saw on the test's media. The outcome is computed from the observations and coverage:
 * a completed job alone, an unseen requirement or a final pose never passes. A provider refusal is its own outcome.
 */
export async function recordMusicVideoShotTest(projectId, testId, input) {
  const tests = await readTests(projectId);
  const test = tests.find((item) => item.id === testId);
  if (!test) throw fail('That shot test is not on this machine.', 404, 'MUSIC_VIDEO_SHOT_TEST_NOT_FOUND');
  const known = new Set(test.spec.requirements.map((req) => req.id));
  const stray = input.observations.find((obs) => !known.has(obs.requirementId));
  if (stray) throw fail(`${stray.requirementId} is not one of this test's requirements.`);
  if (!input.refused && !input.media) throw fail('Name the take you watched so the result links to the actual media.', 422, 'MUSIC_VIDEO_SHOT_TEST_MEDIA');
  if (input.media) {
    const scene = requireScene(await requireProject(projectId), test.sceneId);
    if (!scene.takes?.some((take) => take.assetId === input.media)) throw fail(`${input.media} is not a take of shot ${test.sceneId}.`, 409, 'MUSIC_VIDEO_SHOT_TEST_MEDIA');
  }
  const evaluated = evaluateShotTest({ requirements: test.spec.requirements, observations: input.observations, coverage: input.coverage, refused: input.refused });
  return mutateTests(projectId, (current) => {
    const held = current.find((item) => item.id === testId);
    if (!held) throw fail('That shot test is not on this machine.', 404, 'MUSIC_VIDEO_SHOT_TEST_NOT_FOUND');
    const recorded = { ...held, status: 'recorded', outcome: evaluated.outcome, findings: evaluated.findings, remedy: evaluated.remedy,
      coverage: input.coverage, media: input.media ?? null, observations: input.observations, recordedAt: new Date().toISOString() };
    return { tests: current.map((item) => (item.id === testId ? recorded : item)), result: recorded };
  });
}

/** This project's tests, each marked current or stale against the scene's present inputs, with the shots a stale one affects. */
export async function listMusicVideoShotTests(projectId) {
  const [tests, project] = await Promise.all([readTests(projectId), requireProject(projectId)]);
  // Each test is judged against its own request: a still and a clip of one shot never share a fingerprint.
  const bases = new Map();
  const stale = tests.flatMap((test) => {
    const scene = project.scenes?.find((item) => item.sceneId === test.sceneId);
    if (!scene) return [];
    const key = canonicalStringify([test.sceneId, test.request]);
    if (!bases.has(key)) bases.set(key, basisFor(project, scene, test.request));
    return staleShotTests([test], { [test.sceneId]: bases.get(key) });
  }).map(({ testId, shotId }) => ({ testId, sceneId: shotId }));
  return { tests: tests.map((test) => ({ ...test, current: !stale.some((item) => item.testId === test.id), pilot: pilotRecordFor(project, test.sceneId) })), stale };
}
