import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { errorEvents, errorMiddleware } from '../../lib/errorHandler.js';
import { closeLoopbackServer, request, startLoopbackServer, waitForAbort } from '../../lib/testHelper.js';
import { recordingOperatorIo } from '../../test/recordingOperatorIo.js';
import { deleteAssessment, getAssessmentReport, runAssessment } from '../../services/localModelAssessments.js';
import { startSweep } from '../../services/localModelAssessmentSweep.js';
import { getCapabilityTestReport, getCapabilityTestResult, runCapabilityTest } from '../../services/modelCapabilityTests.js';
import { deleteResult as deleteCapabilityTestResult } from '../../services/modelCapabilityTestStore.js';
import { expectHostDetailsHidden } from '../../test/helpers/hostControlTestHarness.js';
import evaluationRoutes from './evaluationRoutes.js';

// asyncHandler emits to errorEvents on every route failure when `io` is set;
// swallow it here so expected 4xx/5xx tests don't trip unhandled 'error'.
errorEvents.on('error', () => {});

vi.mock('../../services/localModelAssessments.js', () => ({
  getAssessmentReport: vi.fn(),
  runAssessment: vi.fn(),
  deleteAssessment: vi.fn(),
}));

vi.mock('../../services/localModelAssessmentSweep.js', () => ({
  startSweep: vi.fn(),
  getSweepStatus: vi.fn(),
  cancelSweep: vi.fn(),
}));

vi.mock('../../services/localModelAgentBenchmark.js', () => ({
  getOpenCodeAgentBenchmarkStatus: vi.fn(),
  cancelOpenCodeAgentBenchmark: vi.fn(),
  runOpenCodeAgentBenchmark: vi.fn(),
}));

vi.mock('../../services/modelCapabilityTests.js', () => ({
  getCapabilityTestReport: vi.fn(),
  getCapabilityTestResult: vi.fn(),
  runCapabilityTest: vi.fn(),
}));

vi.mock('../../services/modelCapabilityTestStore.js', () => ({
  deleteResult: vi.fn(),
}));

function makeApp(emit = vi.fn()) {
  const app = express();
  app.use(express.json());
  app.set('io', recordingOperatorIo(emit));
  app.use('/api/local-llm', evaluationRoutes);
  app.use(errorMiddleware);
  return { app, emit };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/local-llm/assessments', () => {
  it('reads the persisted report with the balanced intent by default and never measures', async () => {
    const report = { recommendation: null, results: [], unassessed: [] };
    getAssessmentReport.mockResolvedValueOnce(report);

    const { app } = makeApp();
    const res = await request(app).get('/api/local-llm/assessments');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(report);
    expect(getAssessmentReport).toHaveBeenCalledExactlyOnceWith({ intent: 'balanced' });
    expect(runAssessment).not.toHaveBeenCalled();
    expect(startSweep).not.toHaveBeenCalled();
  });

  it.each(['balanced', 'smartest', 'fastest', 'lightweight'])('passes the %s intent through to the report', async (intent) => {
    getAssessmentReport.mockResolvedValueOnce({ results: [] });

    const { app } = makeApp();
    const res = await request(app).get(`/api/local-llm/assessments?intent=${intent}`);

    expect(res.status).toBe(200);
    expect(getAssessmentReport).toHaveBeenCalledExactlyOnceWith({ intent });
    expect(runAssessment).not.toHaveBeenCalled();
    expect(startSweep).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown intent', '?intent=cheapest'],
    ['a repeated intent', '?intent=fastest&intent=smartest'],
  ])('rejects %s with 400 before reading the report', async (_label, query) => {
    const { app } = makeApp();
    const res = await request(app).get(`/api/local-llm/assessments${query}`);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(getAssessmentReport).not.toHaveBeenCalled();
    expect(runAssessment).not.toHaveBeenCalled();
    expect(startSweep).not.toHaveBeenCalled();
  });
});

