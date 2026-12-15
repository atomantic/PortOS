import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

const py = vi.hoisted(() => ({ ready: vi.fn(), spawn: vi.fn() }));
vi.mock('../lib/setupScript/setupScriptRunner.js', async (original) => ({
  ...await original(),
  spawnSetupScript: py.spawn,
}));
vi.mock('../lib/pythonSetup.js', () => ({
  resolveMuscriptorPython: () => '/home/x/.portos/venv-muscriptor/bin/python3',
  // Ready = binary present AND `muscriptor` importable. The route now gates the
  // short-circuit on this (not bare binary presence) so a partial venv repairs.
  isMuscriptorRuntimeReady: py.ready,
  invalidateMuscriptorPython: vi.fn(),
  MUSCRIPTOR_VENV_DEFAULT: '/home/x/.portos/venv-muscriptor/bin/python3',
  detectPythonSync: () => null,
  // setupScriptRunner presets PYTHON_BIN from the venv-base picker on Windows.
  detectVenvBasePythonSync: () => null,
}));

// Real SSE frames so supertest can read them off the response body.
vi.mock('../lib/sseDownload.js', async () => ({
  ...(await vi.importActual('../lib/sseDownload.js')),
  openSseStream: (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    return {
      send: (event) => res.write(`data: ${JSON.stringify(event)}\n\n`),
      safeEnd: () => { if (!res.writableEnded) res.end(); },
    };
  },
}));

import { errorMiddleware } from '../lib/errorHandler.js';
import midiRuntimeRoutes from './midiRuntime.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/midi-runtime', midiRuntimeRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('midi-runtime routes', () => {
  let app;
  beforeEach(() => {
    app = makeApp();
    py.ready.mockReset().mockResolvedValue(true);
    py.spawn.mockReset().mockImplementation(() => { throw new Error('bash unavailable'); });
  });

  it('GET /install reports runtime status as JSON', async () => {
    const r = await request(app).get('/api/midi-runtime/install');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      runtime: 'muscriptor',
      installed: true,
      pythonPath: '/home/x/.portos/venv-muscriptor/bin/python3',
    });
  });

  it('POST /install streams completion when the venv already exists', async () => {
    const r = await request(app).post('/api/midi-runtime/install');
    expect(r.status).toBe(200);
    expect(r.text).toContain('"type":"complete"');
    expect(r.text).toContain('Already installed');
    expect(r.text).toContain('venv-muscriptor');
  });

  it.each([
    ['readiness rejection', 'install preflight failed: import probe failed'],
    ['spawn exception', 'Installer failed to spawn: bash unavailable'],
  ])('streams a %s and permits a retry', async (failure, message) => {
    if (failure === 'readiness rejection') py.ready.mockRejectedValueOnce(new Error('import probe failed'));
    else py.ready.mockResolvedValueOnce(false);

    const response = await request(app).post('/api/midi-runtime/install');
    expect(response.status).toBe(200);
    expect(response.text).toContain('"type":"error"');
    expect(response.text).toContain(message);

    const retry = await request(app).post('/api/midi-runtime/install');
    expect(retry.text).toContain('"type":"complete"');
  });

});
