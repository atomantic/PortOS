import express from '../../lib/http/index.js';
import { describe, expect, it, vi } from 'vitest';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { hostControlRouteGate } from '../../services/authGate.js';
import { request } from '../../lib/testHelper.js';
import routes from './voiceDesigns.js';

const { runPrompt } = vi.hoisted(() => ({ runPrompt: vi.fn() }));
vi.mock('../../services/promptRunner.js', () => ({
  resolveProviderAndModel: vi.fn(async ({ providerId, model }) => ({ provider: { id: providerId }, selectedModel: model })),
  assertProvider: vi.fn(),
  runPromptThroughProvider: runPrompt,
}));

const base = '/api/catalog/voice-designs';
const app = express();
app.use((req, _res, next) => {
  // Simulate principals established by the upstream auth gate.
  const method = req.get('X-Test-Principal');
  if (method) req.portosAuthContext = { enabled: true, authenticated: true, method, sessionLabel: 'agent' };
  next();
});
app.use(hostControlRouteGate, express.json());
app.use(base, routes);
app.use(errorMiddleware);
const draft = payload => request(app).post(`${base}/draft`).set('X-Test-Principal', 'session').send(payload);
const id = '00000000-0000-4000-8000-000000000001';

describe('local voice design library', () => {
  it('refuses unauthenticated and peer reads before looking up records', async () => {
    expect((await request(app).get(base)).body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect((await request(app).head(`${base}/${id}`).set('X-Test-Principal', 'peer')).status).toBe(403);
    expect((await request(app).post(`${base}/draft`).set('X-Test-Principal', 'peer').send({})).status).toBe(403);
    expect(runPrompt).not.toHaveBeenCalled();
  });

  it('sends a bounded draft to the selected provider and returns the exact prompt', async () => {
    expect((await draft({ brief: 'Blend two influences' })).status).toBe(400);
    expect(runPrompt).not.toHaveBeenCalled();
    const description = '  Low grainy alto, slightly breathy consonants.  ';
    runPrompt.mockResolvedValueOnce({
      text: JSON.stringify({ reply: 'Here is a direction.', draft: { description } }),
      runId: 'fixture-run',
    });
    const brief = '  Blend two influences.  ';
    const feedback = 'Add some grain.';
    const result = await draft({ brief, description: 'Soft alto', feedback, providerId: 'fixture-model', model: 'text-1' });
    expect(result.status).toBe(200);
    expect(result.body.draft).toEqual({ description });
    expect(runPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: { id: 'fixture-model' }, model: 'text-1', prompt: result.body.sentPrompt, allowFallback: false,
    }));
    expect(result.body.promptAdditions).toContainEqual(expect.objectContaining({
      text: JSON.stringify([{ role: 'user', content: brief }, { role: 'user', content: feedback }]),
    }));

    runPrompt.mockResolvedValueOnce({
      text: JSON.stringify({ reply: 'Here is a direction.', draft: { description: ' ' } }),
    });
    expect((await draft({ brief: 'A voice', providerId: 'fixture-model' })).status).toBe(502);
  });
});