describe('POST /api/local-llm/assessments/delete', () => {
  it.each([
    ['unknown backend', { backend: 'nope', modelId: 'example-model:7b' }],
    ['missing modelId', { backend: 'ollama' }],
    ['leading-dash modelId', { backend: 'ollama', modelId: '--all' }],
    ['oversized tuningKey', { backend: 'ollama', modelId: 'example-model:7b', tuningKey: 'k'.repeat(501) }],
  ])('rejects %s with 400 before deleting', async (_label, payload) => {
    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/assessments/delete').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(deleteAssessment).not.toHaveBeenCalled();
  });

  it('returns 404 when no matching assessment was deleted', async () => {
    deleteAssessment.mockResolvedValueOnce({ deleted: false });

    const { app } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/assessments/delete')
      .send({ backend: 'ollama', modelId: 'example-model:7b', tuningKey: 'ctx=8192' });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: 'No assessment recorded for that model',
      code: 'NOT_FOUND',
      context: { backend: 'ollama', modelId: 'example-model:7b', tuningKey: 'ctx=8192' },
    });
    expect(deleteAssessment).toHaveBeenCalledExactlyOnceWith('ollama', 'example-model:7b', 'ctx=8192');
  });

  it('deletes the assessment with default empty tuningKey and returns 200', async () => {
    deleteAssessment.mockResolvedValueOnce({ deleted: true });

    const { app } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/assessments/delete')
      .send({ backend: 'lmstudio', modelId: 'example-org/model@Q4_K_M' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      backend: 'lmstudio',
      modelId: 'example-org/model@Q4_K_M',
      tuningKey: '',
    });
    expect(deleteAssessment).toHaveBeenCalledExactlyOnceWith('lmstudio', 'example-org/model@Q4_K_M', '');
  });

  it('forwards an explicit tuningKey and returns 200 on deletion', async () => {
    deleteAssessment.mockResolvedValueOnce({ deleted: true });

    const { app } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/assessments/delete')
      .send({ backend: 'llama', modelId: 'example.gguf', tuningKey: 'fa=1,kv=q8_0' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      backend: 'llama',
      modelId: 'example.gguf',
      tuningKey: 'fa=1,kv=q8_0',
    });
    expect(deleteAssessment).toHaveBeenCalledExactlyOnceWith('llama', 'example.gguf', 'fa=1,kv=q8_0');
  });
});

describe('GET /api/local-llm/capability-tests', () => {
  it('returns the persisted capability test report without running any model', async () => {
    const report = { tests: [{ id: 'sandbox-repair' }], models: [] };
    getCapabilityTestReport.mockResolvedValueOnce(report);

    const { app } = makeApp();
    const res = await request(app).get('/api/local-llm/capability-tests');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(report);
    expect(getCapabilityTestReport).toHaveBeenCalledTimes(1);
    expect(runCapabilityTest).not.toHaveBeenCalled();
  });
});

