import { describe, it, expect, vi } from 'vitest';
import express from '../../http/index.js';
import { toolkitRouteOptions } from '../../../test/helpers/testRouteOptions.js';
import { request } from '../../testHelper.js';
import { errorMiddleware } from '../../errorHandler.js';
import { createPromptsRoutes } from './prompts.js';
import { createProviderStatusRoutes } from './providerStatus.js';

// #10024 — the prompt-write and usage-limit routes used to hand `req.body`
// straight to services that write prompt files or regex-match a string.
const appFor = (path, router) => {
  const app = express();
  app.use(express.json());
  app.use(path, router);
  app.use(errorMiddleware);
  return app;
};

const promptsService = () => ({
  getStage: vi.fn().mockReturnValue({ name: 'x' }),
  getStageTemplate: vi.fn().mockResolvedValue('tpl'),
  getVariable: vi.fn().mockReturnValue({ content: 'c' }),
  updateStageConfig: vi.fn().mockResolvedValue(),
  updateStageTemplate: vi.fn().mockResolvedValue(),
  previewPrompt: vi.fn().mockResolvedValue('rendered'),
  createVariable: vi.fn().mockResolvedValue(),
  updateVariable: vi.fn().mockResolvedValue(),
});

describe('toolkit prompts routes validate their bodies', () => {
  it('rejects wrong-typed bodies with a 400 VALIDATION_ERROR and never reaches the service', async () => {
    const svc = promptsService();
    const app = appFor('/api/prompts', createPromptsRoutes(svc, toolkitRouteOptions));

    const cases = [
      ['put', '/api/prompts/stages/x', { config: 'nope' }],
      ['put', '/api/prompts/stages/x', { template: 42 }],
      ['post', '/api/prompts/stages/x/preview', ['not', 'a', 'map']],
      ['post', '/api/prompts/variables', { key: 'bad key!', content: 'c' }],
      ['post', '/api/prompts/variables', { content: 'no key' }],
      ['put', '/api/prompts/variables/k', ['x']],
    ];
    for (const [verb, url, body] of cases) {
      const res = await request(app)[verb](url).send(body);
      expect(res.status, `${verb} ${url} ${JSON.stringify(body)}`).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    }
    expect(svc.updateStageConfig).not.toHaveBeenCalled();
    expect(svc.updateStageTemplate).not.toHaveBeenCalled();
    expect(svc.previewPrompt).not.toHaveBeenCalled();
    expect(svc.createVariable).not.toHaveBeenCalled();
    expect(svc.updateVariable).not.toHaveBeenCalled();
  });

  it('still passes valid bodies through, keeping the variable payload beside its key', async () => {
    const svc = promptsService();
    const app = appFor('/api/prompts', createPromptsRoutes(svc, toolkitRouteOptions));

    expect((await request(app).put('/api/prompts/stages/x').send({ config: { model: 'm' }, template: 't' })).status).toBe(200);
    expect(svc.updateStageConfig).toHaveBeenCalledWith('x', { model: 'm' }, 't');
    expect(svc.updateStageTemplate).not.toHaveBeenCalled();
    expect((await request(app).put('/api/prompts/stages/x').send({ template: 'template only' })).status).toBe(200);
    expect(svc.updateStageTemplate).toHaveBeenCalledWith('x', 'template only');

    expect((await request(app).post('/api/prompts/stages/x/preview').send({ a: 1 })).status).toBe(200);
    expect(svc.previewPrompt).toHaveBeenCalledWith('x', { a: 1 });

    expect((await request(app).post('/api/prompts/variables').send({ key: 'my-var', content: 'c', name: 'N' })).status).toBe(201);
    expect(svc.createVariable).toHaveBeenCalledWith('my-var', { content: 'c', name: 'N' });
  });
});

describe('toolkit prompt stage errors', () => {
  it.each(['PROMPT_STAGE_NOT_FOUND', 'PROMPT_TEMPLATE_NOT_FOUND'])('maps %s to 404', async (code) => {
    const svc = promptsService();
    svc.previewPrompt.mockRejectedValue(Object.assign(new Error('gone'), { code }));
    const app = appFor('/api/prompts', createPromptsRoutes(svc, toolkitRouteOptions));
    const res = await request(app).post('/api/prompts/stages/x/preview').send({});
    expect([res.status, res.body.code]).toEqual([404, 'NOT_FOUND']);
  });

  it('answers an update of a deleted stage with a 404', async () => {
    const svc = promptsService();
    const gone = Object.assign(new Error('gone'), { code: 'PROMPT_STAGE_NOT_FOUND' });
    svc.updateStageConfig.mockRejectedValue(gone);
    svc.updateStageTemplate.mockRejectedValue(gone);
    const app = appFor('/api/prompts', createPromptsRoutes(svc, toolkitRouteOptions));
    for (const body of [{ config: { model: 'm' }, template: 't' }, { config: { model: 'm' } }, { template: 't' }]) {
      const res = await request(app).put('/api/prompts/stages/x').send(body);
      expect([res.status, res.body.code]).toEqual([404, 'NOT_FOUND']);
    }
  });
});

describe('toolkit provider-status usage-limit route validates its body', () => {
  it('400s a non-string waitTime instead of letting the status service throw a 500', async () => {
    const status = { markUsageLimit: vi.fn().mockResolvedValue({ ok: true }) };
    const app = appFor('/api/status', createProviderStatusRoutes(status, toolkitRouteOptions));

    const bad = await request(app).post('/api/status/p1/usage-limit').send({ waitTime: { hours: 1 } });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('VALIDATION_ERROR');
    expect(status.markUsageLimit).not.toHaveBeenCalled();

    const ok = await request(app).post('/api/status/p1/usage-limit').send({ message: 'm', waitTime: '2 hours' });
    expect(ok.status).toBe(200);
    expect(status.markUsageLimit).toHaveBeenCalledWith('p1', { message: 'm', waitTime: '2 hours' });
  });
});
