import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPromptsService } from '../lib/aiToolkit/prompts.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { PATHS } from '../lib/fileUtils.js';
import { buildPrompt, setAIToolkit } from '../services/promptService.js';
import { CREATIVE_LATITUDE_HEADING } from '../lib/creative/creativeLatitude.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { createPortOSPromptsRoutes } from './prompts.js';
import { PROTECTED_STAGE_KEYS, SYSTEM_STAGE_KEYS, stageReferencedBy } from '../lib/promptSystemStages.js';

// Stage partials are read from PATHS.data, which must never be the live tree here.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-prompt-preview-') }));
afterAll(cleanupTempDataRoots);

// Referenced by `server/` source but deliberately NOT in the curated badge
// set — the case #3335 exists for.
const REFERENCED_STAGE = 'pipeline-series-concept-judge';

const STAGES = {
  [REFERENCED_STAGE]: { name: 'Referenced stage' },
  'brain-classifier': { name: 'Brain Classifier', description: 'Classify a thought' },
  'my-own-stage': { name: 'My Own Stage', description: 'User authored' },
};

function makeApp(overrides = {}) {
  const deleteStage = vi.fn(async () => {});
  const toolkit = {
    services: {
      prompts: {
        getStages: () => STAGES,
        getStage: (name) => STAGES[name] || null,
        getStageTemplate: async () => 'body',
        getVariables: () => ({}),
        deleteStage,
        ...overrides,
      },
    },
  };
  // Production hands the route and promptService the same toolkit instance.
  setAIToolkit(toolkit);
  const app = express();
  app.use(express.json());
  app.use('/api/prompts', createPortOSPromptsRoutes(toolkit));
  app.use(errorMiddleware);
  return { app, deleteStage };
}