describe('POST /api/local-llm/capability-tests/run', () => {
  it.each([
    ['unknown backend', { backend: 'nope', modelId: 'example-model:7b', testId: 'sandbox-repair' }],
    ['missing modelId', { backend: 'ollama', testId: 'sandbox-repair' }],
    ['leading-dash modelId', { backend: 'ollama', modelId: '-flag', testId: 'sandbox-repair' }],
    ['unknown testId', { backend: 'ollama', modelId: 'example-model:7b', testId: 'unknown-test' }],
    ['missing testId', { backend: 'ollama', modelId: 'example-model:7b' }],
  ])('rejects %s with 400 before running a test or emitting progress', async (_label, payload) => {
    const { app, emit } = makeApp();
    const res = await request(app).post('/api/local-llm/capability-tests/run').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(runCapabilityTest).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('localLlm:progress', expect.anything());
  });

  it('streams operator progress frames, forwards a live AbortSignal, and returns 200', async () => {
    const outcome = { backend: 'ollama', modelId: 'example-model:7b', testId: 'sandbox-repair', passed: true };
    const progressFrame = {
      scope: 'capability-test',
      backend: 'ollama',
      modelId: 'example-model:7b',
      testId: 'sandbox-repair',
      event: 'output',
      message: 'Running test fixture',
    };
    runCapabilityTest.mockImplementationOnce(async ({ onProgress, signal }) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      onProgress(progressFrame);
      return outcome;
    });

    const { app, emit } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/capability-tests/run')
      .send({ backend: 'ollama', modelId: 'example-model:7b', testId: 'sandbox-repair' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(outcome);
    expect(runCapabilityTest).toHaveBeenCalledExactlyOnceWith({
      backend: 'ollama',
      modelId: 'example-model:7b',
      testId: 'sandbox-repair',
      onProgress: expect.any(Function),
      signal: expect.any(AbortSignal),
    });
    expect(emit).toHaveBeenCalledExactlyOnceWith('localLlm:progress', progressFrame);
  });

  it('aborts the forwarded AbortSignal when the client disconnects mid-run', async () => {
    const { app } = makeApp();
    const server = await startLoopbackServer(app);
    const controller = new AbortController();
    const entered = Promise.withResolvers();
    let forwardedSignal;

    runCapabilityTest.mockImplementationOnce(async ({ signal }) => {
      forwardedSignal = signal;
      entered.resolve();
      await waitForAbort(signal);
      return { aborted: true };
    });

    try {
      const { port } = server.address();
      const pending = fetch(`http://127.0.0.1:${port}/api/local-llm/capability-tests/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ backend: 'ollama', modelId: 'example-model:7b', testId: 'image-analysis' }),
        signal: controller.signal,
      }).catch(() => {});

      await entered.promise;
      expect(forwardedSignal).toBeInstanceOf(AbortSignal);
      expect(forwardedSignal.aborted).toBe(false);

      controller.abort();
      await waitForAbort(forwardedSignal);
      expect(forwardedSignal.aborted).toBe(true);
      await pending;
    } finally {
      await closeLoopbackServer(server);
    }
  });
});

describe('GET /api/local-llm/capability-tests/result', () => {
  it.each([
    ['unknown backend', 'backend=nope&modelId=example-model%3A7b&testId=sandbox-repair'],
    ['missing modelId', 'backend=ollama&testId=sandbox-repair'],
    ['unknown testId', 'backend=ollama&modelId=example-model%3A7b&testId=not-a-test'],
    ['repeated testId key', 'backend=ollama&modelId=example-model%3A7b&testId=sandbox-repair&testId=image-analysis'],
  ])('rejects %s with 400 before reading the store', async (_label, query) => {
    const { app } = makeApp();
    const res = await request(app).get(`/api/local-llm/capability-tests/result?${query}`);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(getCapabilityTestResult).not.toHaveBeenCalled();
  });

  it('returns 404 when no capability test result is stored', async () => {
    getCapabilityTestResult.mockResolvedValueOnce(null);

    const { app } = makeApp();
    const res = await request(app)
      .get('/api/local-llm/capability-tests/result?backend=ollama&modelId=example-model%3A7b&testId=story-outline');

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: 'No capability test result recorded for that model',
      code: 'NOT_FOUND',
      context: { backend: 'ollama', modelId: 'example-model:7b', testId: 'story-outline' },
    });
    expect(getCapabilityTestResult).toHaveBeenCalledExactlyOnceWith('ollama', 'example-model:7b', 'story-outline');
  });

  it('returns 200 with the full stored result for a slash-and-colon model id', async () => {
    const modelId = 'hf.co/example-org/model:Q4_K_M';
    const stored = { backend: 'ollama', modelId, testId: 'sandbox-repair', passed: true, output: 'Patched cleanly', transcript: ['step 1'] };
    getCapabilityTestResult.mockResolvedValueOnce(stored);

    const { app } = makeApp();
    const query = new URLSearchParams({ backend: 'ollama', modelId, testId: 'sandbox-repair' });
    const res = await request(app).get(`/api/local-llm/capability-tests/result?${query}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(stored);
    expect(getCapabilityTestResult).toHaveBeenCalledExactlyOnceWith('ollama', modelId, 'sandbox-repair');
  });
});

describe('the sandbox folder of a repair run', () => {
  const sandboxPath = '/example/HOST-sandboxes/run-1';
  const stored = {
    backend: 'ollama', modelId: 'example-model:7b', testId: 'sandbox-repair', verdict: 'passed',
    detail: { verifyExitCode: 0, verifyCommand: 'python3 test.py', sandboxPath },
  };

  it('is for an operator only in the report', async () => {
    getCapabilityTestReport.mockResolvedValue({ models: [{ modelId: stored.modelId, tests: [{ testId: stored.testId, result: stored }, { testId: 'story-outline', result: null }] }] });
    const { device } = await expectHostDetailsHidden(['/api/local-llm', evaluationRoutes], '/capability-tests', /HOST-/);
    expect(device.models[0].tests).toMatchObject([{ result: { verdict: 'passed', detail: { verifyExitCode: 0 } } }, { result: null }]);
  });

  it('is for an operator only in one result, also where the transcript quotes it', async () => {
    getCapabilityTestResult.mockResolvedValue({ ...stored, output: `ok ${sandboxPath}/test.py`, transcript: `read ${sandboxPath}/main.py\n` });
    const query = new URLSearchParams({ backend: stored.backend, modelId: stored.modelId, testId: stored.testId });
    const { device } = await expectHostDetailsHidden(['/api/local-llm', evaluationRoutes], `/capability-tests/result?${query}`, /HOST-/);
    expect(device).toMatchObject({ output: 'ok sandbox/test.py', transcript: 'read sandbox/main.py\n', detail: { verifyExitCode: 0 } });
  });
});

describe('POST /api/local-llm/capability-tests/delete', () => {
  it.each([
    ['unknown backend', { backend: 'nope', modelId: 'example-model:7b', testId: 'sandbox-repair' }],
    ['missing modelId', { backend: 'ollama', testId: 'sandbox-repair' }],
    ['leading-dash modelId', { backend: 'ollama', modelId: '--all', testId: 'sandbox-repair' }],
    ['unknown testId', { backend: 'ollama', modelId: 'example-model:7b', testId: 'unknown-test' }],
  ])('rejects %s with 400 before deleting', async (_label, payload) => {
    const { app } = makeApp();
    const res = await request(app).post('/api/local-llm/capability-tests/delete').send(payload);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(deleteCapabilityTestResult).not.toHaveBeenCalled();
  });

  it('returns 404 when no matching capability test result was deleted', async () => {
    deleteCapabilityTestResult.mockResolvedValueOnce({ deleted: false });

    const { app } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/capability-tests/delete')
      .send({ backend: 'ollama', modelId: 'example-model:7b', testId: 'fiction-scene' });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: 'No capability test result recorded for that model',
      code: 'NOT_FOUND',
      context: { backend: 'ollama', modelId: 'example-model:7b', testId: 'fiction-scene' },
    });
    expect(deleteCapabilityTestResult).toHaveBeenCalledExactlyOnceWith('ollama', 'example-model:7b', 'fiction-scene');
  });

  it('deletes the stored capability test result and returns 200', async () => {
    deleteCapabilityTestResult.mockResolvedValueOnce({ deleted: true });

    const { app } = makeApp();
    const res = await request(app)
      .post('/api/local-llm/capability-tests/delete')
      .send({ backend: 'mtplx', modelId: 'example-org/model', testId: 'image-analysis' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      backend: 'mtplx',
      modelId: 'example-org/model',
      testId: 'image-analysis',
    });
    expect(deleteCapabilityTestResult).toHaveBeenCalledExactlyOnceWith('mtplx', 'example-org/model', 'image-analysis');
  });
});
