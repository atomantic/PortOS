/** Serve the browser sidecar status and CDP coordinates on loopback. */
import { createServer } from 'node:http';
import { systemErrorCode } from './chromeLaunch.js';

export function createBrowserHealthServer({ checkCdp, getStatus, cdpPort, cdpHost, healthPort }) {
  async function healthBody() {
    let connected = false;
    try {
      connected = Boolean(await checkCdp());
    } catch {
      connected = false;
    }
    const { relaunching, attempt, lastError, headless } = getStatus();
    const status = connected ? 'healthy' : (relaunching ? 'relaunching' : 'unhealthy');
    return {
      httpStatus: connected ? 200 : 503,
      body: {
        status,
        attempt: status === 'relaunching' ? attempt : 0,
        lastError: status === 'relaunching' ? lastError : null,
        cdpPort,
        cdpHost,
        cdpEndpoint: `ws://${cdpHost}:${cdpPort}`,
        headless,
      },
    };
  }

  const healthServer = createServer(async (req, res) => {
    try {
      if (req.url === '/health') {
        const { httpStatus, body } = await healthBody();
        res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      } else if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          service: 'portos-browser',
          cdpPort,
          cdpHost,
          healthPort: healthServer.address()?.port ?? healthPort,
          endpoints: {
            health: '/health',
            cdp: `ws://${cdpHost}:${cdpPort}`,
          },
        }));
      } else {
        res.writeHead(404);
        res.end('Not Found');
      }
    } catch (err) {
      console.error(`❌ Browser health request failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'unhealthy', lastError: `Browser health request failed (code=${systemErrorCode(err)})` }));
    }
  });

  async function listenHealth() {
    await new Promise((resolve, reject) => {
      let listening = false;
      healthServer.on('error', (err) => {
        if (!listening) {
          listening = true;
          reject(err);
          return;
        }
        console.error(`❌ Browser health server error: ${err.message}`);
      });
      healthServer.once('listening', () => {
        listening = true;
        resolve();
      });
      healthServer.listen(healthPort, '127.0.0.1');
    });
    const address = healthServer.address();
    console.log(`📡 Health check server listening on port ${address?.port ?? healthPort}`);
  }

  async function closeHealth() {
    healthServer.closeAllConnections?.();
    await new Promise((resolveClose) => {
      if (!healthServer.listening) return resolveClose();
      healthServer.close(() => resolveClose());
    });
  }

  return { healthServer, listenHealth, closeHealth };
}
