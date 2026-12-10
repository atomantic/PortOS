import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { appLifecycleSchema } from '../../lib/appValidation.js';
import { readAppLifecycleStatus, runAppLifecycleCommand } from './lifecycleCommands.js';

describe('configured app lifecycle', () => {
  it('detects a local listener without sending it an HTTP request', async () => {
    const received = vi.fn();
    const server = createServer(socket => { socket.on('data', received); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const app = { lifecycle: { statusPort: server.address().port } };
    try {
      expect(await readAppLifecycleStatus(app)).toBe('online');
    } finally {
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
    expect(received).not.toHaveBeenCalled();
    expect(await readAppLifecycleStatus(app)).toBe('stopped');
  });

  it('detects an IPv6-only localhost listener even though IPv4 refuses the connection', async (context) => {
    const received = vi.fn();
    const server = createServer(socket => { socket.on('data', received); });
    server.listen({ host: '::1', port: 0, ipv6Only: true });
    try {
      await once(server, 'listening');
    } catch (error) {
      if (['EAFNOSUPPORT', 'EPROTONOSUPPORT', 'EADDRNOTAVAIL', 'ENETUNREACH'].includes(error.code)) {
        return context.skip('This host cannot bind IPv6 loopback.');
      }
      throw error;
    }
    const app = { lifecycle: { statusPort: server.address().port } };
    try {
      expect(await readAppLifecycleStatus(app)).toBe('online');
    } finally {
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
    expect(received).not.toHaveBeenCalled();
    expect(await readAppLifecycleStatus(app)).toBe('stopped');
  });

  it('runs a real independent app script in its own cwd without the manager environment', async () => {
    const repoPath = await mkdtemp(join(tmpdir(), 'app-lifecycle-'));
    vi.stubEnv('PORTOS_API_TOKEN', 'not-for-the-app');
    vi.stubEnv('PORT', '5555');
    vi.stubEnv('PM2_HOME', join(repoPath, 'not-for-the-app'));
    vi.stubEnv('NODE_ENV', 'production');
    try {
      await writeFile(join(repoPath, 'record.cjs'), `
        require('node:fs').writeFileSync('status.json', JSON.stringify({
          cwdOK: require('node:fs').existsSync('record.cjs'),
          leaked: ['PORTOS_API_TOKEN', 'PORT', 'PM2_HOME', 'NODE_ENV'].some(key => key in process.env)
        }));
      `);
      await runAppLifecycleCommand({ repoPath, lifecycle: { start: 'node record.cjs' } }, 'start');
      expect(JSON.parse(await readFile(join(repoPath, 'status.json'), 'utf8'))).toEqual({ cwdOK: true, leaked: false });
    } finally {
      vi.unstubAllEnvs();
      await rm(repoPath, { recursive: true, force: true });
    }
  });

  it('rejects shell commands and non-web launch URLs while accepting existing supervisors', () => {
    const base = { start: 'docker compose up -d', stop: 'docker compose stop', restart: 'systemctl --user restart example.service', statusPort: 9000 };
    expect(appLifecycleSchema.safeParse(base).success).toBe(true);
    expect(appLifecycleSchema.safeParse({ ...base, start: 'launchctl kickstart gui/501/com.example.server' }).success).toBe(true);
    expect(appLifecycleSchema.safeParse({ ...base, start: 'docker compose up -d && echo hi' }).success).toBe(false);
    expect(appLifecycleSchema.safeParse({ ...base, stop: 'systemctl stop example.service' }).success).toBe(false);
    expect(appLifecycleSchema.safeParse({ ...base, launchUrl: 'file:///tmp/index.html' }).success).toBe(false);
  });

});
