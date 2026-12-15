import { Router } from '../lib/http/index.js';
import { resolveRegisteredProcess } from '../services/appProcessStatus.js';
import * as pm2Service from '../services/pm2.js';
import { spawnPm2 } from '../services/pm2.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { onClientDisconnect, openSseStream } from '../lib/sseDownload.js';
import { killWithEscalation } from '../lib/killWithEscalation.js';
import { createLineReader } from '../lib/streamLines.js';
import { validateRequest } from '../lib/validateRequest.js';
import { logsQuerySchema, pm2ProcessNameSchema } from '../lib/sharedSchemas.js';

const router = Router();

// GET /api/logs/:processName - Get logs for a process (static or streaming)
router.get('/:processName', asyncHandler(async (req, res) => {
  const { processName } = req.params;
  const { lines, follow } = validateRequest(logsQuerySchema, req.query);
  const followBool = follow === 'true';

  // Reject CLI options as well as unsupported process-name characters.
  const parsedName = pm2ProcessNameSchema.safeParse(processName);
  if (!parsedName.success) {
    throw new ServerError('Invalid process name', { status: 400, code: 'INVALID_PROCESS_NAME' });
  }

  const safeProcessName = parsedName.data;
  const resolved = await resolveRegisteredProcess(safeProcessName);
  if (!resolved) {
    throw new ServerError('Unknown process', { status: 400, code: 'UNKNOWN_PROCESS' });
  }
  const { pm2Home } = resolved;

  if (!followBool) {
    // Static log fetch
    const logs = await pm2Service.getLogs(safeProcessName, lines, pm2Home);
    return res.json({ processName: safeProcessName, lines, logs });
  }

  if (res.writableEnded || res.destroyed) return;
  const { send, safeEnd } = openSseStream(res);
  send({ processName: safeProcessName, timestamp: Date.now() }, 'connected');
  if (res.destroyed) return;

  // Spawn pm2 logs with --raw flag for clean output
  // Security: safeProcessName is validated above against pm2ProcessNameSchema and registered apps/daemons
  const logProcess = spawnPm2(
    ['logs', safeProcessName, '--raw', '--lines', String(lines)],
    { env: pm2Service.buildEnv(pm2Home) }
  );

  const sendLine = (line, type = 'log') => {
    if (line.trim()) {
      send({
        line,
        timestamp: Date.now(),
        type
      }, type);
    }
  };

  const stdoutReader = createLineReader(line => sendLine(line, 'stdout'));
  const stderrReader = createLineReader(line => sendLine(line, 'stderr'));
  logProcess.stdout.on('data', stdoutReader.push);
  logProcess.stderr.on('data', stderrReader.push);

  logProcess.on('error', (err) => {
    send({ error: err.message }, 'error');
    safeEnd();
  });

  let escalationTimer;
  logProcess.once('close', (code) => {
    clearTimeout(escalationTimer);
    stdoutReader.flush();
    stderrReader.flush();
    send({ code }, 'close');
    safeEnd();
  });

  onClientDisconnect(req, res, () => {
    if (logProcess.exitCode !== null || logProcess.signalCode !== null) return;
    try {
      escalationTimer = killWithEscalation(logProcess, { label: 'PM2 log stream', stillRunning: () => true });
    } catch (error) {
      console.error(`❌ PM2 log stream SIGTERM failed: ${error.message}`);
    }
  });
}));

export default router;
