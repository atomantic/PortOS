import { once } from 'node:events';
import { spawn } from '../server/lib/childProcess.js';
import { waitForChild } from './childProcess.js';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createTailscaleServers, watchCertReload } from '../lib/tailscale-https.js';
import { certPaths } from '../lib/certPaths.js';
import { createSidecarAuthGate } from '../lib/sidecarAuthGate.js';
import { isPm2ProcessName } from '../lib/pm2ProcessName.js';
import { PORTS } from '../server/lib/ports.js';
import express from '../server/lib/http/index.js';
import { PM2_BIN, execPm2, listProcessesStrict, DATA_DIR, INDEX_FILE, loadApps } from './shared.js';

// Staged-fix metadata the dashboard may see; repoPath is deliberately absent.
const PUBLIC_FIX_FIELDS = ['sessionId', 'processName', 'appName', 'startTime', 'endTime', 'duration', 'staged', 'promoted', 'disposition', 'changedFiles', 'diffBytes'];

// UI markup lives in a sibling template file so this module stays mostly logic.
// The served document is fully static, so load it once at startup.
const UI_TEMPLATE_FILE = join(import.meta.dirname, 'ui.template.html');

// An updater already running before the pull still carries the old PM2 list.
async function retireLegacyDashboard() {
  const processes = await listProcessesStrict();
  for (const proc of processes ?? []) {
    if (proc.name !== 'portos-autofixer-ui' || !Number.isSafeInteger(proc.pm_id)) continue;
    const script = proc.pm2_env?.pm_exec_path;
    if (typeof script !== 'string' || await realpath(script).catch(() => null) !== await realpath(import.meta.filename)) continue;
    await execPm2(['delete', String(proc.pm_id)]);
    // An older updater can save the PM2 list before this child finishes booting.
    await execPm2(['save']);
  }
}

async function loadHistory(stagedFixes) {
  let history;
  try {
    const data = await readFile(INDEX_FILE, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '[]';
      throw error;
    });
    history = JSON.parse(data);
    if (!Array.isArray(history) || history.some(entry => typeof entry?.sessionId !== 'string')) {
      throw new Error('Invalid history index');
    }
  } catch {
    throw Object.assign(new Error('Autofixer history unavailable'), { code: 'HISTORY_UNAVAILABLE' });
  }
  return stagedFixes.decorateHistory(history);
}

