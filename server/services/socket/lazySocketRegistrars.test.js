import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { lazySocketRegistrars } from './lazySocketRegistrars.js';

// Each lazy manifest must equal what the real registrar binds, or an event would be
// silently dropped for sockets that have not loaded the module yet.
const REAL = {
  voice: () => import('../../sockets/voice.js').then((m) => m.registerVoiceHandlers),
  apps: () => import('../../sockets/apps.js').then((m) => m.registerAppHandlers),
  shell: () => import('../../sockets/shell.js').then((m) => m.registerShellHandlers),
  logs: () => import('../../sockets/logs.js').then((m) => m.registerLogHandlers),
  iterm: () => import('../../sockets/iterm.js').then((m) => m.registerItermHandlers),
  processes: () => import('../../sockets/processes.js').then((m) => m.registerProcessHandlers),
};

describe('lazy socket registrar manifests', () => {
  it('covers every lazy registrar', () => {
    expect(lazySocketRegistrars.map((entry) => entry.name).sort()).toEqual(Object.keys(REAL).sort());
  });

  it.each(Object.keys(REAL))('%s manifest matches the events its real registrar binds', async (name) => {
    const register = await REAL[name]();
    const socket = new EventEmitter();
    Object.assign(socket, { id: 'probe', connected: true, data: {}, handshake: { headers: {} } });
    const bound = new Set();
    for (const method of ['on', 'once', 'addListener']) {
      const original = socket[method].bind(socket);
      socket[method] = (event, listener) => { bound.add(event); return original(event, listener); };
    }
    register(socket, {});
    bound.delete('disconnect');
    const manifest = lazySocketRegistrars.find((entry) => entry.name === name).events;
    expect([...manifest].sort()).toEqual([...bound].sort());
  });
});