it('creates one variable and returns a conflict for each concurrent duplicate', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'portos-prompt-routes-'));
  try {
    const service = createPromptsService({ dataDir });
    await service.init();
    const { app } = makeApp(service);
    const attempts = await Promise.all(Array.from({ length: 20 }, (_, i) => (
      request(app).post('/api/prompts/variables')
        .send({ key: 'example', name: 'Example', content: `value ${i}` })
    )));
    const created = attempts.findIndex((response) => response.status === 200);
    expect(created).toBeGreaterThanOrEqual(0);
    expect(attempts.filter((_, i) => i !== created).map(({ status, body }) => [status, body.code]))
      .toEqual(Array.from({ length: 19 }, () => [409, 'CONFLICT']));
    const saved = await request(app).get('/api/prompts/variables');
    expect(saved.body.variables).toEqual({ example: expect.objectContaining({ content: `value ${created}` }) });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

it('maps stage create/delete races and preview of blank or missing templates', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'portos-prompt-routes-'));
  try {
    const service = createPromptsService({ dataDir });
    await service.init();
    const { app } = makeApp(service);
    const outcomes = (responses) => responses.map(({ status, body }) => `${status} ${body.code ?? ''}`.trim()).sort();
    const race = (send) => Promise.all(Array.from({ length: 5 }, send));

    const creates = await race(() => request(app).post('/api/prompts').send({ stageName: 'example', name: 'Example' }));
    expect(outcomes(creates)).toEqual(['200', ...Array(4).fill('409 CONFLICT')]);

    // An unclassified stage counts as creative, so this also pins that a blank one gets no clause.
    const blank = await request(app).post('/api/prompts/example/preview').send({});
    expect([blank.status, blank.body]).toEqual([200, { preview: '' }]);
    await expect(buildPrompt('example')).rejects.toMatchObject({ code: 'PROMPT_TEMPLATE_NOT_FOUND' });

    await rm(join(dataDir, 'prompts', 'stages', 'example.md'));
    const missing = await request(app).post('/api/prompts/example/preview').send({});
    expect([missing.status, missing.body.code]).toEqual([404, 'NOT_FOUND']);

    const deletes = await race(() => request(app).delete('/api/prompts/example'));
    expect(outcomes(deletes)).toEqual(['200', ...Array(4).fill('404 NOT_FOUND')]);

    // Hold the pre-check at "exists" to stand for an update that raced the delete.
    const { app: staleApp } = makeApp({ ...service, getStage: () => ({ name: 'Example' }) });
    for (const body of [{ model: 'new' }, { template: 'late body' }]) {
      const late = await request(staleApp).put('/api/prompts/example').send(body);
      expect([late.status, late.body.code]).toEqual([404, 'NOT_FOUND']);
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

it('previews a stage with the same text a run sends', async () => {
  const service = createPromptsService({ dataDir: PATHS.data });
  await service.init();
  const partialsDir = join(PATHS.data, 'prompts', '_partials');
  await mkdir(partialsDir, { recursive: true });
  await writeFile(join(partialsDir, 'greeting.md'), 'Hello {{project.name}}.');
  await service.createVariable('tone', { content: 'shared tone' });
  await service.createVariable('style', { content: 'shared style' });
  const template = '{{> greeting }} {{tone}}, {{style}}';
  for (const stageName of ['cos-example', 'cd-example']) {
    await service.createStage(stageName, { name: 'Example', variables: ['tone', 'style'] }, template);
  }
  const { app } = makeApp(service);
  const testData = { project: { name: 'Example' }, tone: 'caller tone' };
  const preview = async (stageName) => (
    (await request(app).post(`/api/prompts/${stageName}/preview`).send({ testData })).body.preview
  );

  const plain = await preview('cos-example');
  expect(plain).toBe('Hello Example. caller tone, shared style');
  expect(plain).toBe(await buildPrompt('cos-example', testData));

  const creative = await preview('cd-example');
  expect(creative).toContain(CREATIVE_LATITUDE_HEADING);
  expect(creative).toBe(await buildPrompt('cd-example', testData));

  // A template that names a missing partial, or one that includes itself, is an editing mistake.
  await writeFile(join(partialsDir, 'loop.md'), '{{> loop }}');
  for (const [name, message] of [['greting', 'Prompt partial not found: "greting"'], ['loop', 'cyclic partial']]) {
    await service.updateStageTemplate('cos-example', `{{> ${name} }}`);
    const refused = await request(app).post('/api/prompts/cos-example/preview').send({});
    expect([refused.status, refused.body.code]).toEqual([422, 'PROMPT_PARTIAL_INVALID']);
    expect(refused.body.error).toContain(message);
  }
});

describe('prompts routes — system stages', () => {
  it('rejects a repeated query key with 400 (protected-stage force, #16428)', async () => {
    const res = await request(app).delete('/api/prompts/any-stage?force=true&force=true');
    expect(res.status).toBe(400);
  });

  let app;
  let deleteStage;
  beforeEach(() => {
    ({ app, deleteStage } = makeApp());
  });

  // The wire body is the contract the Prompt Manager consumes; the client
  // suite mocks apiPrompts, so this is the only place the shape is pinned.
  it('GET / returns the stage map AND the system-stage key list', async () => {
    const r = await request(app).get('/api/prompts');
    expect(r.status).toBe(200);
    expect(r.body.stages).toEqual(STAGES);
    expect(r.body.systemStages).toEqual(SYSTEM_STAGE_KEYS);
    expect(r.body.systemStages).toContain('cos-task-enhance');
  });

  it('GET /:stage/usage reports a system stage with its usage list', async () => {
    const r = await request(app).get('/api/prompts/brain-classifier/usage');
    expect(r.status).toBe(200);
    expect(r.body.isSystemStage).toBe(true);
    expect(r.body.canDelete).toBe(false);
    expect(r.body.usedBy).toEqual(['Brain thought classification']);
    expect(r.body.warning).toMatch(/system stage/i);
  });

  it('GET /:stage/usage reports a user stage as deletable with no usage', async () => {
    const r = await request(app).get('/api/prompts/my-own-stage/usage');
    expect(r.body).toMatchObject({
      isSystemStage: false, canDelete: true, usedBy: [], referencedBy: [], warning: null,
    });
  });

  it('GET /:stage/usage names the source files for a referenced non-system stage', async () => {
    const r = await request(app).get(`/api/prompts/${REFERENCED_STAGE}/usage`);
    expect(r.status).toBe(200);
    // The badge stays curated-only; only protection widens.
    expect(r.body.isSystemStage).toBe(false);
    expect(r.body.usedBy).toEqual([]);
    expect(r.body.canDelete).toBe(false);
    expect(r.body.referencedBy).toEqual(stageReferencedBy(REFERENCED_STAGE));
    expect(r.body.referencedBy.length).toBeGreaterThan(0);
    expect(r.body.warning).toMatch(/resolves this stage by name/i);
  });

  it('GET /:stage/usage still lists call sites alongside a curated stage', async () => {
    const r = await request(app).get('/api/prompts/brain-classifier/usage');
    expect(r.body.referencedBy).toEqual(stageReferencedBy('brain-classifier'));
  });

  it('DELETE /:stage refuses a system stage without force', async () => {
    const r = await request(app).delete('/api/prompts/brain-classifier');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('SYSTEM_STAGE_PROTECTED');
    expect(deleteStage).not.toHaveBeenCalled();
  });

  it('DELETE /:stage honors ?force=true on a system stage', async () => {
    const r = await request(app).delete('/api/prompts/brain-classifier?force=true');
    expect(r.status).toBe(200);
    expect(deleteStage).toHaveBeenCalledWith('brain-classifier');
  });

  it('DELETE /:stage deletes a user stage outright', async () => {
    const r = await request(app).delete('/api/prompts/my-own-stage');
    expect(r.status).toBe(200);
    expect(deleteStage).toHaveBeenCalledWith('my-own-stage');
  });

  it('DELETE /:stage refuses a referenced non-system stage without force', async () => {
    const r = await request(app).delete(`/api/prompts/${REFERENCED_STAGE}`);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('SYSTEM_STAGE_PROTECTED');
    expect(deleteStage).not.toHaveBeenCalled();
  });

  it('DELETE /:stage honors ?force=true on a referenced non-system stage', async () => {
    const r = await request(app).delete(`/api/prompts/${REFERENCED_STAGE}?force=true`);
    expect(r.status).toBe(200);
    expect(deleteStage).toHaveBeenCalledWith(REFERENCED_STAGE);
  });

  // The guard and the usage report must agree on the SAME list — the drift
  // between two hand-copied arrays is what #3314 removed. #3335 widened the
  // guard past the badge, so `canDelete` (not `isSystemStage`) is what has to
  // match it.
  it('guards exactly the keys the usage endpoint reports as undeletable', async () => {
    for (const key of PROTECTED_STAGE_KEYS) {
      const usage = await request(app).get(`/api/prompts/${encodeURIComponent(key)}/usage`);
      expect(usage.body.canDelete, `${key} usage`).toBe(false);
      const del = await request(app).delete(`/api/prompts/${encodeURIComponent(key)}`);
      expect(del.status, `${key} delete`).toBe(400);
    }
  });

  it('still badges only the curated system stages', async () => {
    for (const key of SYSTEM_STAGE_KEYS) {
      const usage = await request(app).get(`/api/prompts/${key}/usage`);
      expect(usage.body.isSystemStage).toBe(true);
    }
    const badged = PROTECTED_STAGE_KEYS.filter((key) => SYSTEM_STAGE_KEYS.includes(key));
    expect(badged).toHaveLength(SYSTEM_STAGE_KEYS.length);
    expect(PROTECTED_STAGE_KEYS.length).toBeGreaterThan(SYSTEM_STAGE_KEYS.length * 5);
  });
});

describe('prompts routes — name validation (#9152)', () => {
  const writers = () => ({
    updateStageTemplate: vi.fn(async () => {}),
    updateStageConfig: vi.fn(async () => {}),
    createStage: vi.fn(async () => {}),
    createVariable: vi.fn(async () => {}),
    updateVariable: vi.fn(async () => {}),
    getVariable: (k) => (k === 'known' ? { content: 'x' } : null),
    getStageTemplate: vi.fn(async () => 'p'),
  });

  it.each(['..%2Fx', 'a%2Fb', 'Upper', 'has%20space'])('rejects stage param %s with 400 and touches nothing', async (bad) => {
    const svc = writers();
    const { app } = makeApp(svc);
    for (const r of [
      await request(app).put(`/api/prompts/${bad}`).send({ template: 'x' }),
      await request(app).get(`/api/prompts/${bad}`),
      await request(app).post(`/api/prompts/${bad}/preview`).send({}),
      await request(app).get(`/api/prompts/${bad}/usage`),
    ]) {
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
    }
    expect(svc.updateStageTemplate).not.toHaveBeenCalled();
    expect(svc.getStageTemplate).not.toHaveBeenCalled();
  });

  it('rejects an invalid stageName / variable key on create without writing', async () => {
    const svc = writers();
    const { app } = makeApp(svc);
    const a = await request(app).post('/api/prompts').send({ stageName: '../evil', name: 'n' });
    const b = await request(app).post('/api/prompts/variables').send({ key: 'a/b', content: 'c' });
    const c = await request(app).put('/api/prompts/variables/..%2Fx').send({ content: 'c' });
    expect([a.status, b.status, c.status]).toEqual([400, 400, 400]);
    expect(svc.createStage).not.toHaveBeenCalled();
    expect(svc.createVariable).not.toHaveBeenCalled();
  });

  it('PUT on an unknown stage is 404 and writes nothing', async () => {
    const svc = writers();
    const { app } = makeApp(svc);
    const r = await request(app).put('/api/prompts/no-such-stage').send({ template: 'x' });
    expect(r.status).toBe(404);
    expect(svc.updateStageTemplate).not.toHaveBeenCalled();
  });

  it.each([
    ['delete', '/no-such-stage'],
    ['post', '/no-such-stage/preview'],
    ['put', '/variables/no-such-variable'],
  ])('%s %s refuses a missing record before dispatch', async (method, path) => {
    const svc = writers();
    const { app, deleteStage } = makeApp(svc);
    const response = await request(app)[method](`/api/prompts${path}`).send({});
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('NOT_FOUND');
    expect(deleteStage).not.toHaveBeenCalled();
    expect(svc.getStageTemplate).not.toHaveBeenCalled();
    expect(svc.updateVariable).not.toHaveBeenCalled();
  });

  it('previews an existing stage and updates an existing variable', async () => {
    const svc = writers();
    const { app } = makeApp(svc);
    const preview = await request(app).post('/api/prompts/my-own-stage/preview').send({});
    expect(preview.status).toBe(200);
    expect(preview.body.preview).toMatch(/\np$/);
    const update = await request(app).put('/api/prompts/variables/known').send({ content: 'new' });
    expect(update.status).toBe(200);
    expect(svc.updateVariable).toHaveBeenCalledWith('known', expect.objectContaining({ content: 'new' }), { existingOnly: true });
  });

  it('creating an existing stage or variable is 409', async () => {
    const svc = writers();
    svc.createVariable.mockRejectedValueOnce(Object.assign(new Error('Variable known already exists'), { code: 'PROMPT_VARIABLE_EXISTS' }));
    const { app } = makeApp(svc);
    const a = await request(app).post('/api/prompts').send({ stageName: 'my-own-stage', name: 'n' });
    const b = await request(app).post('/api/prompts/variables').send({ key: 'known', content: 'c' });
    expect([a.status, b.status]).toEqual([409, 409]);
    expect(svc.createStage).not.toHaveBeenCalled();
  });

  it('every shipped stage name and variable key passes the schemas', async () => {
    const { readFileSync } = await import('node:fs');
    const { promptStageNameSchema, promptVariableKeySchema } = await import('../lib/promptValidation.js');
    const dir = new URL('../../data.reference/prompts/', import.meta.url);
    const stages = Object.keys(JSON.parse(readFileSync(new URL('stage-config.json', dir), 'utf-8')).stages);
    const vars = Object.keys(JSON.parse(readFileSync(new URL('variables.json', dir), 'utf-8')).variables);
    expect(stages.filter((k) => !promptStageNameSchema.safeParse(k).success)).toEqual([]);
    expect(vars.filter((k) => !promptVariableKeySchema.safeParse(k).success)).toEqual([]);
  });
});
