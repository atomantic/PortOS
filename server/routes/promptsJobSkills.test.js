import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

// Job skill template routes (#8762): the name is a URL segment Express has
// already decoded, so it must never reach the filesystem unchecked, and the
// save is host control — a skill template is the prompt a job's agent runs.
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn().mockResolvedValue(false),
}));

const fsCalls = vi.hoisted(() => ({ write: vi.fn(async () => {}), read: vi.fn(async () => 'template body') }));
vi.mock('../lib/fileUtils.js', async (importOriginal) => ({
  ...await importOriginal(),
  ensureDir: vi.fn(async () => {}),
  writeFileGuarded: fsCalls.write,
  tryReadFile: fsCalls.read,
}));

const rmCalls = vi.hoisted(() => ({ rm: vi.fn(async () => {}) }));
vi.mock('node:fs/promises', async (importOriginal) => ({ ...await importOriginal(), rm: rmCalls.rm }));

vi.mock('../services/autonomousJobs.js', async () => {
  const templates = await vi.importActual('../services/autonomousJobs/skillTemplates.js');
  const { LEGACY_JOB_SKILL_OVERRIDES } = await vi.importActual('../services/autonomousJobs/constants.js');
  return {
    listJobSkillTemplates: vi.fn(async () => []),
    loadJobSkillTemplate: templates.loadJobSkillTemplate,
    saveJobSkillTemplate: templates.saveJobSkillTemplate,
    deleteJobSkillTemplate: templates.deleteJobSkillTemplate,
    getJobEffectivePrompt: vi.fn(async () => ''),
    getJob: vi.fn(async () => null),
    LEGACY_JOB_SKILL_OVERRIDES,
  };
});

import { getJobEffectivePrompt, getJobPromptOverride } from '../services/autonomousJobs/skillTemplates.js';
import { authGate, hostControlRouteGate } from '../services/authGate.js';
import { LEGACY_JOB_SKILL_OVERRIDES } from '../services/autonomousJobs/constants.js';
import { createPortOSPromptsRoutes } from './prompts.js';

const VALID = '## Prompt Template\nDo the thing';
const SKILL = Object.values(LEGACY_JOB_SKILL_OVERRIDES)[0];

const buildApp = (remoteAddress) => {
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
    next();
  });
  app.use(authGate);
  app.use(hostControlRouteGate);
  app.use(express.json());
  app.use('/api/prompts', createPortOSPromptsRoutes({ services: { prompts: {} } }));
  app.use(errorMiddleware);
  return app;
};

describe('job skill template routes (#8762)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects a traversal or unknown name with 400 and touches no file', async () => {
    for (const name of ['..%2F..%2Fx', '..%2FAGENTS', 'not-a-known-skill']) {
      const put = await request(buildApp('127.0.0.1')).put(`/api/prompts/skills/jobs/${name}`).send({ content: VALID });
      expect(put.status).toBe(400);
      expect(put.body.error).toMatch(/Unknown job skill/);
      const get = await request(buildApp('127.0.0.1')).get(`/api/prompts/skills/jobs/${name}`);
      expect(get.status).toBe(400);
    }
    expect(fsCalls.write).not.toHaveBeenCalled();
    expect(fsCalls.read).not.toHaveBeenCalled();
  });

  it('refuses a remote password-free caller and lets the local operator save', async () => {
    const remote = await request(buildApp('192.0.2.10')).put(`/api/prompts/skills/jobs/${SKILL}`).send({ content: 'x' });
    expect(remote.status).toBe(403);
    expect(remote.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(fsCalls.write).not.toHaveBeenCalled();

    const local = await request(buildApp('127.0.0.1')).put(`/api/prompts/skills/jobs/${SKILL}`).send({ content: VALID });
    expect(local.status).toBe(200);
    expect(fsCalls.write).toHaveBeenCalledTimes(1);
    expect(fsCalls.write.mock.calls[0][0]).toMatch(new RegExp(`${SKILL}\\.md$`));
  });

  it('refuses an override with no Prompt Template section and writes nothing', async () => {
    const res = await request(buildApp('127.0.0.1')).put(`/api/prompts/skills/jobs/${SKILL}`).send({ content: '## Steps\nfree-form text' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Prompt Template/);
    expect(fsCalls.write).not.toHaveBeenCalled();
  });

  describe('DELETE', () => {
    const JOB_ID = Object.keys(LEGACY_JOB_SKILL_OVERRIDES)[0];
    const job = { id: JOB_ID, name: 'Example', promptTemplate: 'the job own prompt' };

    it('removes the override so the job runs its own prompt again', async () => {
      let installed = '## Prompt Template\noverride prompt';
      fsCalls.read.mockImplementation(async () => installed);
      rmCalls.rm.mockImplementation(async () => { installed = null; });
      expect(await getJobEffectivePrompt(job)).toContain('override prompt');

      const res = await request(buildApp('127.0.0.1')).delete(`/api/prompts/skills/jobs/${SKILL}`);
      expect(res.status).toBe(200);
      expect(rmCalls.rm.mock.calls[0][0]).toMatch(new RegExp(`${SKILL}\\.md$`));
      expect(await getJobEffectivePrompt(job)).toBe('the job own prompt');
      fsCalls.read.mockImplementation(async () => 'template body');
    });

    it('runs the job own prompt and flags the override unusable when the file has no prompt section', async () => {
      fsCalls.read.mockImplementation(async () => 'free-form text with no headings');
      expect(await getJobEffectivePrompt(job)).toBe('the job own prompt');
      expect(await getJobPromptOverride(job)).toEqual({ skill: SKILL, prompt: null });
      fsCalls.read.mockImplementation(async () => 'template body');
    });

    it('404s when no override is installed', async () => {
      fsCalls.read.mockResolvedValueOnce(null);
      const res = await request(buildApp('127.0.0.1')).delete(`/api/prompts/skills/jobs/${SKILL}`);
      expect(res.status).toBe(404);
      expect(rmCalls.rm).not.toHaveBeenCalled();
    });

    it('rejects an unknown or traversal name and refuses a remote caller', async () => {
      for (const name of ['..%2F..%2Fx', 'not-a-known-skill']) {
        const res = await request(buildApp('127.0.0.1')).delete(`/api/prompts/skills/jobs/${name}`);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/Unknown job skill/);
      }
      const remote = await request(buildApp('192.0.2.10')).delete(`/api/prompts/skills/jobs/${SKILL}`);
      expect(remote.status).toBe(403);
      expect(rmCalls.rm).not.toHaveBeenCalled();
    });
  });
});