async function sendRecentLogs(processName, { signal, closed, send }) {
  const initialChild = spawn(process.execPath, [PM2_BIN, 'logs', processName, '--lines', '50', '--nostream', '--raw'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const initial = await waitForChild(initialChild, { signal });
  if (closed()) return false;
  if (initial.error || initial.timedOut || initial.code !== 0) {
    send(`[ERROR] Failed to read pm2 logs: ${initial.error?.message || (initial.timedOut ? 'command timed out' : initial.stderr || `exit ${initial.code}`)}`, 'err');
    return false;
  }
  send(initial.stdout);
  return true;
}

async function followLogs(processName, { signal, send }) {
  const streamChild = spawn(process.execPath, [PM2_BIN, 'logs', processName, '--lines', '0', '--raw'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onStdout = data => send(data);
  const onStderr = data => send(data, 'err');
  streamChild.stdout.on('data', onStdout);
  streamChild.stderr.on('data', onStderr);
  try {
    const result = await waitForChild(streamChild, { signal, timeoutMs: null, capture: false });
    if (result.error) send(`[ERROR] Failed to spawn pm2: ${result.error.message}`, 'err');
  } finally {
    streamChild.stdout.removeListener('data', onStdout);
    streamChild.stderr.removeListener('data', onStderr);
  }
}

export async function startAutofixerUi(stagedFixes, port = process.env.PORT || PORTS.AUTOFIXER_UI) {
  await retireLegacyDashboard();
  const app = express();
  const logStreams = new Map();
  let logDrain;
  const html = await readFile(UI_TEMPLATE_FILE, 'utf8');

  // Reads honour the optional instance password. Process mutations additionally
  // require an operator session, or a genuine local connection without a password.
  // Reachability on the private network does not grant host-control authority.
  // `/` serves the static shell, which renders its own login overlay driven by
  // GET /api/auth/status — it carries no data, so it stays publicly reachable.
  const auth = createSidecarAuthGate({
    dataDir: DATA_DIR,
    cookieName: 'portos_autofixer_auth',
    publicPaths: ['/'],
  });

  // The gate is mounted BEFORE the auth routes so its cross-origin (CSRF) check
  // covers them too — `publicPaths` is what lets them through, not route order.
  app.use(express.json({ limit: '16kb' }));
  app.use(auth.gate);
  app.get('/api/auth/status', auth.handleStatus);
  app.post('/api/auth/login', auth.handleLogin);
  app.post('/api/auth/logout', auth.handleLogout);

  // API: Get registered apps and their processes
  app.get('/api/apps', async (req, res) => {
    // The dashboard only needs names and processes; repoPath/envFile/commands stay server-side.
    const apps = await loadApps();
    res.json(apps.map(({ id, name, pm2ProcessNames }) => ({ id, name, pm2ProcessNames: pm2ProcessNames || [] })));
  });

  // API: Get autofixer history
  app.get('/api/history', async (req, res) => {
    const history = await loadHistory(stagedFixes);
    res.json(history);
  });

  // Staged patches are data on reads; applying/discarding requires host authority.
  app.get('/api/fixes/:session', async (req, res) => {
    const result = await stagedFixes.read(req.params.session);
    if (result.error) return res.status(result.status || 200).json(result);
    // repoPath stays on disk for stagedFixes#perform; never send host paths to the browser.
    const record = Object.fromEntries(PUBLIC_FIX_FIELDS.filter(key => key in result.record).map(key => [key, result.record[key]]));
    res.json({ record, patch: result.patch });
  });
  for (const action of ['apply', 'discard']) {
    app.post(`/api/fixes/:session/${action}`, auth.requireHostControl, async (req, res) => {
      const result = await stagedFixes.mutate(req.params.session, action);
      res.status(result.status || 200).json(result);
    });
  }

  // API: Get PM2 status
  //
  // `listProcessesStrict()` returns `null` when the read itself FAILED (vs `[]`
  // for a successful read with no processes) — the absent-vs-empty contract
  // from issue #968, shared with `server/services/pm2.js` (#8164). A failed
  // read answers 503 rather than an empty array, so the dashboard doesn't
  // render "no processes" when PM2 was simply unreachable; the client handles
  // this status without breaking on `.forEach`.
  app.get('/api/status', auth.requireHostControl, async (req, res) => {
    const processes = await listProcessesStrict();

    if (processes === null) {
      return res.status(503).json({ error: 'PM2 process read failed', code: 'PM2_UNAVAILABLE' });
    }

    res.json(processes.map(p => ({
      name: p.name,
      status: p.pm2_env?.status,
      pid: p.pid,
      restarts: p.pm2_env?.restart_time,
      uptime: p.pm2_env?.pm_uptime,
      memory: p.monit?.memory,
      cpu: p.monit?.cpu
    })));
  });

  // Validate process name against registered apps to prevent command injection
  async function isRegisteredProcess(processName) {
    const apps = await loadApps();
    return apps.some(app => (app.pm2ProcessNames || []).includes(processName));
  }

  for (const action of ['restart', 'stop']) {
    app.post(`/api/${action}/:process`, auth.requireHostControl, async (req, res) => {
      const processName = req.params.process;
      if (!(await isRegisteredProcess(processName))) {
        return res.status(400).json({ success: false, error: 'Unknown process' });
      }
      const controlsSelf = processName === 'portos-autofixer';
      // PM2 waits for this process to exit. Send the acknowledgement before
      // dispatching a command that will close this connection.
      if (controlsSelf) res.status(202).json({ success: true });
      console.log(`🔄 [Autofixer UI] Requested ${action} for ${processName}`);
      // execPm2 resolves only on exit code 0; stderr alone is a warning, not failure.
      const failure = await execPm2([action, processName]).then(
        () => null,
        error => error?.message || `Failed to ${action} ${processName}`,
      );
      if (failure !== null) {
        console.error(`❌ [Autofixer UI] Could not ${action} ${processName}: ${failure}`);
        if (!controlsSelf) res.status(500).json({ success: false, error: failure });
        return;
      }
      console.log(`✅ [Autofixer UI] PM2 completed ${action} for ${processName}`);
      if (!controlsSelf) res.json({ success: true });
    });
  }

  // Serve main UI — the process list is populated client-side via /api/apps,
  // so this route just returns the static document loaded at startup.
  app.get('/', (req, res) => {
    res.send(html);
  });

  // Server-Sent Events endpoint for streaming logs
  app.get('/logs', auth.requireHostControl, async (req, res) => {
    const processName = req.query.process || 'portos-autofixer';
    if (!isPm2ProcessName(processName)) {
      return res.status(400).json({ error: 'Invalid process name', code: 'INVALID_PROCESS_NAME' });
    }
    if (processName !== 'portos-autofixer' && !(await isRegisteredProcess(processName))) {
      return res.status(400).json({ error: 'Unknown process', code: 'UNKNOWN_PROCESS' });
    }
    if (req.aborted || res.destroyed || res.writableEnded) return;
    if (logDrain) return res.status(503).json({ error: 'Autofixer is shutting down', code: 'SHUTTING_DOWN' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.write(`: connected\n\n`);

    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers();
    logStreams.set(controller, promise);
    const closed = () => controller.signal.aborted || req.aborted || res.destroyed || res.writableEnded;
    const cleanup = () => controller.abort();
    req.on('aborted', cleanup);
    res.on('close', cleanup);
    const send = (data, stream = 'out') => {
      if (closed()) return;
      try {
        for (const message of data.toString().split('\n').filter(line => line.trim())) {
          res.write(`data: ${JSON.stringify({ type: 'log', message, stream, timestamp: new Date().toISOString() })}\n\n`);
        }
      } catch (error) {
        console.error(`❌ [Autofixer UI] Log stream write failed: ${error.message}`);
        cleanup();
      }
    };
    try {
      if (closed()) return;
      const stream = { signal: controller.signal, closed, send };
      if (await sendRecentLogs(processName, stream) && !closed()) await followLogs(processName, stream);
    } catch (error) {
      send(`[ERROR] Failed to spawn pm2: ${error.message}`, 'err');
    } finally {
      req.removeListener('aborted', cleanup);
      res.removeListener('close', cleanup);
      logStreams.delete(controller);
      resolve();
      if (!closed()) res.end();
    }
  });

  app.use((error, req, res, next) => {
    const messages = {
      APPS_UNAVAILABLE: 'App registry unavailable',
      HISTORY_UNAVAILABLE: 'Autofixer history unavailable',
    };
    if (!Object.hasOwn(messages, error.code)) return next(error);
    const message = messages[error.code];
    console.error(`❌ [Autofixer UI] ${message}`);
    res.status(503).json({ error: message, code: error.code });
  });

  // Serve HTTPS with the same Tailscale cert the main PortOS server uses when one
  // is present, so the sidebar's `${window.location.protocol}//<host>:5560` link
  // (which inherits https:// on a cert-enabled install) hits a matching listener.
  // Falls back to plain HTTP when no cert is on disk.
  const { dir: CERT_DIR } = certPaths(DATA_DIR);
  const { server, httpsEnabled } = createTailscaleServers(app, { certDir: CERT_DIR, httpMirror: false });
  const scheme = httpsEnabled ? 'https' : 'http';
  const gated = await auth.isEnabled().catch(() => true);
  const listening = once(server, 'listening');
  // PM2 can resurrect the old monitor with its saved, unused port.
  server.listen(String(port) === '5559' ? PORTS.AUTOFIXER_UI : port, '0.0.0.0');
  await listening;
  console.log(`🚀 [Autofixer UI] Running on ${scheme}://localhost:${server.address().port}`);
  console.log(`🔐 [Autofixer UI] Password gate ${gated ? 'ENABLED (PortOS password required)' : 'off (no PortOS password set)'}`);
  const stopWatching = httpsEnabled ? watchCertReload(server, CERT_DIR) : null;
  return () => {
    if (logDrain) return logDrain;
    logDrain = Promise.all(logStreams.values());
    for (const controller of logStreams.keys()) controller.abort();
    stopWatching?.();
    server.close();
    server.closeAllConnections();
    return logDrain;
  };
}
