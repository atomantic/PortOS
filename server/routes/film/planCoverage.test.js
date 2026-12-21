import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import planCoverageRoutes from './planCoverage.js';

const app = express();
app.use(express.json());
app.use('/api/plan-coverage', planCoverageRoutes);
app.use(errorMiddleware);

const SKILL = resolve(import.meta.dirname, '../../../.agents/skills/portos-plan-coverage/SKILL.md');

// Each `<!-- example: name request|response -->` marker in the skill precedes a json block.
function skillExamples() {
  const examples = {};
  for (const [, name, part, json] of readFileSync(SKILL, 'utf8').matchAll(/<!-- example: ([\w-]+) (request|response) -->\s*```json\n([\s\S]*?)\n```/g)) {
    examples[name] = { ...examples[name], [part]: JSON.parse(json) };
  }
  return examples;
}

describe('/api/plan-coverage', () => {
  it('answers every example in the portos-plan-coverage skill as documented', async () => {
    const examples = skillExamples();
    expect(Object.keys(examples)).toEqual(['film', 'music-video', 'check']);
    for (const [name, { request: body, response }] of Object.entries(examples)) {
      const path = name === 'check' ? '/api/plan-coverage/check' : '/api/plan-coverage/preview';
      const answer = await request(app).post(path).send(body);
      expect(answer.status, name).toBe(200);
      expect(answer.body, name).toMatchObject(response);
    }
  });

  it('refuses a malformed range, an unknown cue kind and an unknown camera move', async () => {
    const base = { editor: 'film', revision: 'r', window: { startSec: 4, endSec: 2 } };
    expect((await request(app).post('/api/plan-coverage/preview').send(base)).status).toBe(400);
    const ok = { ...base, window: { startSec: 0, endSec: 2 } };
    expect((await request(app).post('/api/plan-coverage/preview').send({ ...ok, cues: [{ kind: 'shout', startSec: 1 }] })).status).toBe(400);
    expect((await request(app).post('/api/plan-coverage/preview').send({ ...ok, takes: [{ id: 't', move: 'teleport', syncSec: 0, inSec: 0, outSec: 2 }] })).status).toBe(400);
    expect((await request(app).post('/api/plan-coverage/preview?x=1').send(ok)).status).toBe(400);
  });

  it('round-trips a previewed plan with locks through preview and check', async () => {
    const input = {
      editor: 'music-video', revision: 'r1', window: { startSec: 0, endSec: 6 },
      takes: [{ id: 'a', syncSec: 0, inSec: 0, outSec: 6 }, { id: 'b', framing: 'close', syncSec: 0, inSec: 0, outSec: 6 }],
      cues: [{ kind: 'glance', startSec: 2, source: 'observed' }],
    };
    const { body: first } = await request(app).post('/api/plan-coverage/preview').send(input);
    expect(first.plan.segments.map((seg) => seg.startFrame)).toEqual([0, 48]);
    const locks = [{ ...first.plan.segments[1], locked: true }];
    const { body: again } = await request(app).post('/api/plan-coverage/preview').send({ ...input, cues: [{ kind: 'action', startSec: 4, source: 'observed' }], locks });
    expect(again.plan.segments.map((seg) => [seg.startFrame, seg.endFrame, seg.locked])).toEqual([[0, 48, false], [48, 144, true]]);
    const { body: check } = await request(app).post('/api/plan-coverage/check').send({ input, plan: again.plan });
    expect(check).toMatchObject({ ok: true, totalFrames: 144, expectedFrames: 144 });
  });
});
